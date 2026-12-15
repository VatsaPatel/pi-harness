import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as acorn from "acorn";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as util from "node:util";
import * as vm from "node:vm";

const DEFAULT_AUTO_BG_MS = 60_000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 180_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 30_000;
const MAX_SPILL_BYTES = 64 * 1024 * 1024;
const INLINE_SPILL_THRESHOLD = 30_000;
const MAX_IMAGES_PER_CELL = 8;

const ALLOWED_ENV = /(^|\/)\.env\.(example|sample|template|dist)$/i;
const PROTECTED_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)\.honcho\/config\.json$/i,
  /(^|\/)\.pi\/agent\/auth\.json$/i,
  /(^|\/)\.claude\/settings\.local\.json$/i,
  /\.(pem|key|p12)$/i,
];

const nodeRequire = createRequire(import.meta.url);

export function normSqlParams(params: any[]): any[] {
  return params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
}

export function wrapSqliteDb(db: DatabaseSync, onClose?: () => void) {
  return {
    all: (sql: string, ...params: any[]) => db.prepare(sql).all(...normSqlParams(params)),
    get: (sql: string, ...params: any[]) => db.prepare(sql).get(...normSqlParams(params)),
    run: (sql: string, ...params: any[]) => db.prepare(sql).run(...normSqlParams(params)),
    prepare: (sql: string) => {
      const st = db.prepare(sql);
      return {
        all: (...params: any[]) => st.all(...normSqlParams(params)),
        get: (...params: any[]) => st.get(...normSqlParams(params)),
        run: (...params: any[]) => st.run(...normSqlParams(params)),
        iterate: (...params: any[]) => st.iterate(...normSqlParams(params)),
      };
    },
    exec: (sql: string) => db.exec(sql),
    tables: () => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r: any) => r.name),
    close: () => { onClose?.(); try { db.close(); } catch {} },
  };
}

export function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

export function resolveReal(absPath: string): string {
  try { return fsSync.realpathSync(absPath); }
  catch {
    try { return path.join(fsSync.realpathSync(path.dirname(absPath)), path.basename(absPath)); }
    catch { return absPath; }
  }
}

export function checkProtected(absPath: string) {
  const real = resolveReal(absPath);
  if (ALLOWED_ENV.test(real)) return;
  for (const rx of PROTECTED_PATTERNS) {
    if (rx.test(real)) throw new Error(`Blocked write/edit on protected path: ${real}`);
  }
}

export function shellEscape(val: unknown): string {
  if (val && typeof val === "object" && "raw" in (val as any)) return String((val as any).raw);
  if (Array.isArray(val)) return val.map(shellEscape).join(" ");
  return "'" + String(val ?? "").replace(/'/g, "'\\''") + "'";
}

export function lastShellSegment(cmd: string): string {
  let quote: string | null = null;
  let lastStart = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "\\" && quote !== "'") { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "|" || ch === ";" || ch === "\n") { lastStart = i + 1; }
    else if (ch === "&" && cmd[i + 1] === "&") { lastStart = i + 2; i++; }
  }
  return cmd.slice(lastStart).replace(/\s+\d*>&\d+|\s+\d*>[>]?\s*\S+/g, "").trim();
}

export function isBenignExit1(cmd: string): boolean {
  const seg = lastShellSegment(cmd);
  return /^(?:grep|egrep|fgrep|rg|find|diff|test|git\s+(?:diff|grep))(?:\s|$)|^\[(?:\s|$)/.test(seg);
}

class ShellError extends Error {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
  constructor(out: any) {
    super(`ShellError (exit ${out.exitCode}): ${(out.stderr || out.stdout || "").slice(0, 600)}`);
    this.name = "ShellError";
    this.stdout = out.stdout;
    this.stderr = out.stderr;
    this.exitCode = out.exitCode;
    this.truncated = Boolean(out.truncated);
  }
}

function killTree(child: ChildProcess) {
  try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch {}
  setTimeout(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} }, 2000).unref?.();
}

function cutText(s: string, limit = MAX_OUTPUT_CHARS): string {
  if (s.length <= limit) return s;
  const half = Math.floor(limit / 2);
  return s.slice(0, half) + `\n... [${s.length - limit} chars omitted] ...\n` + s.slice(-half);
}

function formatValue(val: unknown): string {
  if (val === undefined) return "undefined";
  if (typeof val === "string") return cutText(val);
  try { return cutText(util.inspect(val, { depth: 5, maxArrayLength: 100, breakLength: 100, colors: false })); }
  catch { return cutText(String(val)); }
}

function extractPatternIds(node: any, out: string[] = []): string[] {
  if (!node) return out;
  switch (node.type) {
    case "Identifier": out.push(node.name); break;
    case "ObjectPattern":
      for (const prop of node.properties || []) {
        extractPatternIds(prop.type === "RestElement" ? prop.argument : prop.value, out);
      }
      break;
    case "ArrayPattern":
      for (const el of node.elements || []) extractPatternIds(el, out);
      break;
    case "AssignmentPattern": extractPatternIds(node.left, out); break;
    case "RestElement": extractPatternIds(node.argument, out); break;
  }
  return out;
}

export function wrapWithAst(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "(async () => undefined)()";

  const wrapperPrefix = "async () => {\n";
  const wrapped = wrapperPrefix + code + "\n}";
  let ast: any;
  try {
    ast = acorn.parse(wrapped, { ecmaVersion: "latest", sourceType: "script", allowReturnOutsideFunction: true });
  } catch {
    return `(async () => {\n${code}\n})()`;
  }

  const fnBody: any[] = ast.body?.[0]?.expression?.body?.body || [];
  if (!fnBody.length) return `(async () => {\n${code}\n})()`;

  const off = wrapperPrefix.length;
  const boundNames = new Set<string>();
  const edits: Array<{ start: number; end: number; text: string }> = [];

  for (const stmt of fnBody) {
    if (stmt.type === "VariableDeclaration") {
      if (stmt.kind === "const" || stmt.kind === "let") {
        const s = stmt.start - off;
        edits.push({ start: s, end: s + stmt.kind.length, text: "var" });
      }
      for (const decl of stmt.declarations || []) {
        for (const id of extractPatternIds(decl.id)) boundNames.add(id);
      }
    } else if (stmt.type === "ClassDeclaration" && stmt.id?.name) {
      const s = stmt.start - off;
      const e = stmt.end - off;
      boundNames.add(stmt.id.name);
      edits.push({ start: s, end: s, text: `var ${stmt.id.name} = ` });
      edits.push({ start: e, end: e, text: ";" });
    } else if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
      boundNames.add(stmt.id.name);
    }
  }

  const last = fnBody[fnBody.length - 1];
  if (last.type === "ExpressionStatement") {
    const s = last.start - off;
    const e = last.end - off;
    const rawExpr = code.slice(s, e).replace(/;+\s*$/, "");
    edits.push({ start: s, end: e, text: `__repl_ret = (${rawExpr});` });
  }

  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let bodySrc = code;
  for (const ed of edits) {
    bodySrc = bodySrc.slice(0, ed.start) + ed.text + bodySrc.slice(ed.end);
  }

  const exportsSrc = [...boundNames]
    .map((n) => `if (typeof ${n} !== "undefined") globalThis[${JSON.stringify(n)}] = ${n};`)
    .join("\n");

  return `(async () => {\nvar __repl_ret;\ntry {\n${bodySrc}\n} finally {\n${exportsSrc}\n}\nreturn __repl_ret;\n})()`;
}

interface BgTask {
  taskId: string;
  cmd: string;
  proc: ChildProcess;
  outputPath: string;
  startedAt: number;
  bytes: number;
  status: "running" | "exited";
  exitCode: number | null;
  stream: fsSync.WriteStream;
}

export default function (pi: ExtensionAPI) {
  let ctxVm: vm.Context | null = null;
  let vmObjectProto: unknown = null;
  const openDbs = new Set<DatabaseSync>();
  const bgTasks = new Map<string, BgTask>();
  const activeFgBackgrounders = new Set<(reason: string) => void>();

  pi.on("input", (event: any, ctx) => {
    if (event?.streamingBehavior !== "steer" || activeFgBackgrounders.size === 0) return;
    let attempts = 0;
    const poll = () => {
      if (activeFgBackgrounders.size === 0) return;
      if (ctx.hasPendingMessages?.() || ++attempts >= 15) {
        const fns = [...activeFgBackgrounders];
        activeFgBackgrounders.clear();
        for (const fn of fns) fn("user steer");
        return;
      }
      const t = setTimeout(poll, 10);
      t.unref?.();
    };
    const t = setTimeout(poll, 10);
    t.unref?.();
  });
  const spillFiles: string[] = [];

  let cellState: {
    active: boolean;
    ctx: any;
    signal: AbortSignal;
    logs: string[];
    images: Array<{ type: "image"; data: string; mimeType: string }>;
    children: Set<ChildProcess>;
    timeouts: Set<ReturnType<typeof setTimeout>>;
    intervals: Set<ReturnType<typeof setInterval>>;
  } | null = null;

  function closeAllDbs() {
    for (const db of openDbs) { try { db.close(); } catch {} }
    openDbs.clear();
  }

  function stopBgTask(taskId: string): boolean {
    const t = bgTasks.get(taskId);
    if (!t) return false;
    if (t.status === "running") killTree(t.proc);
    try { t.stream.end(); } catch {}
    bgTasks.delete(taskId);
    return true;
  }

  function stopAllBgTasks() {
    for (const id of [...bgTasks.keys()]) stopBgTask(id);
  }

  function cleanupSpills() {
    while (spillFiles.length) {
      const f = spillFiles.pop();
      if (f) { try { fsSync.unlinkSync(f); } catch {} }
    }
  }

  function resetVm() {
    closeAllDbs();
    ctxVm = null;
    vmObjectProto = null;
  }

  function fullCleanup() {
    resetVm();
    stopAllBgTasks();
    cleanupSpills();
  }

  async function resolveReturned(val: unknown): Promise<unknown> {
    val = await val;
    if (val && typeof val === "object") {
      const proto = Object.getPrototypeOf(val);
      if (proto === null || proto === Object.prototype || proto === vmObjectProto) {
        const entries = await Promise.all(
          Object.entries(val as Record<string, unknown>).map(async ([k, v]) => [k, await v])
        );
        return Object.fromEntries(entries);
      }
    }
    return val;
  }

  function makeShellPromise(cmd: string, initTimeoutMs = DEFAULT_AUTO_BG_MS) {
    const owner = cellState;
    let noThrow = false;
    let autoBgMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, initTimeoutMs));
    let killOnTimeout = false;
    let customCwd: string | null = null;
    let extraEnv: Record<string, string> = {};
    let execPromise: Promise<any> | null = null;

    const run = (): Promise<any> => {
      if (execPromise) return execPromise;
      execPromise = new Promise((resolve, reject) => {
        if (!owner?.active || owner.signal.aborted) {
          return reject(new Error("REPL cell aborted or already settled"));
        }
        const baseCwd = owner.ctx?.cwd || process.cwd();
        const cwd = customCwd ? path.resolve(baseCwd, expandHome(customCwd)) : baseCwd;
        const child = spawn("bash", ["-c", cmd], {
          cwd,
          env: { ...process.env, ...extraEnv },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        owner.children.add(child);

        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let outBytes = 0, errBytes = 0, truncated = false;
        let bgTask: BgTask | null = null;
        let settled = false;

        const onOut = (b: Buffer) => {
          if (bgTask) {
            if (bgTask.bytes < MAX_SPILL_BYTES) { bgTask.stream.write(b); bgTask.bytes += b.length; }
            return;
          }
          if (outBytes < MAX_SPILL_BYTES) { outChunks.push(b); outBytes += b.length; } else truncated = true;
        };
        const onErr = (b: Buffer) => {
          if (bgTask) {
            if (bgTask.bytes < MAX_SPILL_BYTES) { bgTask.stream.write(b); bgTask.bytes += b.length; }
            return;
          }
          if (errBytes < MAX_SPILL_BYTES) { errChunks.push(b); errBytes += b.length; } else truncated = true;
        };
        child.stdout?.on("data", onOut);
        child.stderr?.on("data", onErr);

        const isSleepOnly = /^sleep\s+\d+(?:\.\d+)?[smhd]?\s*$/.test(cmd.trim());
        let aborted = false;

        const moveToBg = (reason: string) => {
          if (settled) return;
          activeFgBackgrounders.delete(moveToBg);
          clearTimeout(timer);
          if (reason !== "user steer" && (killOnTimeout || isSleepOnly)) {
            killTree(child);
            return;
          }
          // Move long-running command to background seamlessly so user can steer/talk uninterrupted!
          settled = true;
          owner.signal.removeEventListener("abort", onAbort);
          owner.children.delete(child); // Survives REPL cell completion!
          const taskId = `bg-${crypto.randomBytes(4).toString("hex")}`;
          const outputPath = path.join(os.tmpdir(), `pi-${taskId}.log`);
          spillFiles.push(outputPath);
          const stream = fsSync.createWriteStream(outputPath, { flags: "a" });
          const initOut = Buffer.concat(outChunks);
          const initErr = Buffer.concat(errChunks);
          if (initOut.length) stream.write(initOut);
          if (initErr.length) stream.write(initErr);

          bgTask = {
            taskId,
            cmd,
            proc: child,
            outputPath,
            startedAt: Date.now(),
            bytes: initOut.length + initErr.length,
            status: "running",
            exitCode: null,
            stream,
          };
          bgTasks.set(taskId, bgTask);

          const partialOut = initOut.toString("utf8");
          const partialErr = initErr.toString("utf8");
          resolve({
            stdout: partialOut.slice(0, 8000),
            stderr: partialErr.slice(0, 4000),
            exitCode: null,
            truncated: true,
            running: { taskId, outputPath },
            output: `[moved to background (${reason}): taskId=${taskId}, outputPath=${outputPath}]`,
            text: () => { throw new Error(`Command still running in background (${taskId}); read ${outputPath}`); },
            lines: () => { throw new Error(`Command still running in background (${taskId}); read ${outputPath}`); },
            json: () => { throw new Error(`Command still running in background (${taskId}); read ${outputPath}`); },
          });
        };

        const timer = setTimeout(() => moveToBg(`after ${autoBgMs}ms`), autoBgMs);
        timer.unref?.();
        activeFgBackgrounders.add(moveToBg);

        const onAbort = () => {
          activeFgBackgrounders.delete(moveToBg);
          if (settled) return;
          aborted = true;
          killTree(child);
        };
        owner.signal.addEventListener("abort", onAbort, { once: true });

        child.on("close", (code) => {
          activeFgBackgrounders.delete(moveToBg);
          clearTimeout(timer);
          owner.signal.removeEventListener("abort", onAbort);
          owner.children.delete(child);

          if (bgTask) {
            bgTask.status = "exited";
            bgTask.exitCode = code;
            try { bgTask.stream.end(); } catch {}
            const durS = ((Date.now() - bgTask.startedAt) / 1000).toFixed(1);
            let tail = "";
            try {
              const stat = fsSync.statSync(bgTask.outputPath);
              const fd = fsSync.openSync(bgTask.outputPath, "r");
              const readLen = Math.min(stat.size, 2500);
              const buf = Buffer.alloc(readLen);
              fsSync.readSync(fd, buf, 0, readLen, Math.max(0, stat.size - readLen));
              fsSync.closeSync(fd);
              tail = buf.toString("utf8");
            } catch {}
            try {
              pi.sendMessage(
                {
                  customType: "bg-shell-done",
                  content: `[bg-shell ${bgTask.taskId} exited code=${code} after ${durS}s | log: ${bgTask.outputPath}]\nCommand: ${bgTask.cmd.slice(0, 200)}\nTail:\n${tail}`,
                  display: true,
                },
                { triggerTurn: true, deliverAs: "followUp" }
              );
            } catch {}
            return;
          }

          if (settled) return;
          settled = true;

          const stdout = Buffer.concat(outChunks).toString("utf8");
          const stderr = Buffer.concat(errChunks).toString("utf8");
          const totalBytes = outBytes + errBytes;
          let spillFile: string | undefined;
          let wasTrunc = truncated;
          if (stdout.length > INLINE_SPILL_THRESHOLD) {
            spillFile = path.join(os.tmpdir(), `pi-out-${crypto.randomBytes(4).toString("hex")}.log`);
            spillFiles.push(spillFile);
            try { fsSync.writeFileSync(spillFile, stdout + (stderr ? "\n---STDERR---\n" + stderr : "")); } catch { spillFile = undefined; }
            wasTrunc = true;
          }

          const out = {
            stdout,
            stderr,
            exitCode: code,
            truncated: wasTrunc,
            file: spillFile,
            bytes: totalBytes,
            output: stdout + (stderr ? (stdout ? "\n" : "") + stderr : ""),
            text: () => stdout,
            lines: () => {
              const s = stdout.replace(/\r?\n$/, "");
              return s === "" ? [] : s.split(/\r?\n/);
            },
            json: () => JSON.parse(stdout),
          };
          if (aborted) return reject(new Error("Command aborted"));
          if (code !== 0 && !(code === 1 && isBenignExit1(cmd)) && !noThrow) {
            reject(new ShellError(out));
          } else {
            resolve(out);
          }
        });

        child.on("error", (err) => {
          activeFgBackgrounders.delete(moveToBg);
          clearTimeout(timer);
          owner.signal.removeEventListener("abort", onAbort);
          owner.children.delete(child);
          if (!settled) { settled = true; reject(err); }
        });
      });
      execPromise.catch(() => {});
      return execPromise;
    };

    queueMicrotask(() => { if (owner?.active && !owner.signal.aborted) run(); });

    const sp: any = {
      then: (res: any, rej: any) => run().then(res, rej),
      catch: (rej: any) => run().catch(rej),
      finally: (fn: any) => run().finally(fn),
      nothrow() { noThrow = true; return sp; },
      throws(on: boolean) { noThrow = !on; return sp; },
      timeout(ms: number) { autoBgMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, ms)); return sp; },
      hardTimeout(ms: number) { autoBgMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, ms)); killOnTimeout = true; return sp; },
      cwd(dir: string) { customCwd = dir; return sp; },
      env(vars: Record<string, string>) { extraEnv = { ...extraEnv, ...vars }; return sp; },
      text: () => run().then((o) => o.text()),
      lines: () => run().then((o) => o.lines()),
      json: () => run().then((o) => o.json()),
    };
    return sp;
  }

  function dollar(stringsOrCmd: TemplateStringsArray | string, ...values: unknown[]) {
    if (typeof stringsOrCmd === "string") {
      return makeShellPromise(stringsOrCmd, typeof values[0] === "number" ? values[0] : DEFAULT_AUTO_BG_MS);
    }
    let cmd = "";
    for (let i = 0; i < stringsOrCmd.length; i++) {
      cmd += stringsOrCmd[i];
      if (i < values.length) cmd += shellEscape(values[i]);
    }
    return makeShellPromise(cmd);
  }
  (dollar as any).escape = shellEscape;
  (dollar as any).ShellError = ShellError;

  function makeVmContext(): vm.Context {
    const cwdOf = () => cellState?.ctx?.cwd || process.cwd();
    const visibleTools = () => (cellState?.ctx?.tools || []).filter((t: any) => t.name !== "REPL");
    const resolveToolName = (name: string): string => {
      const all = visibleTools();
      if (all.some((t: any) => t.name === name)) return name;
      const norm = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const matches = all.filter((t: any) => t.name.toLowerCase().replace(/[^a-z0-9]/g, "") === norm);
      return matches.length === 1 ? matches[0].name : name;
    };

    const toolsProxy = new Proxy(
      { list: () => visibleTools().map((t: any) => t.name) },
      {
        get(target, prop) {
          if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
          if (prop in target) return (target as any)[prop];
          if (prop === "REPL") throw new Error("Recursive tools.REPL call is not allowed");
          return async (args: Record<string, unknown> = {}) => {
            const owner = cellState;
            if (!owner?.active || !owner.ctx?.executeTool) throw new Error("No active REPL tool context");
            const realName = resolveToolName(String(prop));
            if (realName === "REPL") throw new Error("Recursive tools.REPL call is not allowed");
            const outcome = await owner.ctx.executeTool(realName, args, { signal: owner.signal });
            const payload = outcome?.result ?? outcome;
            const content = payload?.content;
            const text = Array.isArray(content)
              ? content.map((c: any) => (c?.type === "text" ? c.text : JSON.stringify(c))).join("\n")
              : String(content ?? "");
            if (outcome?.isError) throw new Error(text || `Tool ${realName} failed`);
            if (payload?.structuredContent !== undefined) return payload.structuredContent;
            try { return JSON.parse(text); } catch { return text; }
          };
        },
      }
    );

    const pushLog = (prefix: string, args: unknown[]) => {
      if (!cellState?.active) return;
      cellState.logs.push(prefix + args.map((a) => (typeof a === "string" ? a : formatValue(a))).join(" "));
    };

    const trackedSetTimeout = (fn: () => void, ms?: number) => {
      const owner = cellState;
      const id = setTimeout(() => {
        owner?.timeouts.delete(id);
        if (owner?.active) fn();
      }, ms);
      owner?.timeouts.add(id);
      return id;
    };
    const trackedClearTimeout = (id: ReturnType<typeof setTimeout>) => { cellState?.timeouts.delete(id); clearTimeout(id); };
    const trackedSetInterval = (fn: () => void, ms?: number) => {
      const owner = cellState;
      const id = setInterval(() => {
        if (!owner?.active) { clearInterval(id); owner?.intervals.delete(id); return; }
        fn();
      }, ms);
      owner?.intervals.add(id);
      return id;
    };
    const trackedClearInterval = (id: ReturnType<typeof setInterval>) => { cellState?.intervals.delete(id); clearInterval(id); };

    const sandbox: Record<string, unknown> = {
      $: dollar,
      bgList: () => [...bgTasks.values()].map((t) => ({
        taskId: t.taskId, status: t.status, exitCode: t.exitCode,
        ageS: Math.round((Date.now() - t.startedAt) / 1000), bytes: t.bytes,
        outputPath: t.outputPath, cmd: t.cmd.slice(0, 120),
      })),
      bgOutput: (taskId: string, tailChars = 4000) => {
        const t = bgTasks.get(taskId);
        if (!t) return { error: `Unknown bg task: ${taskId}` };
        const txt = fsSync.existsSync(t.outputPath) ? fsSync.readFileSync(t.outputPath, "utf8") : "";
        return { taskId, status: t.status, exitCode: t.exitCode, outputPath: t.outputPath, tail: txt.slice(-tailChars) };
      },
      bgStop: (taskId: string) => ({ ok: stopBgTask(taskId), taskId }),
      readImage: async (p: string) => {
        const owner = cellState;
        if (!owner?.active) throw new Error("No active REPL cell");
        if (owner.images.length >= MAX_IMAGES_PER_CELL) throw new Error(`Max ${MAX_IMAGES_PER_CELL} images per REPL cell`);
        const abs = path.resolve(cwdOf(), expandHome(p));
        const buf = await fs.readFile(abs);
        const ext = path.extname(abs).toLowerCase();
        const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/png";
        owner.images.push({ type: "image", data: buf.toString("base64"), mimeType: mime });
        return { attached: abs, mimeType: mime, bytes: buf.length };
      },
      readPdf: async (p: string, pages = "1-3") => {
        const owner = cellState;
        if (!owner?.active) throw new Error("No active REPL cell");
        const abs = path.resolve(cwdOf(), expandHome(p));
        const m = String(pages).match(/^(\d+)(?:-(\d+))?$/);
        if (!m) throw new Error("pages must be 'N' or 'N-M' (e.g. '1-3')");
        const first = parseInt(m[1], 10);
        const last = Math.min(first + 5, m[2] ? parseInt(m[2], 10) : first);
        const tmpPrefix = path.join(os.tmpdir(), `pi-pdf-${crypto.randomBytes(4).toString("hex")}`);
        try {
          execFileSync("pdftoppm", ["-png", "-r", "140", "-f", String(first), "-l", String(last), abs, tmpPrefix], { timeout: 30_000 });
          const dir = path.dirname(tmpPrefix);
          const base = path.basename(tmpPrefix);
          const rendered = (await fs.readdir(dir)).filter((f) => f.startsWith(base + "-") && f.endsWith(".png")).sort();
          let attached = 0;
          for (const f of rendered) {
            const fp = path.join(dir, f);
            try {
              if (owner.images.length < MAX_IMAGES_PER_CELL) {
                const buf = await fs.readFile(fp);
                owner.images.push({ type: "image", data: buf.toString("base64"), mimeType: "image/png" });
                attached++;
              }
            } finally {
              await fs.unlink(fp).catch(() => {});
            }
          }
          return { pdf: abs, pages: `${first}-${last}`, attached };
        } catch (err: any) {
          throw new Error(`readPdf failed: ${err?.message || String(err)}`);
        }
      },
      sqlite: (dbPath: string, opts?: { readOnly?: boolean }) => {
        const readOnly = opts?.readOnly ?? true;
        const target = dbPath === ":memory:" ? ":memory:" : path.resolve(cwdOf(), expandHome(dbPath));
        const db = new DatabaseSync(target, { readOnly, timeout: 10_000 });
        openDbs.add(db);
        return wrapSqliteDb(db, () => openDbs.delete(db));
      },
      agent: (promptOrOpts: string | Record<string, unknown>, opts: Record<string, unknown> = {}) =>
        typeof promptOrOpts === "string"
          ? (toolsProxy as any).agent({ prompt: promptOrOpts, ...opts })
          : (toolsProxy as any).agent(promptOrOpts),
      sendMessage: (to: string, content: string, opts: { steer?: boolean; wait?: boolean; timeout_s?: number } = {}) =>
        (toolsProxy as any).send_message({ to, content, ...opts }),
      monitor: (opts: Record<string, unknown>) => (toolsProxy as any).monitor(opts),
      file: (p: string) => {
        const abs = path.resolve(cwdOf(), expandHome(p));
        return {
          name: abs,
          text: () => fs.readFile(abs, "utf8"),
          json: async () => JSON.parse(await fs.readFile(abs, "utf8")),
          lines: async () => {
            const s = (await fs.readFile(abs, "utf8")).replace(/\r?\n$/, "");
            return s === "" ? [] : s.split(/\r?\n/);
          },
          exists: async () => { try { await fs.access(abs); return true; } catch { return false; } },
          slice: async (offset = 1, limit = 200) => {
            const ls = (await fs.readFile(abs, "utf8")).split(/\r?\n/);
            return ls.slice(Math.max(0, offset - 1), Math.max(0, offset - 1) + limit).join("\n");
          },
          then: (onFulfilled?: any, onRejected?: any) => fs.readFile(abs, "utf8").then(onFulfilled, onRejected),
        };
      },
      write: async (p: string, content: string) => {
        const abs = path.resolve(cwdOf(), expandHome(p));
        checkProtected(abs);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
        return Buffer.byteLength(content, "utf8");
      },
      edit: async (p: string, oldOrEdits: string | [string, string][], next?: string, opts?: { all?: boolean; soft?: boolean }) => {
        const abs = path.resolve(cwdOf(), expandHome(p));
        checkProtected(abs);
        const edits: [string, string][] = Array.isArray(oldOrEdits) ? oldOrEdits : [[oldOrEdits, next ?? ""]];
        const options = Array.isArray(oldOrEdits) ? ((next as any) || {}) : (opts || {});
        let text = await fs.readFile(abs, "utf8");
        let replacements = 0;
        for (const [o, n] of edits) {
          if (!o) {
            if (options.soft) return { ok: false, replacements: 0, error: "Empty anchor string" };
            throw new Error("Empty anchor string");
          }
          const count = text.split(o).length - 1;
          if (count === 0 || (count > 1 && !options.all)) {
            const err = count === 0 ? `Anchor not found in ${p}` : `Anchor matched ${count} times in ${p}`;
            if (options.soft) return { ok: false, replacements: 0, error: err };
            throw new Error(err);
          }
          text = options.all ? text.split(o).join(n) : text.replace(o, () => n);
          replacements += options.all ? count : 1;
        }
        await fs.writeFile(abs, text, "utf8");
        return { ok: true, replacements };
      },
      preview: (v: unknown, n = 400) => {
        if (v && typeof v === "object" && "file" in (v as any) && (v as any).file) {
          const s = String((v as any).stdout ?? "");
          return `[${(v as any).bytes} bytes, saved to ${(v as any).file}]\n` + (s.length <= n ? s : s.slice(0, n) + "...");
        }
        const s = typeof v === "string" ? v : (v as any)?.stdout ?? formatValue(v);
        return s.length <= n ? s : s.slice(0, n) + `... (${s.length} chars total)`;
      },
      log: (...args: unknown[]) => pushLog("", args),
      sleep: (ms: number) => new Promise<void>((r) => { trackedSetTimeout(r, ms); }),
      tools: toolsProxy,
      searchTools: (query: string, max = 10) => {
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        return visibleTools()
          .map((t: any) => {
            const hay = `${t.name} ${t.description || ""}`.toLowerCase();
            const score = terms.reduce((acc, w) => acc + (hay.includes(w) ? 1 : 0), 0);
            return { name: t.name, about: (t.description || "").slice(0, 180), score };
          })
          .filter((x: any) => x.score > 0)
          .sort((a: any, b: any) => b.score - a.score)
          .slice(0, max);
      },
      describeTool: (name: string) => {
        const real = resolveToolName(name);
        const t = visibleTools().find((x: any) => x.name === real);
        return t ? { name: t.name, description: t.description, parameters: t.parameters } : { error: `Not found: ${name}` };
      },
      console: {
        log: (...a: unknown[]) => pushLog("", a),
        info: (...a: unknown[]) => pushLog("", a),
        debug: (...a: unknown[]) => pushLog("[debug] ", a),
        warn: (...a: unknown[]) => pushLog("[warn] ", a),
        error: (...a: unknown[]) => pushLog("[error] ", a),
      },
      require: nodeRequire, fs, fsSync, path, os, crypto, util, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder,
      setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout,
      setInterval: trackedSetInterval, clearInterval: trackedClearInterval,
      atob, btoa,
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    const created = vm.createContext(sandbox);
    vmObjectProto = vm.runInContext("Object.prototype", created);
    return created;
  }

  pi.registerCommand("repl", {
    description: "Manage persistent JS REPL & background shell tasks: /repl reset | /repl bg",
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "reset") { resetVm(); ctx.ui.notify("Persistent REPL VM reset.", "info"); }
      else if (arg === "bg") {
        if (!bgTasks.size) { ctx.ui.notify("No background shell tasks.", "info"); return; }
        ctx.ui.notify([...bgTasks.values()].map((t) => `${t.taskId} [${t.status}] ${t.outputPath}: ${t.cmd.slice(0, 80)}`).join("\n"), "info");
      } else {
        ctx.ui.notify("Persistent JS REPL active. Use /repl reset or /repl bg.", "info");
      }
    },
  });

  pi.on("session_start", () => { resetVm(); });
  pi.on("session_before_switch", fullCleanup);
  pi.on("session_shutdown", fullCleanup);
  process.on("exit", fullCleanup);

  pi.registerTool({
    name: "REPL",
    label: "JavaScript REPL",
    executionMode: "sequential",
    reachesTools: (input: any) => {
      const src = String(input?.code || "");
      return /\b(tools|searchTools|describeTool|mcp__)\b/.test(src) ? "all" : [];
    },
    promptSnippet: "REPL (optional): Persistent JS VM — use only when it clearly achieves more than direct bash/CLI tools (parallel subagent/MCP orchestration, persistent in-memory state, >60s auto-backgrounding, readImage/readPdf)",
    promptGuidelines: [
      "Default to direct read/edit/bash (including parallel bash calls) and CLI skills; only reach for REPL when it is necessary or clearly achieves more than bash (fanning out subagents/MCPs via Promise.all, keeping large parsed data in memory across turns, attaching images/PDFs, or >60s auto-backgrounding with spill files).",
      "Never wrap multiline python3 scripts inside JS strings in REPL — run python3 directly via bash. When you do use REPL, batch independent work in one script with Promise.all."
    ],
    description:
      "Persistent JavaScript REPL across turns. Batch independent operations concurrently with Promise.all and keep large results in variables. " +
      "Globals: $ (eager shell, auto-backgrounds past 60s into {running:{taskId,outputPath}} and wakes on exit; 64MiB spill files for >30k output; .text()/.lines()/.json()/.nothrow()/.timeout(ms)/.hardTimeout(ms)/.cwd()), " +
      "bgList()/bgOutput(id)/bgStop(id), sqlite(path) (native read-only SQLite with .all/.get/.prepare/.tables; accepts rest or [array] params), require(...) (Node built-ins like 'fs', 'path', 'os'), file(p) (awaitable for UTF-8 text, or .text()/.json()/.lines()/.exists()/.slice()), write(p,s)/edit(p,old,next), " +
      "readImage(p)/readPdf(p, '1-3') (attach multimodal images directly), " +
      "agent(prompt, opts)/sendMessage(to, content, opts)/monitor(opts), tools.<name>(args), searchTools(q), describeTool(name), preview(v, n), log(...), sleep(ms). " +
      "Top-level const/let/var/function/class persist across calls; Promise values in returned plain objects are awaited automatically.",
    parameters: Type.Object({
      code: Type.String({ description: "JavaScript code to run (supports top-level await)." }),
      description: Type.Optional(Type.String({ description: "Short summary of what this script does." })),
      timeout: Type.Optional(Type.Number({ description: "Script timeout in ms (default 180000, max 600000)." })),
    }),
    async execute(_id, params: { code: string; description?: string; timeout?: number }, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "REPL aborted before start." }], isError: true };
      if (!ctxVm) ctxVm = makeVmContext();
      const scriptTimeout = Math.max(1000, Math.min(MAX_TIMEOUT_MS, params.timeout ?? DEFAULT_SCRIPT_TIMEOUT_MS));

      const ac = new AbortController();
      const onParentAbort = () => ac.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });

      const current = {
        active: true,
        ctx,
        signal: ac.signal,
        logs: [] as string[],
        images: [] as Array<{ type: "image"; data: string; mimeType: string }>,
        children: new Set<ChildProcess>(),
        timeouts: new Set<ReturnType<typeof setTimeout>>(),
        intervals: new Set<ReturnType<typeof setInterval>>(),
      };
      cellState = current;

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const wrapped = wrapWithAst(params.code);
        const fnPromise = vm.runInContext(wrapped, ctxVm, { filename: "pi-repl.js", timeout: Math.min(scriptTimeout, 30_000) });
        const evalPromise = resolveReturned(fnPromise);
        evalPromise.catch(() => {});

        const result = await Promise.race([
          evalPromise,
          new Promise((_, rej) => {
            timer = setTimeout(() => { ac.abort(); rej(new Error(`REPL timed out after ${scriptTimeout}ms`)); }, scriptTimeout);
            timer.unref?.();
          }),
          new Promise((_, rej) => {
            ac.signal.addEventListener("abort", () => rej(new Error("REPL aborted")), { once: true });
          }),
        ]);

        const parts: string[] = [];
        if (current.logs.length) parts.push("[log]\n" + cutText(current.logs.join("\n")));
        parts.push(formatValue(result));
        const contentBlocks: any[] = [{ type: "text", text: parts.join("\n\n") }, ...current.images];
        return { content: contentBlocks, details: { description: params.description, images: current.images.length } };
      } catch (err: any) {
        const msg = err?.stack || err?.message || String(err);
        const prefix = current.logs.length ? "[log]\n" + cutText(current.logs.join("\n")) + "\n\n" : "";
        return { content: [{ type: "text", text: prefix + cutText(msg) }], isError: true, details: { description: params.description } };
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
        current.active = false;
        ac.abort();
        for (const t of current.timeouts) clearTimeout(t);
        for (const iv of current.intervals) clearInterval(iv);
        current.timeouts.clear();
        current.intervals.clear();
        for (const child of current.children) killTree(child);
        current.children.clear();
      }
    },
  });
}
