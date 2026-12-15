import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

interface ActiveMonitor {
  id: string;
  command: string;
  proc: ChildProcess;
  startedAt: number;
  events: number;
  pending: string[];
  flushTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
}

export default function (pi: ExtensionAPI) {
  const monitors = new Map<string, ActiveMonitor>();

  function killTree(proc: ChildProcess) {
    try { if (proc.pid) process.kill(-proc.pid, "SIGTERM"); } catch {}
    setTimeout(() => { try { if (proc.pid) process.kill(-proc.pid, "SIGKILL"); } catch {} }, 2000).unref?.();
  }

  function stopOne(id: string): boolean {
    const m = monitors.get(id);
    if (!m) return false;
    if (m.flushTimer) clearTimeout(m.flushTimer);
    if (m.deadlineTimer) clearTimeout(m.deadlineTimer);
    monitors.delete(id);
    killTree(m.proc);
    return true;
  }

  function stopAll() {
    for (const k of [...monitors.keys()]) stopOne(k);
  }

  function flushBatch(entry: ActiveMonitor) {
    entry.flushTimer = undefined;
    if (!entry.pending.length) return;
    const batch = entry.pending.splice(0, 40).join("\n").slice(0, 4000);
    const msg = `[monitor:${entry.id}]\n${batch}`;
    try {
      pi.sendMessage({ customType: "monitor-event", content: msg, display: true }, { triggerTurn: true, deliverAs: "followUp" });
    } catch {}
    if (entry.pending.length && !entry.flushTimer) {
      entry.flushTimer = setTimeout(() => flushBatch(entry), 400);
      entry.flushTimer.unref?.();
    }
  }

  function startMonitor(id: string, command: string, cwd: string, timeoutS = 3600) {
    if (monitors.has(id)) stopOne(id);
    const proc = spawn("bash", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const entry: ActiveMonitor = { id, command, proc, startedAt: Date.now(), events: 0, pending: [] };
    monitors.set(id, entry);

    if (timeoutS > 0) {
      entry.deadlineTimer = setTimeout(() => {
        if (monitors.get(id) === entry) {
          stopOne(id);
          try {
            pi.sendMessage({ customType: "monitor-event", content: `[monitor:${id}] stopped (timeout ${timeoutS}s reached).`, display: true }, { triggerTurn: true, deliverAs: "followUp" });
          } catch {}
        }
      }, timeoutS * 1000);
      entry.deadlineTimer.unref?.();
    }

    const attach = (stream: NodeJS.ReadableStream | null, label: string) => {
      if (!stream) return;
      const dec = new StringDecoder("utf8");
      let buf = "";
      const pushLines = (text: string, final = false) => {
        buf += text;
        const lines = buf.split(/\r?\n/);
        buf = final ? "" : (lines.pop() ?? "");
        for (const l of lines) {
          const clean = l.trim();
          if (!clean) continue;
          entry.events += 1;
          if (entry.pending.length < 100) entry.pending.push(`[${label}] ${clean.slice(0, 600)}`);
        }
        if (entry.pending.length && !entry.flushTimer) {
          entry.flushTimer = setTimeout(() => flushBatch(entry), 400);
          entry.flushTimer.unref?.();
        }
      };
      stream.on("data", (c: Buffer) => pushLines(dec.write(c)));
      stream.on("end", () => { pushLines(dec.end(), true); flushBatch(entry); });
    };

    attach(proc.stdout, "stdout");
    attach(proc.stderr, "stderr");
    proc.on("exit", (code) => {
      if (entry.flushTimer) clearTimeout(entry.flushTimer);
      if (entry.deadlineTimer) clearTimeout(entry.deadlineTimer);
      flushBatch(entry);
      if (monitors.get(id) === entry) {
        monitors.delete(id);
        try {
          pi.sendMessage({ customType: "monitor-event", content: `[monitor:${id}] exited (code=${code}, total_events=${entry.events}).`, display: true }, { triggerTurn: true, deliverAs: "followUp" });
        } catch {}
      }
    });
  }

  // First-class model-callable tool so the agent can create its own monitors & wake up on events!
  pi.registerTool({
    name: "monitor",
    label: "Background Monitor",
    promptSnippet: "monitor: Start/list/stop persistent background shell monitors that automatically wake you whenever output lines appear",
    description:
      "Manage persistent background shell watchers (logs, builds, polls, file watches). " +
      "Each non-empty stdout/stderr line (coalesced over 400ms) automatically wakes the session with a [monitor:<name>] event, even while idle. " +
      "Actions: 'start' (requires name & command), 'list', 'stop' (name or 'all').",
    parameters: Type.Object({
      action: Type.String({ description: "'start', 'list', or 'stop'." }),
      name: Type.Optional(Type.String({ description: "Monitor identifier (required for 'start'; name or 'all' for 'stop')." })),
      command: Type.Optional(Type.String({ description: "Bash command to run in background (required for 'start')." })),
      timeout_s: Type.Optional(Type.Number({ description: "Optional max lifetime in seconds (default 3600; 0 = unlimited)." })),
    }),
    async execute(_id, params: { action: string; name?: string; command?: string; timeout_s?: number }, _sig, _upd, ctx) {
      const act = (params.action || "").toLowerCase();
      if (act === "list") {
        if (!monitors.size) return { content: [{ type: "text", text: "No active monitors." }] };
        const rows = [...monitors.values()].map(
          (m) => `- ${m.id} (events=${m.events}, age=${Math.round((Date.now() - m.startedAt) / 1000)}s): ${m.command}`
        );
        return { content: [{ type: "text", text: rows.join("\n") }] };
      }
      if (act === "stop") {
        if (!params.name || params.name === "all") {
          const n = monitors.size;
          stopAll();
          return { content: [{ type: "text", text: `Stopped ${n} monitor(s).` }] };
        }
        const ok = stopOne(params.name);
        return { content: [{ type: "text", text: ok ? `Stopped monitor '${params.name}'.` : `Unknown monitor '${params.name}'.` }], isError: !ok };
      }
      if (act === "start") {
        if (!params.name || !params.command) {
          return { content: [{ type: "text", text: "action='start' requires name and command." }], isError: true };
        }
        const cleanId = params.name.replace(/[^A-Za-z0-9._-]/g, "_");
        startMonitor(cleanId, params.command, ctx?.cwd || process.cwd(), params.timeout_s ?? 3600);
        return { content: [{ type: "text", text: `Started monitor '${cleanId}'. Output lines will automatically wake this session.` }] };
      }
      return { content: [{ type: "text", text: `Unknown action '${act}'; use 'start', 'list', or 'stop'.` }], isError: true };
    },
  });

  pi.registerCommand("monitor", {
    description: "Background process monitor: /monitor start <name> :: <cmd> | list | stop <name|all>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "list") {
        if (!monitors.size) { ctx.ui.notify("No active monitors. Usage: /monitor start <name> :: <cmd>", "info"); return; }
        ctx.ui.notify([...monitors.values()].map((m) => `${m.id} (events=${m.events}, age=${Math.round((Date.now() - m.startedAt) / 1000)}s): ${m.command}`).join("\n"), "info");
        return;
      }
      if (trimmed.startsWith("stop ")) {
        const target = trimmed.slice(5).trim();
        if (target === "all") { stopAll(); ctx.ui.notify("Stopped all monitors.", "info"); }
        else ctx.ui.notify(stopOne(target) ? `Stopped monitor '${target}'.` : `No monitor '${target}'.`, "info");
        return;
      }
      if (trimmed.startsWith("start ")) {
        const body = trimmed.slice(6);
        const sep = body.indexOf("::");
        if (sep === -1) { ctx.ui.notify("Usage: /monitor start <name> :: <bash cmd>", "warning"); return; }
        const id = body.slice(0, sep).trim();
        const cmd = body.slice(sep + 2).trim();
        if (!id || !cmd) { ctx.ui.notify("Usage: /monitor start <name> :: <bash cmd>", "warning"); return; }
        startMonitor(id, cmd, ctx.cwd || process.cwd());
        ctx.ui.notify(`Started monitor '${id}'`, "info");
        return;
      }
      ctx.ui.notify("Usage: /monitor start <name> :: <cmd> | list | stop <name|all>", "warning");
    },
  });

  pi.on("session_before_switch", stopAll);
  pi.on("session_shutdown", stopAll);
  process.on("exit", stopAll);
}
