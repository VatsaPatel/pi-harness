import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// /persistent: Codex's Persistent mode for Pi. GPT-6.3 Astra is trained on Codex's persistent-mode prompts, so we
// send the same ones in the same shape Codex does (`codex debug prompt-input`):
//   - a `<persistent_mode>` section in the developer/system prompt with the persistent instructions
//   - per user turn, `<developer_instructions>{turn budget}</developer_instructions>\n\nThe task deadline is … UTC.`
//   - a clock tool (Codex: clock.curr_time) so the model can check time against the deadline
// The API-level persistent reasoning (reasoning.experimental.persistent) is not available through GitHub Copilot,
// so this is the harness half only. Prompts come from Codex's catalog when present, else the bundled snapshot.

interface PersistentPrompts {
  instructions: string;
  budgetInstructions: string;
  deadlineTemplate: string;
  budgetSeconds: number;
  refreshSeconds: number;
  source: string;
}

const CATALOG = path.join(os.homedir(), ".codex", "model-catalog-gpt56-1m.json");
const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "prompts.json");
const ENTRY_TYPE = "persistent-mode";

function fromMessages(mm: any, source: string): PersistentPrompts | null {
  const budget = mm?.persistent_turn_budget;
  if (!mm?.persistent_instructions || !budget?.instructions) return null;
  return {
    instructions: String(mm.persistent_instructions).trim(),
    budgetInstructions: String(budget.instructions).trim(),
    deadlineTemplate: String(budget.deadline_template || "The task deadline is {{ deadline }}."),
    budgetSeconds: Number(budget.budget_seconds || 86400),
    refreshSeconds: Number(budget.refresh_interval_seconds || 43200),
    source,
  };
}

export function loadPrompts(catalogPath = CATALOG, snapshotPath = SNAPSHOT): PersistentPrompts {
  try {
    const models = JSON.parse(fs.readFileSync(catalogPath, "utf8"))?.models ?? [];
    const astra = models.find((m: any) => m?.slug === "gpt-6.3-astra");
    const p = fromMessages(astra?.model_messages, catalogPath);
    if (p) return p;
  } catch {}
  const snap = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
  const p = fromMessages(snap, snapshotPath);
  if (!p) throw new Error(`no persistent-mode prompts in ${catalogPath} or ${snapshotPath}`);
  return p;
}

// Codex renders deadlines as `2026-12-15 09:45:22 UTC`.
export function formatUtc(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export function budgetMessage(p: PersistentPrompts, deadlineMs: number): string {
  const deadline = p.deadlineTemplate.replace("{{ deadline }}", formatUtc(deadlineMs));
  return `<developer_instructions>${p.budgetInstructions}</developer_instructions>\n\n${deadline}`;
}

// The persistent-mode text is written for Codex's harness. Keep it verbatim (the model is trained on it) and map the
// Codex-only pieces to what Pi actually has.
const REVIEWERS = "`cliproxy-anthropic/claude-opus-5-5` or `cliproxy/gemini-4-neon` when you are a GPT model; `cliproxy/gpt-6.3-astra` or `cliproxy/gemini-4-neon` otherwise";
// Runs with at least this many tool calls get the review gate before they finish; quick questions don't.
const REVIEW_GATE_MIN_TOOL_CALLS = 15;

export function piHarnessNotes(activeTools: string[]): string {
  const has = (t: string) => activeTools.includes(t);
  const wait = [
    has("bash") && "`bash` with an explicit `timeout` blocks for that long, which keeps your run open (e.g. `sleep 600` with timeout 660)",
    has("bash") && "a `bash` command without `timeout` that runs past 60s moves to the background and wakes you when it exits",
    has("monitor") && "`monitor` streams new lines from a log or poll and wakes you on each one",
  ].filter(Boolean);
  return [
    "## Pi harness",
    "You are running in Pi, not Codex. Where the instructions above name Codex features:",
    "- Pi ends your run as soon as you reply without calling a tool. There is no `final` channel and no `functions.send_message_to_user_async`: share interim results as brief text in the same response as your next tool call, and send a reply without tool calls only when you are done.",
    "- `update_up_next` does not exist here; skip it.",
    wait.length ? `- To wait or sleep between checks: ${wait.join("; ")}.` : "- There is no sleep tool here; avoid waiting unless the user's goal requires it.",
    "- \"Never create automations\" includes scheduled tasks, cron jobs and timers.",
    "- `clock.curr_time` is the `clock` tool.",
    "",
    "## Independent review",
    "Don't be the only judge of your own work. At each major milestone and before your final answer, get an independent review:",
    has("agent")
      ? `- Spawn a fresh reviewer with \`agent\` (\`fork: false\`) on a different model family than yours (${REVIEWERS}; never Fable).`
      : `- Use a fresh reviewer on a different model family than yours (${REVIEWERS}; never Fable), with no access to your conversation.`,
    "- Give it the user's original request and the paths to your notes, results and code, not your conclusions or reasoning, so it judges the evidence on its own.",
    "- Ask it: (1) Is the request fully met? (2) Which single next branch or check is most likely to change the recommendation? (3) Which claims are unsupported or overstated?",
    "- Act on its answer: run the branch it names or fix the claims, then review again at the next milestone. Finish only when a reviewer agrees nothing within scope would materially change the outcome, and say what the reviewer concluded.",
  ].join("\n");
}

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let deadlineMs = 0;
  let budgetSetAt = 0;
  // Per user request: tool calls so far, whether an independent reviewer was spawned, whether the gate already fired.
  let toolCalls = 0;
  let reviewerSpawned = false;
  let reviewGateUsed = false;

  pi.registerFlag("persistent", { description: "Start in persistent mode (see /persistent)", type: "boolean", default: false });

  const reconstruct = (ctx: ExtensionContext) => {
    enabled = Boolean(pi.getFlag("persistent"));
    for (const entry of ctx.sessionManager.getBranch() as any[]) {
      if (entry?.type === "custom" && entry.customType === ENTRY_TYPE) enabled = Boolean(entry.data?.enabled);
    }
    deadlineMs = 0;
    syncClock();
  };

  const syncClock = () => {
    const active = new Set(pi.getActiveTools());
    if (enabled === active.has("clock")) return;
    if (enabled) active.add("clock");
    else active.delete("clock");
    pi.setActiveTools([...active]);
  };

  pi.on("session_start", async (_e, ctx) => reconstruct(ctx));
  pi.on("session_tree", async (_e, ctx) => reconstruct(ctx));

  pi.registerTool({
    name: "clock",
    label: "Clock",
    description:
      "clock.curr_time: returns the current time (UTC and local) and, in persistent mode, the task deadline and time remaining. " +
      "Use it to check the current time after long periods of thinking or work.",
    parameters: Type.Object({}),
    defaultActive: false,
    async execute() {
      const now = Date.now();
      const local = new Date(now).toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour12: false });
      const lines = [`curr_time: ${formatUtc(now)}`, `local (America/Los_Angeles): ${local}`];
      if (enabled && deadlineMs) {
        const left = Math.max(0, deadlineMs - now) / 1000;
        lines.push(`deadline: ${formatUtc(deadlineMs)} (${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m remaining)`);
      }
      return { content: [{ type: "text", text: lines.join("\n") }], details: { now, deadlineMs } };
    },
  });

  pi.registerCommand("persistent", {
    description: "Persistent mode (Codex/GPT-6.3 Astra style): /persistent [on|off|status]",
    getArgumentCompletions: (prefix: string) =>
      ["on", "off", "status"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v })),
    handler: async (args, ctx) => {
      // Like Codex: `/persistent` toggles, `/persistent on|off|status`, and `/persistent <request>` turns it on and sends
      // the request.
      const raw = args.trim();
      const word = raw.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
      if (word === "status" && raw.length === word.length) {
        ctx.ui.notify(`Persistent mode is ${enabled ? "on" : "off"}${enabled && deadlineMs ? `; deadline ${formatUtc(deadlineMs)}` : ""}.`, "info");
        return;
      }
      const keyword = word === "on" || word === "off" ? word : "";
      const request = (keyword ? raw.slice(word.length) : raw).trim();
      const next = keyword === "off" ? false : keyword === "on" || request ? true : !enabled;
      if (next !== enabled) {
        if (next) {
          try { loadPrompts(); } catch (err) { ctx.ui.notify(String(err), "error"); return; }
        }
        enabled = next;
        deadlineMs = 0;
        pi.appendEntry(ENTRY_TYPE, { enabled });
        syncClock();
        const model = String((ctx as any).model?.id ?? "");
        const note = enabled && !/gpt-6\.3-astra/.test(model) ? ` (tuned for GPT-6.3 Astra; current model is ${model || "unknown"})` : "";
        ctx.ui.notify(`Persistent mode ${enabled ? "on" : "off"}${note}.`, "info");
      } else if (!request) {
        ctx.ui.notify(`Persistent mode is already ${enabled ? "on" : "off"}.`, "info");
      }
      if (request) pi.sendUserMessage(request, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });

  pi.on("before_agent_start", async (event: any) => {
    const sections = event.systemPromptOptions?.sections;
    if (!enabled) {
      if (sections && "persistent_mode" in sections) delete sections.persistent_mode;
      return;
    }
    const p = loadPrompts();
    const instructions = `${p.instructions}\n\n${piHarnessNotes(pi.getActiveTools())}`;
    if (sections) sections.persistent_mode = instructions;
    syncClock();
    if (event.messageType !== "user") return;
    toolCalls = 0;
    reviewerSpawned = false;
    reviewGateUsed = false;
    // Codex starts a fresh budget for each user turn.
    const now = Date.now();
    deadlineMs = now + p.budgetSeconds * 1000;
    budgetSetAt = now;
    return {
      ...(sections ? {} : { systemPrompt: `${event.systemPrompt}\n\n<persistent_mode>\n${instructions}\n</persistent_mode>` }),
      message: { customType: "persistent-budget", content: budgetMessage(p, deadlineMs), display: false },
    };
  });

  pi.on("tool_execution_start", async (event: any) => {
    if (!enabled) return;
    toolCalls++;
    const a = event.args ?? {};
    if (event.toolName === "agent" && (a.action ?? "spawn") === "spawn" && a.fork !== true) reviewerSpawned = true;
  });

  // Before a substantial persistent run finishes, make sure someone other than the worker judged the result.
  pi.on("agent_before_settle", async (event: any) => {
    if (!enabled || reviewGateUsed || reviewerSpawned || toolCalls < REVIEW_GATE_MIN_TOOL_CALLS) return;
    reviewGateUsed = true;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "persistent-review-gate",
          content:
            "Before you finish: you haven't had an independent review yet. Follow the persistent-mode \"Independent review\" steps now " +
            "(fresh reviewer, different model family, original request plus paths to your artifacts, not your conclusions), act on what it finds, " +
            "then give your final answer including the reviewer's verdict.",
          display: false,
        },
      ],
      continue: true,
    };
  });

  // Codex refreshes the turn budget every refresh_interval_seconds of a long turn.
  pi.on("turn_start", async () => {
    if (!enabled || !deadlineMs) return;
    const p = loadPrompts();
    if (Date.now() - budgetSetAt < p.refreshSeconds * 1000) return;
    budgetSetAt = Date.now();
    deadlineMs = budgetSetAt + p.budgetSeconds * 1000;
    pi.sendMessage(
      { customType: "persistent-budget", content: `The previous reasoning budget and deadline no longer apply.\n\n${budgetMessage(p, deadlineMs)}`, display: false },
      { deliverAs: "steer" }
    );
  });
}
