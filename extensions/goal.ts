import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";

interface GoalState {
  objective: string;
  verifyCmd?: string;
  maxAttempts: number;
  attempts: number;
  verifiedOnce: boolean;
}

const activeChecks = new Set<ReturnType<typeof spawn>>();
function killActiveChecks() {
  for (const c of activeChecks) {
    try { if (c.pid) process.kill(-c.pid, "SIGTERM"); } catch {}
    setTimeout(() => { try { if (c.pid) process.kill(-c.pid, "SIGKILL"); } catch {} }, 2000).unref?.();
  }
  activeChecks.clear();
}
function runCheckAsync(cmd: string, cwd: string, timeoutMs = 120_000): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", cmd], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    activeChecks.add(child);
    const chunks: Buffer[] = [];
    let bytes = 0;
    const onData = (b: Buffer) => { if (bytes < 512 * 1024) { chunks.push(b); bytes += b.length; } };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch {}
      setTimeout(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {} }, 2000).unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on("close", (code) => {
      clearTimeout(timer);
      activeChecks.delete(child);
      const out = Buffer.concat(chunks).toString("utf8") + (timedOut ? "\n[check timed out]" : "");
      resolve({ ok: !timedOut && code === 0, output: out.slice(-2000) });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      activeChecks.delete(child);
      resolve({ ok: false, output: String(err) });
    });
  });
}

export default function (pi: ExtensionAPI) {
  let goal: GoalState | null = null;

  pi.on("session_before_switch", () => { goal = null; killActiveChecks(); });
  pi.on("session_shutdown", () => { goal = null; killActiveChecks(); });

  pi.registerCommand("goal", {
    description: "Run a persistent verified goal loop: /goal [--cmd '<check>'] [--max N] <objective> | status | stop",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed || trimmed === "status") {
        ctx.ui.notify(
          goal
            ? `Active /goal (${goal.attempts}/${goal.maxAttempts}): ${goal.objective}` + (goal.verifyCmd ? ` | check: ${goal.verifyCmd}` : "")
            : "No active /goal. Usage: /goal [--cmd '<shell check>'] [--max 6] <objective>",
          "info"
        );
        return;
      }
      if (trimmed === "stop" || trimmed === "cancel") {
        goal = null;
        ctx.ui.notify("Stopped active /goal.", "info");
        return;
      }

      let rest = trimmed;
      let verifyCmd: string | undefined;
      let maxAttempts = 6;
      while (rest.startsWith("--")) {
        const cm = rest.match(/^--cmd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*/);
        if (cm) { verifyCmd = cm[1] || cm[2] || cm[3]; rest = rest.slice(cm[0].length); continue; }
        const mm = rest.match(/^--max\s+(\d+)\s*/);
        if (mm) { maxAttempts = Math.max(1, Math.min(25, parseInt(mm[1], 10))); rest = rest.slice(mm[0].length); continue; }
        break;
      }
      if (!rest.trim()) { ctx.ui.notify("Provide a goal objective after flags.", "warning"); return; }

      goal = { objective: rest.trim(), verifyCmd, maxAttempts, attempts: 0, verifiedOnce: false };
      ctx.ui.notify(`Started /goal (max ${maxAttempts} passes)`, "info");

      const prompt =
        `[GOAL MODE ACTIVE — max ${maxAttempts} iterations]\n` +
        `Objective: ${goal.objective}\n` +
        (verifyCmd ? `Verification command: ${verifyCmd}\n` : "") +
        `Work autonomously until fully verified. When complete, put GOAL_COMPLETE on its own final line.`;
      pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });

  pi.on("agent_end", async (event: any, ctx: any) => {
    if (!goal) return;
    const msgs = Array.isArray(event?.messages) ? event.messages : [];
    const lastAssistant = [...msgs].reverse().find((m: any) => m?.role === "assistant");
    if (lastAssistant?.stopReason === "aborted" || (lastAssistant?.stopReason === "error" && !event?.willRetry)) {
      ctx.ui?.notify?.(`/goal paused (${lastAssistant.stopReason}).`, "warning");
      goal = null;
      return;
    }

    goal.attempts += 1;
    const lastText = Array.isArray(lastAssistant?.content)
      ? lastAssistant.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n")
      : String(lastAssistant?.content || "");

    if (goal.verifyCmd) {
      const check = await runCheckAsync(goal.verifyCmd, ctx?.cwd || process.cwd());
      if (!goal) return;
      if (check.ok) {
        ctx.ui?.notify?.(`/goal verified (${goal.verifyCmd} passed on attempt ${goal.attempts})`, "info");
        goal = null;
        return;
      }
      if (goal.attempts >= goal.maxAttempts) {
        ctx.ui?.notify?.(`/goal stopped after ${goal.attempts} attempts (check failing).`, "warning");
        goal = null;
        return;
      }
      pi.sendUserMessage(
        `[GOAL CHECK FAILED — attempt ${goal.attempts}/${goal.maxAttempts}]\nCommand: ${goal.verifyCmd}\nOutput:\n${check.output}\n\nFix and re-verify.`,
        { deliverAs: "followUp" }
      );
      return;
    }

    if (/^GOAL_COMPLETE\s*$/m.test(lastText)) {
      if (goal.verifiedOnce) {
        ctx.ui?.notify?.(`/goal completed & verified in ${goal.attempts} turns.`, "info");
        goal = null;
        return;
      }
      goal.verifiedOnce = true;
      if (goal.attempts < goal.maxAttempts) {
        pi.sendUserMessage(
          `[GOAL VERIFICATION PASS ${goal.attempts}/${goal.maxAttempts}] Independently verify every requirement of: ${goal.objective}. If genuinely complete, end with GOAL_COMPLETE on its own line.`,
          { deliverAs: "followUp" }
        );
        return;
      }
    }

    if (goal.attempts >= goal.maxAttempts) {
      ctx.ui?.notify?.(`/goal reached max attempts (${goal.maxAttempts}).`, "warning");
      goal = null;
      return;
    }
    pi.sendUserMessage(
      `[GOAL CONTINUATION ${goal.attempts}/${goal.maxAttempts}] Continue working on: ${goal.objective}. End with GOAL_COMPLETE on its own line once verified.`,
      { deliverAs: "followUp" }
    );
  });
}
