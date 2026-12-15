import {
  createBashToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const HARD_BG_CAP_MS = 1_800_000; // 30 minutes
const EARLY_BUFFER_MAX_BYTES = 512 * 1024;

interface BgJob {
  taskId: string;
  pid: number;
  cmd: string;
  outputPath: string;
  child: ChildProcess;
  hardTimer: ReturnType<typeof setTimeout>;
  stream: fs.WriteStream;
  settled: boolean;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch {} }
  const t = setTimeout(() => {
    try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
  }, 2000);
  t.unref?.();
}

function readTail(filePath: string, maxChars = 1200): string {
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxChars * 2);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8");
      return text.length <= maxChars ? text : text.slice(-maxChars);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export default function (pi: ExtensionAPI) {
  const bgJobs = new Map<string, BgJob>();
  const activeFgBackgrounders = new Set<(reason: string) => void>();

  // When the user sends a mid-turn steer, wait until Pi commits it to the steering queue
  // (ctx.hasPendingMessages()), then immediately move any blocking foreground bash jobs to background.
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

  const cleanupAllBg = () => {
    for (const job of bgJobs.values()) {
      clearTimeout(job.hardTimer);
      if (!job.settled) killGroup(job.pid);
      try { job.stream.end(); } catch {}
    }
    bgJobs.clear();
  };

  pi.on("session_shutdown", cleanupAllBg);

  // Override built-in `bash` using Pi's own createBashToolDefinition (preserves dynamic ctx.cwd,
  // PI_* env vars, OutputAccumulator/truncation, structuredContent, and TUI renderers) while adding
  // 60s auto-backgrounding + automatic wake-up when no explicit `timeout` is given.
  const baseBash = createBashToolDefinition(process.cwd(), {
    operations: {
      exec: (command, cwd, { onData, signal, timeout, env }) =>
        new Promise<{ exitCode: number | null }>((resolve, reject) => {
          const autoBgMs = Math.max(
            500,
            Number(process.env.PI_BASH_AUTO_BG_MS) || 60_000,
          );
          const hasExplicitTimeout =
            typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0;

          const child = spawn("bash", ["-c", command], {
            cwd,
            env: env ?? process.env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          });

          let settled = false;
          let backgrounded = false;
          let bgJob: BgJob | undefined;
          let earlyBytes = 0;
          const earlyChunks: Buffer[] = [];
          let timer: ReturnType<typeof setTimeout> | undefined;

          const onAbort = () => {
            if (settled || backgrounded) return;
            settled = true;
            activeFgBackgrounders.delete(moveToBackground);
            if (timer) clearTimeout(timer);
            killGroup(child.pid);
            reject(new Error("aborted"));
          };

          if (signal) {
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }

          const handleChunk = (chunk: Buffer) => {
            if (backgrounded && bgJob) {
              try { bgJob.stream.write(chunk); } catch {}
              return;
            }
            if (!settled) {
              onData(chunk);
              if (!hasExplicitTimeout && earlyBytes < EARLY_BUFFER_MAX_BYTES) {
                earlyChunks.push(chunk);
                earlyBytes += chunk.length;
              }
            }
          };

          child.stdout?.on("data", handleChunk);
          child.stderr?.on("data", handleChunk);

          const moveToBackground = (reason: string) => {
            if (settled || backgrounded) return;
            backgrounded = true;
            settled = true;
            activeFgBackgrounders.delete(moveToBackground);
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onAbort);

            const taskId = `bash-bg-${crypto.randomBytes(4).toString("hex")}`;
            const outputPath = path.join(os.tmpdir(), `pi-${taskId}.log`);
            const stream = fs.createWriteStream(outputPath, { flags: "a" });
            for (const c of earlyChunks) stream.write(c);
            earlyChunks.length = 0;

            const capMs = hasExplicitTimeout
              ? Math.min(timeout * 1000, HARD_BG_CAP_MS)
              : HARD_BG_CAP_MS;
            const hardTimer = setTimeout(() => {
              if (bgJob && !bgJob.settled) {
                try { bgJob.stream.write(`\n[hard-timeout after ${Math.round(capMs / 1000)}s]\n`); } catch {}
                killGroup(child.pid);
              }
            }, capMs);
            hardTimer.unref?.();

            bgJob = {
              taskId,
              pid: child.pid ?? 0,
              cmd: command,
              outputPath,
              child,
              hardTimer,
              stream,
              settled: false,
            };
            bgJobs.set(taskId, bgJob);

            onData(
              Buffer.from(
                `\n\n[Moved to background (${reason}) | taskId=${taskId} | pid=${child.pid ?? 0} | log=${outputPath}. Still running; you can handle the steer now and will be woken automatically when it finishes.]`
              ),
            );
            resolve({ exitCode: 0 });
          };

          activeFgBackgrounders.add(moveToBackground);

          if (hasExplicitTimeout) {
            timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              activeFgBackgrounders.delete(moveToBackground);
              if (signal) signal.removeEventListener("abort", onAbort);
              killGroup(child.pid);
              reject(new Error(`timeout:${timeout}`));
            }, Math.min(timeout * 1000, 2_147_483_647));
          } else {
            const secs = Math.round(autoBgMs / 100) / 10;
            timer = setTimeout(() => moveToBackground(`after ${secs}s`), autoBgMs);
          }

          child.on("error", (err) => {
            activeFgBackgrounders.delete(moveToBackground);
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onAbort);
            if (!settled) {
              settled = true;
              reject(err);
            }
          });

          child.on("close", (code, sig) => {
            activeFgBackgrounders.delete(moveToBackground);
            if (timer) clearTimeout(timer);
            if (signal) signal.removeEventListener("abort", onAbort);
            if (backgrounded && bgJob) {
              bgJob.settled = true;
              clearTimeout(bgJob.hardTimer);
              bgJobs.delete(bgJob.taskId);
              bgJob.stream.end(() => {
                const tail = readTail(bgJob!.outputPath, 1200).trim();
                const status = code === 0 ? "completed (exit 0)" : `exited (code=${code ?? "null"}${sig ? `, signal=${sig}` : ""})`;
                const msg = [
                  `[bash-bg ${bgJob!.taskId}] ${status}`,
                  `Command: ${bgJob!.cmd.slice(0, 140)}`,
                  `Log: ${bgJob!.outputPath}`,
                  tail ? `Tail:\n${tail}` : "(no output)",
                ].join("\n");
                try {
                  pi.sendMessage(
                    { customType: "bash-bg-event", content: msg, display: true, details: { taskId: bgJob!.taskId, code, outputPath: bgJob!.outputPath } },
                    { triggerTurn: true, deliverAs: "followUp" },
                  );
                } catch {}
              });
              return;
            }
            if (!settled) {
              settled = true;
              const resolved = code ?? (sig ? 128 : 1);
              resolve({ exitCode: resolved });
            }
          });
        }),
    },
  });

  pi.registerTool({
    ...baseBash,
    description:
      baseBash.description +
      " When timeout is omitted, commands running longer than 60s automatically move to the background (streaming to /tmp/pi-bash-bg-*.log and waking you on exit) so you stay responsive; pass an explicit timeout (seconds) for a hard timeout.",
  });

  // Cache-safe context meter appended to top-level tool results (never mutates earlier messages).
  pi.on("tool_result", (event: any, ctx) => {
    if (event.parentToolCallId) return;
    const usage = ctx.getContextUsage?.();
    if (!usage || usage.tokens == null || !usage.contextWindow) return;
    const usedK = Math.round(usage.tokens / 1000);
    const winK = Math.round(usage.contextWindow / 1000);
    const pct = Math.round((usage.tokens / usage.contextWindow) * 100);
    const tag = `\n[ctx: ${usedK}k/${winK}k (${pct}%)]`;
    const content = Array.isArray(event.content) ? [...event.content] : [];
    const lastTextIdx = content.map((b: any) => b?.type === "text").lastIndexOf(true);
    if (lastTextIdx >= 0) {
      content[lastTextIdx] = {
        ...content[lastTextIdx],
        text: String(content[lastTextIdx].text ?? "") + tag,
      };
    } else {
      content.push({ type: "text", text: tag.trim() });
    }
    return {
      content,
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });
}
