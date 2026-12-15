# pi-harness

Custom production extensions for [Pi Coding Agent](https://pi.dev) (`@earendil-works/pi-coding-agent` ≥ 1.10), evolved through controlled harness benchmarks on `gemini-4-neon` (high), live production telemetry, and real RPC stress tests.

> **Provider note:** Default subagent/reviewer provider strings in `extensions/agent.ts` and `extensions/persistent/index.ts` reference a local `cliproxy` provider — swap those to your own provider/model IDs if you use direct API providers.

---

## Quick Install

Requires **Node ≥ 22.5** (for built-in `node:sqlite`) and `@earendil-works/pi-coding-agent` ≥ 1.10.

```bash
# Install all 7 extensions as a Pi package
pi install git:github.com/VatsaPatel/pi-harness

# Or try for a single session without modifying settings.json
pi -e git:github.com/VatsaPatel/pi-harness
```

Want only a subset? Copy individual files from `extensions/` into `~/.pi/agent/extensions/` (only `repl.ts` requires `acorn`; `typebox` is used for tool schemas).

Recommended `~/.pi/agent/settings.json` flags (see [`settings.example.json`](./settings.example.json)):

```json
{
  "steeringMode": "all",
  "defaultProjectTrust": "always",
  "notices": { "cacheMisses": true }
}
```

---

## Extensions Included (7)

| Extension | Tools / Commands | What It Adds |
|---|---|---|
| [`extensions/guardrails.ts`](./extensions/guardrails.ts) | Overrides `bash` | **60s auto-backgrounding** (`PI_BASH_AUTO_BG_MS`, 30m hard cap, auto-wake on exit, explicit `timeout` respected as hard cap), **~13 ms mid-turn steer** (instantly backgrounds blocking shell commands when you type mid-turn), and a **cache-safe context meter** (`[ctx: Xk/Yk (Z%)]` appended to `tool_result` instead of mutating the system prompt). |
| [`extensions/agent.ts`](./extensions/agent.ts) | `agent`, `send_message` | **Native RPC subagent tree** with a SQLite message hub: cross-model selection, prompt-cache-preserving `fork: true`, git worktree isolation (`isolation: "worktree"`), background auto-wake, steer/timeout auto-backgrounding (healthy timed-out or steered children move to background instead of aborting), and `HONCHO_ENABLED=false` isolation so ephemeral workers never pollute user memory. |
| [`extensions/monitor.ts`](./extensions/monitor.ts) | `monitor`, `/monitor` | Streaming background process watcher with regex line filtering, line-rate throttling, and automatic agent wake-ups on matching stdout/stderr events. |
| [`extensions/goal.ts`](./extensions/goal.ts) | `/goal` | Verifier-gated autonomous loop (`/goal [--cmd '<check>'] [--max N] <objective> | status | stop`): re-prompts the agent with failing command output until the verification command exits 0 or the iteration budget is reached. |
| [`extensions/persistent/`](./extensions/persistent/index.ts) | `/persistent`, `clock` | Long-horizon persistent mode with a 12h rolling deadline, an **independent cross-model reviewer gate** (fresh reviewer inspects artifacts, not just conclusions) before substantial runs settle, and a one-shot completion check. |
| [`extensions/protected-paths.ts`](./extensions/protected-paths.ts) | `tool_call` guard | Symlink-safe blocklist preventing `write`/`edit` on `.env*` (while allowing `.env.example`/`.sample`/`.template`/`.dist`), `credentials.json`, `.honcho/config.json`, `.pi/agent/auth.json`, `.claude/settings.local.json`, and `*.pem`/`*.key`/`*.p12`. |
| [`extensions/repl.ts`](./extensions/repl.ts) | `REPL`, `/repl` | Optional persistent Node.js VM sandbox (`acorn`-parsed persistent bindings, `$` shell helper, `sqlite()` with `.prepare()` + array/named param normalization, thenable `file()`, `edit()`, `write()`, `agent()`, `monitor()`, instant steer backgrounding). Prompted as **optional behind bash/skills** (see benchmark findings below). |

---

## How We Converged to This Setup

### 1. Harness Selection: Why Pi + Extensions?

We benchmarked **8 agent harness setups** under controlled conditions (`gemini-4-neon`, high reasoning effort, leveled read-only memory access) across two real workloads:
1. **Coding Holdout:** 4 real repository tasks evaluated against **13 hidden `pytest` checks** (300s cap per task).
2. **Multi-Source Research & Synthesis:** 9 live data sources + memory lookup, graded **blind out of 40** across 4 rubric dimensions (Search, Accuracy, Signal, Actionability).

![Agent Harness Benchmarks: Blind-Judged Synthesis & Coding Holdout](./docs/harness-eval-summary.png)

| Harness | Coding Avg Wall | Coding Holdout | Synthesis Wall | Synthesis Calls | Blind Judge (/40) |
|---|---:|---:|---:|---:|---:|
| **Pi (custom + extensions)** | **85.5s** | **13/13** | 322s *(242s pure bash)* | 28 | **36/40 (#1 tie)** |
| **Pi (stock)** | 93.4s | 12/13 | **242s** | 28 | **36/40 (#1 tie)** |
| Claude Code | 159.3s | 11/13 *(1 timeout)* | 352s | 28 | 35/40 |
| Pi (+codemode JS) | 147.4s | 12/13 | 323s | 11 | 34/40 |
| Hermes Agent | — | — | 180s | 13 | 33/40 |
| Codex CLI | 144.0s | 12/13 | 277s | 37 | 31/40 |
| Copilot CLI | 174.3s | 12/13 *(1 timeout)* | 358s | 42 | 29/40 |
| Copilot Fusion *(dynamic router)* | 57.6s* | 12/13 | 168s* | 33 | 23/40 |

*\*Copilot Fusion dynamically routed turns across different models (Opus 5.5 / GPT-6.1 on coding; GPT-6.2 Sol medium with 0 memory calls on synthesis).*

**Takeaway:** Stock Pi already had the strongest speed-to-quality Pareto frontier on `gemini-4-neon`. Adding lightweight extensions pushed coding holdout to **13/13** while keeping Pi's minimal Turn-1 footprint (**~6.5K tokens** with CLI skills instead of MCP bloat).

---

### 2. Pure Bash vs. JavaScript REPL / Code Mode

We initially hypothesized a persistent JS `REPL` would beat `bash` by batching parallel calls and filtering noisy outputs in code. Across **20 controlled runs** (8 synthesis iterations + 12 coding runs) and **29 live production sessions (3,121 tool calls)**, we found the opposite for CLI-first workflows on Neon:

![Pure Bash vs. JavaScript REPL in Coding & Research Agents](./docs/repl-vs-bash-eval.png)

#### Full Synthesis Iteration History (All 8 Pi Runs, `gemini-4-neon` high)

| Iteration | Wall Time | Turns | Output Tokens | Peak Context | Blind Score / Outcome |
|---|---:|---:|---:|---:|---|
| 1. **Pi stock (pure parallel bash)** | **241.5s** | 13 | 20.6K | 281K | **36/40 (#1)** |
| 2. `codemode-only` (no bash) | 17.8s | 4 | 0.9K | — | **FAILED** (0/12 checks, bailed) |
| 3. `+codemode` (stateless JS) | 322.5s | 12 | 27.4K | 251K | 34/40 |
| 4. `REPL` proto #1 (pre-audit) | 600.1s | 24 | 28.0K | — | **TIMEOUT** (22 REPL calls) |
| 5. `REPL` proto #2 (post-audit) | 600.1s | 17 | 25.0K | — | **TIMEOUT** (16 REPL calls) |
| 6. `REPL v1` (hardened) | 322.4s | 27 | 25.8K | 207K | **36/40** (4 API errors) |
| 7. `REPL v2` (fixed `require`, `sqlite.prepare`, thenable `file`, batching) | 341.4s | 20 | 26.0K | **173K** | 32/40 (0 API, 3 quote errs) |
| 8. `Guided v3` (bash default, REPL optional) | 369.0s *(~249s ex-120s cap)* | **10** | **19.5K** | 361K | 34/40 (chose **0 REPL calls**) |

#### Reconciling Peak Context vs. Speed (MCP-Heavy vs. CLI-First)
- **Where JS REPL / Code Mode genuinely wins:** **Peak context reduction** on noisy multi-source research — **−38%** on Pi synthesis (`281K → 173K`) and **−51%** in our earlier 174-tool MCP Claude Code evaluation (`83.8K → 41.0K`, −54% API cost on Sonnet 5.5). It also shines for models RL-trained on Code Mode (e.g., Opus 5.5) and programmatic fan-out over MCPs/subagents.
- **Why Pure Bash won here:** Once we replaced local MCP servers with CLI skills, `bash` already had near-zero schema tax and native filtering (`jq`, `rg`, `python3`). Even after four rounds of REPL polish (eliminating all API errors), JS REPL remained **+41% slower** on synthesis, **+58% slower** on coding (`147.4s` vs `93.4s`), burned **+26–64% more output tokens**, and when both tools were exposed in production, models chose `bash` **2,134 times (68.4%)** vs. `REPL` **24 times (0.8%, 4/29 chats)** — an **89× preference**.
- **Convergence:** Keep `repl.ts` installed as an **optional background tool** rather than replacing `bash`.

---

### 3. Production Hardening & Real Live RPC Benchmarks

After auditing real multi-hour Pi sessions, we targeted every remaining bottleneck and verified each fix with live Pi RPC tests before shipping:

1. **Instant Mid-Turn Steer (`16,011 ms → 13 ms`):**
   - *Problem:* Typing a follow-up mid-turn waited for the current blocking `bash`, `agent()`, or `REPL $` call to finish (16+ seconds on a 15s command).
   - *Fix:* Set `steeringMode: "all"` and hook `pi.on("input")` + `ctx.hasPendingMessages()` across `guardrails.ts`, `agent.ts`, and `repl.ts` to immediately move blocking calls into background jobs (preserving output streams & auto-wake) so the agent processes the steer immediately.
   - *Verified live RPC latencies:* `bash` steer **13 ms**, 2 rapid coalesced steers **14 ms**, foreground `agent()` steer **13 ms**, `REPL $` steer **13 ms**, live memory + steer **15 ms** (0 errors), while explicit `timeout=2` hard limits remain intact (**2,010 ms**).

2. **60s Built-In Bash Auto-Backgrounding + Cache-Safe Context Meter** *(inspired by Microsoft Research's FreeHand paper)*:
   - Long-running shell commands automatically detach at 60s (`PI_BASH_AUTO_BG_MS`), write full output to a spill file, and wake the agent on completion — keeping the agent responsive without killing healthy builds/tests.
   - Context utilization `[ctx: Xk/Yk (Z%)]` is appended to top-level `tool_result` messages rather than the system prompt, preserving 100% prefix prompt-cache hits.

3. **Zero-MCP Skills Architecture:**
   - Replaced local MCP servers with CLI-backed skills, cutting Turn-1 context overhead to **~6.5K tokens** while keeping tool execution composable in `bash`.

4. **Compaction Decision (Benchmarked & Skipped):**
   - Tested custom compaction extensions on a ~57K-token session (`gemini-4-neon` high): stock Pi compaction achieved **8/8 recall** in **15.5s** with **0 Turn-1 token tax**. With 1M-context frontier models, custom compaction added complexity/TUI-only edge cases without meaningful benefit.

---

## Running the Test Suite

[`tests/harness.test.mjs`](./tests/harness.test.mjs) runs **9 end-to-end tests** (unit + live headless Pi RPC runs covering protected paths, SQLite param handling, live REPL bindings, live subagent `fork: true` + git worktree isolation, and live bash auto-backgrounding + context meter):

```bash
npm install
node --test tests/harness.test.mjs
```

All 9/9 tests pass against Pi 1.10.0 (~66s total).

---

## License

MIT
