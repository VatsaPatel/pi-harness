import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";

const MAX_DEPTH = 3;
const DEFAULT_TIMEOUT_S = 300;
const MAX_TIMEOUT_S = 1800;

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/**
 * Copy parent session JSONL for --fork while trimming any trailing unfinished assistant toolCall
 * so Pi never injects a synthetic "No result provided" error at the tail of the forked conversation.
 */
export function buildCleanForkFile(parentSessionFile: string, outPath: string): string {
  const raw = fs.readFileSync(parentSessionFile, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  // Pop trailing assistant message if it ends on an unanswered toolCall
  while (lines.length > 1) {
    try {
      const last = JSON.parse(lines[lines.length - 1]);
      if (last?.type === "message" && last?.message?.role === "assistant") {
        const hasToolCall = Array.isArray(last.message.content) && last.message.content.some((c: any) => c?.type === "toolCall");
        if (hasToolCall) { lines.pop(); continue; }
      }
    } catch {}
    break;
  }
  fs.writeFileSync(outPath, lines.join("\n") + "\n", "utf8");
  return outPath;
}

interface ChildThread {
  name: string;
  proc: ChildProcess;
  model: string;
  cwd: string;
  sessionDir: string;
  worktreePath?: string;
  repoRoot?: string;
  notifyOnSettle: boolean;
  status: "running" | "idle" | "exited" | "error";
  turns: number;
  inTok: number;
  cacheR: number;
  outTok: number;
  lastText: string;
  lastError: string;
  forkNote: string;
  startedAt: number;
  reqSeq: number;
  pendingResps: Map<string, { resolve: (d: any) => void; reject: (e: Error) => void }>;
  settledWaiters: Array<() => void>;
}

function initHubDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { timeout: 10_000 });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender TEXT NOT NULL,
      recipient TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_msg_recip ON messages(recipient, read_at, id);
  `);
  return db;
}

export default function (pi: ExtensionAPI) {
  const children = new Map<string, ChildThread>();
  const activeFgWaiters = new Set<() => void>();

  pi.on("input", (event: any, ctx) => {
    if (event?.streamingBehavior !== "steer" || activeFgWaiters.size === 0) return;
    let attempts = 0;
    const poll = () => {
      if (activeFgWaiters.size === 0) return;
      if (ctx.hasPendingMessages?.() || ++attempts >= 15) {
        const fns = [...activeFgWaiters];
        activeFgWaiters.clear();
        for (const fn of fns) fn();
        return;
      }
      const t = setTimeout(poll, 10);
      t.unref?.();
    };
    const t = setTimeout(poll, 10);
    t.unref?.();
  });
  const myName = process.env.PI_AGENT_NAME || "parent";
  const myParentName = process.env.PI_AGENT_PARENT_NAME || "parent";
  const ownedHub = !process.env.PI_AGENT_HUB_DB;
  let hubPath = process.env.PI_AGENT_HUB_DB || "";
  let hubDb: DatabaseSync | null = null;
  let childSeq = 0;

  function ensureHub(): { db: DatabaseSync; dbPath: string } {
    if (!hubPath) {
      hubPath = path.join(os.tmpdir(), `pi-hub-${process.pid}-${crypto.randomBytes(4).toString("hex")}.sqlite`);
    }
    if (!hubDb) hubDb = initHubDb(hubPath);
    return { db: hubDb, dbPath: hubPath };
  }

  function postHubMessage(sender: string, recipient: string, content: string): number {
    const { db } = ensureHub();
    const res = db.prepare("INSERT INTO messages (sender, recipient, content, created_at) VALUES (?, ?, ?, ?)").run(
      sender, recipient, content, Date.now()
    );
    return Number(res.lastInsertRowid);
  }

  function drainHubMessages(recipient: string): Array<{ id: number; sender: string; content: string }> {
    if (!hubPath || !fs.existsSync(hubPath)) return [];
    const { db } = ensureHub();
    return db.prepare(`
      UPDATE messages SET read_at = ?
      WHERE id IN (SELECT id FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY id ASC LIMIT 25)
      RETURNING id, sender, content
    `).all(Date.now(), recipient) as any[];
  }

  function killTree(proc: ChildProcess) {
    try { if (proc.pid) process.kill(-proc.pid, "SIGTERM"); } catch {}
    setTimeout(() => { try { if (proc.pid) process.kill(-proc.pid, "SIGKILL"); } catch {} }, 2500).unref?.();
  }

  function cleanupChild(name: string) {
    const c = children.get(name);
    if (!c) return;
    children.delete(name);
    c.notifyOnSettle = false;
    for (const [, p] of c.pendingResps) p.reject(new Error(`Child '${name}' stopped`));
    c.pendingResps.clear();
    for (const w of c.settledWaiters) w();
    c.settledWaiters = [];
    killTree(c.proc);
    try { fs.rmSync(c.sessionDir, { recursive: true, force: true }); } catch {}
    // Only auto-remove temporary worktree if working tree is clean (never destroy uncommitted agent work!)
    if (c.worktreePath && c.repoRoot && fs.existsSync(c.worktreePath)) {
      try {
        const st = execFileSync("git", ["-C", c.worktreePath, "status", "--porcelain"], { encoding: "utf8", timeout: 5000 }).trim();
        if (!st) {
          execFileSync("git", ["-C", c.repoRoot, "worktree", "remove", "--force", c.worktreePath], { timeout: 10000 });
        }
      } catch {}
    }
  }

  function cleanupAll() {
    for (const name of [...children.keys()]) cleanupChild(name);
    if (hubDb) { try { hubDb.close(); } catch {} hubDb = null; }
    if (ownedHub && hubPath) {
      const p = hubPath;
      hubPath = "";
      for (const suffix of ["", "-wal", "-shm"]) {
        try { fs.unlinkSync(p + suffix); } catch {}
      }
    }
  }

  pi.on("session_before_switch", cleanupAll);
  pi.on("session_shutdown", cleanupAll);
  process.on("exit", cleanupAll);

  pi.on("tool_result", (event: any) => {
    if (!hubPath || event?.parentToolCallId) return;
    let msgs: Array<{ id: number; sender: string; content: string }> = [];
    try { msgs = drainHubMessages(myName); } catch { return; }
    if (!msgs.length) return;
    const rendered = msgs
      .map((m) => `<agent-message from="${m.sender}">\n${m.content}\n</agent-message>`)
      .join("\n");
    const block = { type: "text", text: `\n[Incoming agent messages]\n${rendered}` };
    const content = Array.isArray(event?.content) ? [...event.content, block] : [block];
    return {
      content,
      ...(event?.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  function sendRpc(child: ChildThread, payload: Record<string, unknown>, timeoutMs = 15_000, signal?: AbortSignal): Promise<any> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("Aborted"));
      if (child.status === "exited" || !child.proc.stdin?.writable) {
        return reject(new Error(`Child '${child.name}' is not running`));
      }
      const id = `r${++child.reqSeq}`;
      const onAbort = () => {
        child.pendingResps.delete(id);
        clearTimeout(timer);
        reject(new Error(`RPC '${payload.type}' aborted`));
      };
      const timer = setTimeout(() => {
        child.pendingResps.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`RPC '${payload.type}' to '${child.name}' timed out`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.pendingResps.set(id, {
        resolve: (d) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(d); },
        reject: (e) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(e); },
      });
      child.proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
    });
  }

  function waitForSettled(child: ChildThread, timeoutMs: number, signal?: AbortSignal): Promise<"settled" | "backgrounded" | "aborted"> {
    if (child.status !== "running") return Promise.resolve("settled");
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome: "settled" | "backgrounded" | "aborted") => {
        if (done) return;
        done = true;
        activeFgWaiters.delete(onSteer);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const idx = child.settledWaiters.indexOf(onSettled);
        if (idx >= 0) child.settledWaiters.splice(idx, 1);
        resolve(outcome);
      };
      const onSettled = () => finish("settled");
      const onSteer = () => {
        if (child.status === "running") child.notifyOnSettle = true;
        finish("backgrounded");
      };
      const onAbort = () => { sendRpc(child, { type: "abort" }, 5000).catch(() => {}); finish("aborted"); };
      const timer = setTimeout(onSteer, timeoutMs);
      timer.unref?.();
      activeFgWaiters.add(onSteer);
      child.settledWaiters.push(onSettled);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function formatChildSummary(c: ChildThread): string {
    const wallS = ((Date.now() - c.startedAt) / 1000).toFixed(1);
    const hdr = `[agent:${c.name} status=${c.status} model=${c.model} turns=${c.turns} wall=${wallS}s in=${c.inTok} cache=${c.cacheR} out=${c.outTok}]`;
    const parts = [hdr];
    if (c.worktreePath) {
      let wtDiff = "";
      try { wtDiff = execFileSync("git", ["-C", c.worktreePath, "status", "--short"], { encoding: "utf8", timeout: 5000 }).trim(); } catch {}
      parts.push(`Worktree: ${c.worktreePath}` + (wtDiff ? `\nChanges:\n${wtDiff}` : " (clean)"));
    }
    if (c.forkNote) parts.push(c.forkNote.trim());
    if (c.lastError) parts.push(`Error: ${c.lastError}`);
    if (c.lastText) parts.push(c.lastText);
    return parts.join("\n\n");
  }

  async function spawnChild(params: any, signal: AbortSignal | undefined, ctx: any): Promise<ChildThread> {
    const depth = parseInt(process.env.PI_AGENT_DEPTH || "0", 10) || 0;
    if (depth >= MAX_DEPTH) throw new Error(`Subagent depth limit (${MAX_DEPTH}) reached.`);
    if (signal?.aborted) throw new Error("Aborted before spawn");

    const defaultName = `${myName === "parent" ? "agent" : myName + ".agent"}-${++childSeq}`;
    const name = (params.name || defaultName).replace(/[^A-Za-z0-9._-]/g, "_");
    if (children.has(name)) cleanupChild(name);

    const parentCwd = ctx?.cwd || process.cwd();
    let cwd = params.cwd ? path.resolve(parentCwd, expandHome(params.cwd)) : parentCwd;
    let worktreePath: string | undefined;
    let repoRoot: string | undefined;

    if (params.isolation === "worktree") {
      repoRoot = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5000 }).trim();
      worktreePath = path.join(os.tmpdir(), `pi-wt-${name}-${crypto.randomBytes(3).toString("hex")}`);
      execFileSync("git", ["-C", repoRoot, "worktree", "add", "--detach", worktreePath, "HEAD"], { timeout: 20_000 });
      cwd = worktreePath;
    }

    const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-child-${name}-`));
    const { dbPath } = ensureHub();
    const isFork = Boolean(params.fork);

    // On fork=true, match parent MCP & Honcho prefix to maximize prompt-cache reuse!
    const useMcp = params.mcp !== undefined ? Boolean(params.mcp) : isFork;
    const args = ["--mode", "rpc", "--session-dir", sessionDir];
    if (!useMcp) args.push("--no-mcp");

    let forkNote = "";
    if (isFork) {
      const parentSessionFile = ctx?.sessionManager?.getSessionFile?.();
      if (parentSessionFile && fs.existsSync(parentSessionFile)) {
        const cleanFork = buildCleanForkFile(parentSessionFile, path.join(sessionDir, "fork-base.jsonl"));
        args.push("--fork", cleanFork);
      } else {
        forkNote = "(Parent had no persisted session file; started fresh instead.)";
      }
    }

    if (params.model) {
      args.push("--model", params.model);
      if (!params.model.includes(":") && ctx?.thinkingLevel) args.push("--thinking", String(ctx.thinkingLevel));
    } else if (ctx?.model?.provider && ctx?.model?.id) {
      args.push("--model", `${ctx.model.provider}/${ctx.model.id}`);
      if (ctx?.thinkingLevel) args.push("--thinking", String(ctx.thinkingLevel));
    }

    const env: Record<string, string | undefined> = {
      ...process.env,
      PI_AGENT_DEPTH: String(depth + 1),
      PI_SUBAGENT: "1",
      PI_AGENT_NAME: name,
      PI_AGENT_PARENT_NAME: myName,
      PI_AGENT_HUB_DB: dbPath,
      // Never let subagents write ephemeral test/worker turns into personal Honcho memory
      HONCHO_ENABLED: "false",
    };

    const proc = spawn("pi", args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const child: ChildThread = {
      name, proc,
      model: params.model || (ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "default"),
      cwd, sessionDir, worktreePath, repoRoot,
      notifyOnSettle: Boolean(params.background),
      status: "running",
      turns: 0, inTok: 0, cacheR: 0, outTok: 0,
      lastText: "", lastError: "", forkNote,
      startedAt: Date.now(),
      reqSeq: 0,
      pendingResps: new Map(),
      settledWaiters: [],
    };
    children.set(name, child);

    const stdoutDec = new StringDecoder("utf8");
    let buf = "";
    const handleRecord = (line: string) => {
      const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (!clean.startsWith("{")) return;
      let d: any;
      try { d = JSON.parse(clean); } catch { return; }

      if (d.type === "extension_ui_request" && d.id && proc.stdin?.writable) {
        if (["select", "confirm", "input", "editor"].includes(d.method)) {
          proc.stdin.write(JSON.stringify({ type: "extension_ui_response", id: d.id, cancelled: true }) + "\n");
        }
        return;
      }

      if (d.type === "response" && d.id && child.pendingResps.has(d.id)) {
        const p = child.pendingResps.get(d.id)!;
        child.pendingResps.delete(d.id);
        if (d.success === false) p.reject(new Error(d.error || `RPC ${d.command} failed`));
        else p.resolve(d.data);
        return;
      }

      if (d.type === "message_end" && d.message?.role === "assistant") {
        child.turns += 1;
        if (d.message.model) child.model = d.message.model;
        const u = d.message.usage || {};
        child.inTok += (u.input || 0) + (u.cacheWrite || 0);
        child.cacheR += u.cacheRead || 0;
        child.outTok += u.output || 0;
        if (typeof pi.appendUsage === "function" && (u.input || u.output || u.cacheRead)) {
          try {
            pi.appendUsage({
              kind: "subagent",
              note: child.name,
              provider: d.message.provider || "cliproxy",
              model: child.model,
              usage: u,
            } as any);
          } catch {}
        }
        if (d.message.errorMessage) child.lastError = String(d.message.errorMessage);
        const texts = (d.message.content || [])
          .filter((c: any) => c?.type === "text" && c.text)
          .map((c: any) => c.text);
        if (texts.length) child.lastText = texts.join("\n");
      } else if (d.type === "agent_settled") {
        child.status = child.lastError ? "error" : "idle";
        const waiters = child.settledWaiters.splice(0);
        for (const w of waiters) w();
        // Auto-wake parent when an asynchronous background child finishes!
        if (child.notifyOnSettle && waiters.length === 0) {
          child.notifyOnSettle = false;
          try {
            pi.sendMessage(
              { customType: "subagent-done", content: `[Background subagent completed]\n${formatChildSummary(child)}`, display: true },
              { triggerTurn: true, deliverAs: "followUp" }
            );
          } catch {}
        }
      }
    };

    proc.stdout?.on("data", (chunk: Buffer) => {
      buf += stdoutDec.write(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleRecord(line);
      }
    });

    let errBuf = "";
    proc.stderr?.on("data", (chunk: Buffer) => { errBuf = (errBuf + chunk.toString("utf8")).slice(-32768); });

    proc.on("close", (code) => {
      buf += stdoutDec.end();
      if (buf) handleRecord(buf);
      child.status = "exited";
      if (code !== 0 && !child.lastError) child.lastError = errBuf.trim().slice(-1500) || `exit ${code}`;
      for (const [, p] of child.pendingResps) p.reject(new Error(`Child '${name}' exited (code ${code})`));
      child.pendingResps.clear();
      const waiters = child.settledWaiters.splice(0);
      for (const w of waiters) w();
    });

    proc.on("error", (err) => {
      child.status = "error";
      child.lastError = err.message;
      const waiters = child.settledWaiters.splice(0);
      for (const w of waiters) w();
    });

    try {
      await sendRpc(child, { type: "get_state" }, 30_000, signal);
      const resp = await sendRpc(child, { type: "prompt", message: params.prompt }, 30_000, signal);
      if (resp?.disposition === "handled") child.status = "idle";
      return child;
    } catch (err) {
      cleanupChild(name);
      throw err;
    }
  }

  pi.registerTool({
    name: "agent",
    label: "Subagent Thread",
    promptSnippet: "agent: Spawn/control persistent Pi RPC subagents (blind or cache-preserving fork, background auto-wake, optional git worktree)",
    description:
      "Spawn and manage persistent, addressable native Pi child threads with full parent capabilities (read, bash, edit, write, REPL, skills). " +
      "Actions: 'spawn' (fork=false is blind; fork=true preserves parent conversation & prefix for prompt-cache reuse; background=true returns immediately and auto-wakes parent on completion; isolation='worktree' creates an isolated git worktree), " +
      "'wait', 'status', 'list', 'stop'. Use send_message to steer/resume children or message peer agents.",
    parameters: Type.Object({
      action: Type.Optional(Type.String({ description: "'spawn' (default), 'wait', 'status', 'list', or 'stop'." })),
      name: Type.Optional(Type.String({ description: "Thread name (e.g. 'reviewer', 'worker-1')." })),
      prompt: Type.Optional(Type.String({ description: "Initial task instructions (required for action='spawn')." })),
      model: Type.Optional(Type.String({ description: "Optional provider/model[:thinking] override." })),
      fork: Type.Optional(Type.Boolean({ description: "If true, fork parent conversation with clean boundary & matching prefix for cache reuse. Default false (blind)." })),
      background: Type.Optional(Type.Boolean({ description: "If true, return immediately and auto-wake parent when done. Default false." })),
      isolation: Type.Optional(Type.String({ description: "Optional 'worktree' to run child in an isolated git worktree." })),
      cwd: Type.Optional(Type.String({ description: "Working directory (defaults to parent session cwd)." })),
      mcp: Type.Optional(Type.Boolean({ description: "Enable MCP servers in child (defaults to true when fork=true, false when blind)." })),
      timeout_s: Type.Optional(Type.Number({ description: "Wait timeout in seconds (default 300, max 1800)." })),
    }),
    async execute(_id, params: any, signal, _onUpdate, ctx) {
      const action = (params.action || "spawn").toLowerCase();
      const timeoutMs = Math.max(10, Math.min(MAX_TIMEOUT_S, params.timeout_s ?? DEFAULT_TIMEOUT_S)) * 1000;

      if (action === "list" || (action === "status" && !params.name)) {
        if (!children.size) return { content: [{ type: "text", text: "No active child threads." }] };
        const rows = [...children.values()].map(
          (c) => `- ${c.name}: status=${c.status} model=${c.model} turns=${c.turns} cache=${c.cacheR}` + (c.worktreePath ? ` wt=${c.worktreePath}` : "")
        );
        return { content: [{ type: "text", text: rows.join("\n") }] };
      }
      if (action === "status") {
        const c = children.get(params.name);
        if (!c) return { content: [{ type: "text", text: `Unknown child '${params.name}'` }], isError: true };
        return { content: [{ type: "text", text: formatChildSummary(c) }] };
      }
      if (action === "stop") {
        if (params.name === "all" || !params.name) {
          const names = [...children.keys()];
          for (const n of names) cleanupChild(n);
          return { content: [{ type: "text", text: `Stopped ${names.length} child thread(s).` }] };
        }
        if (!children.has(params.name)) return { content: [{ type: "text", text: `Unknown child '${params.name}'` }], isError: true };
        cleanupChild(params.name);
        return { content: [{ type: "text", text: `Stopped '${params.name}'.` }] };
      }
      if (action === "wait") {
        const targets = params.name ? [children.get(params.name)].filter(Boolean) as ChildThread[] : [...children.values()];
        if (!targets.length) return { content: [{ type: "text", text: "No matching child threads to wait on." }], isError: true };
        for (const c of targets) c.notifyOnSettle = false;
        const outcomes = await Promise.all(targets.map((c) => waitForSettled(c, timeoutMs, signal)));
        const blocks = targets.map((c, i) =>
          outcomes[i] === "backgrounded"
            ? `[Moved to background after ${Math.round(timeoutMs / 1000)}s — still running; you will be woken automatically when '${c.name}' finishes.]\n${formatChildSummary(c)}`
            : formatChildSummary(c)
        );
        return { content: [{ type: "text", text: blocks.join("\n\n---\n\n") }] };
      }

      if (!params.prompt) return { content: [{ type: "text", text: "action='spawn' requires prompt." }], isError: true };
      if (signal?.aborted) return { content: [{ type: "text", text: "Aborted before spawn." }], isError: true };

      try {
        const child = await spawnChild(params, signal, ctx);
        if (params.background) {
          return {
            content: [{ type: "text", text: `Spawned background thread '${child.name}' (model=${child.model}). It will auto-wake you on completion; or call agent(action='wait', name='${child.name}') / send_message(to='${child.name}', ...).` }],
            details: { name: child.name, model: child.model, status: child.status, worktreePath: child.worktreePath },
          };
        }
        const outcome = await waitForSettled(child, timeoutMs, signal);
        const text = formatChildSummary(child);
        if (outcome === "backgrounded") {
          return {
            content: [{ type: "text", text: `[Moved to background after ${Math.round(timeoutMs / 1000)}s — still running; you can respond or steer now and will be woken automatically when '${child.name}' finishes.]\n\n${text}` }],
            isError: false,
            details: { name: child.name, model: child.model, status: child.status, backgrounded: true, worktreePath: child.worktreePath },
          };
        }
        if (outcome !== "settled") return { content: [{ type: "text", text: `[${outcome}]\n${text}` }], isError: true };
        return {
          content: [{ type: "text", text }],
          isError: child.status === "error",
          details: { name: child.name, model: child.model, turns: child.turns, inTok: child.inTok, cacheR: child.cacheR, outTok: child.outTok, worktreePath: child.worktreePath },
        };
      } catch (err: any) {
        return { content: [{ type: "text", text: `Spawn failed: ${err?.message || String(err)}` }], isError: true };
      }
    },
  });

  pi.registerTool({
    name: "send_message",
    label: "Send Agent Message",
    promptSnippet: "send_message: Atomically steer/follow-up/resume a child thread, or message a peer agent / parent via the shared SQLite hub",
    description:
      "Send a message to a named child thread, a peer subagent, or 'parent'. " +
      "When targeting an owned child thread: uses Pi's atomic RPC prompt+streamingBehavior to steer mid-turn, queue follow-up, or resume an idle child with warm prompt cache. " +
      "When targeting a peer or 'parent', delivers via the shared WAL SQLite hub.",
    parameters: Type.Object({
      to: Type.String({ description: "Target agent name (e.g. 'reviewer', 'worker-1', or 'parent')." }),
      content: Type.String({ description: "Message content." }),
      steer: Type.Optional(Type.Boolean({ description: "If target is streaming: true = mid-turn steer (default), false = followUp." })),
      wait: Type.Optional(Type.Boolean({ description: "If target is an owned child, await its settled reply (default true when idle, false when streaming)." })),
      timeout_s: Type.Optional(Type.Number({ description: "Wait timeout in seconds (default 300)." })),
    }),
    async execute(_id, params: { to: string; content: string; steer?: boolean; wait?: boolean; timeout_s?: number }, signal) {
      const target = children.get(params.to);
      if (target && target.status !== "exited") {
        const timeoutMs = Math.max(10, Math.min(MAX_TIMEOUT_S, params.timeout_s ?? DEFAULT_TIMEOUT_S)) * 1000;
        const wasRunning = target.status === "running";
        const streamingBehavior = params.steer === false ? "followUp" : "steer";
        const prevStatus = target.status;

        if (!wasRunning) {
          target.lastText = "";
          target.lastError = "";
          target.status = "running";
        }

        try {
          const resp = await sendRpc(target, { type: "prompt", message: params.content, streamingBehavior }, 15_000, signal);
          if (resp?.disposition === "handled") {
            target.status = "idle";
            return { content: [{ type: "text", text: `Handled command on thread '${target.name}'.` }] };
          }
          const shouldWait = params.wait ?? !wasRunning;
          if (!shouldWait) {
            target.notifyOnSettle = true;
            return { content: [{ type: "text", text: `Delivered (${resp?.disposition || streamingBehavior}) to thread '${target.name}'.` }] };
          }
          target.notifyOnSettle = false;
          const outcome = await waitForSettled(target, timeoutMs, signal);
          const summary = formatChildSummary(target);
          if (outcome === "backgrounded") {
            return {
              content: [{ type: "text", text: `[Moved to background after ${Math.round(timeoutMs / 1000)}s — still running; will auto-wake when '${target.name}' finishes.]\n\n${summary}` }],
              isError: false,
            };
          }
          return {
            content: [{ type: "text", text: summary }],
            isError: outcome !== "settled" || target.status === "error",
          };
        } catch (err: any) {
          if (target.status !== "exited") target.status = prevStatus === "running" ? "running" : "idle";
          return { content: [{ type: "text", text: `send_message to '${params.to}' failed: ${err?.message || String(err)}` }], isError: true };
        }
      }

      const recipient = params.to === "parent" ? myParentName : params.to;
      if (!hubPath) ensureHub();
      const msgId = postHubMessage(myName, recipient, params.content);
      return { content: [{ type: "text", text: `Queued hub message #${msgId} from '${myName}' to '${recipient}'.` }] };
    },
  });
}
