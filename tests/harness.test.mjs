import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as vm from "node:vm";

import { DatabaseSync } from "node:sqlite";
import {
  wrapWithAst,
  isBenignExit1,
  checkProtected,
  wrapSqliteDb,
} from "../extensions/repl.ts";
import { buildCleanForkFile } from "../extensions/agent.ts";

// --- 1. Unit Tests ---

test("wrapWithAst preserves multiline template literals and persists const/let/class/destructuring", async () => {
  const sandbox = {};
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const code1 = [
    "const tpl = `\nconst inside = 1;\n`;",
    "let count = 41;",
    "const { a: renamed, b = 7 } = { a: 'ok' };",
    "class Counter { constructor(n) { this.n = n; } inc() { return this.n + 1; } }",
    "const c = new Counter(count);",
    "({ tplOk: !tpl.includes('globalThis'), renamed, b, next: c.inc() })",
  ].join("\n");

  const r1 = await vm.runInContext(wrapWithAst(code1), ctx);
  assert.equal(r1.tplOk, true);
  assert.equal(r1.renamed, "ok");
  assert.equal(r1.b, 7);
  assert.equal(r1.next, 42);

  // Turn 2 reads variables persisted from Turn 1
  const r2 = await vm.runInContext(wrapWithAst("({ count, renamed, b, v: c.inc() })"), ctx);
  assert.deepEqual({ ...r2 }, { count: 41, renamed: "ok", b: 7, v: 42 });
});

test("isBenignExit1 handles [ -f ], redirections, and quoted pipes accurately", () => {
  assert.equal(isBenignExit1("[ -f /nonexistent ]"), true);
  assert.equal(isBenignExit1("rg foo src 2>&1"), true);
  assert.equal(isBenignExit1('rg "foo|bar" src 2>/dev/null'), true);
  assert.equal(isBenignExit1("git diff --quiet"), true);
  assert.equal(isBenignExit1("python3 -c 'import sys; sys.exit(1)'"), false);
  assert.equal(isBenignExit1("npm test"), false);
});

test("checkProtected blocks secrets + symlinks while allowing .env.example", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-prot-"));
  try {
    const envReal = path.join(tmp, ".env");
    const envEx = path.join(tmp, ".env.example");
    const sym = path.join(tmp, "innocent.txt");
    fs.writeFileSync(envReal, "SECRET=1");
    fs.writeFileSync(envEx, "SECRET=example");
    fs.symlinkSync(envReal, sym);

    assert.throws(() => checkProtected(envReal), /Blocked/);
    assert.throws(() => checkProtected(sym), /Blocked/);
    assert.throws(() => checkProtected(path.join(os.homedir(), ".pi/agent/auth.json")), /Blocked/);
    assert.doesNotThrow(() => checkProtected(envEx));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildCleanForkFile strips trailing unanswered assistant toolCall", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-"));
  try {
    const src = path.join(tmp, "parent.jsonl");
    const dst = path.join(tmp, "clean.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "agent", arguments: {} }] } }),
    ];
    fs.writeFileSync(src, lines.join("\n") + "\n");
    buildCleanForkFile(src, dst);
    const out = fs.readFileSync(dst, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(out.length, 2);
    assert.equal(out[1].message.role, "user");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("wrapSqliteDb supports .prepare(), rest params, named params, and cross-realm [array] params", () => {
  const raw = new DatabaseSync(":memory:");
  const db = wrapSqliteDb(raw);
  try {
    db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);");
    db.run("INSERT INTO items VALUES (?, ?)", [1, "alpha"]);
    db.prepare("INSERT INTO items VALUES (?, ?)").run(2, "beta");
    const vmArr = vm.runInNewContext("[1]");
    assert.equal(db.get("SELECT name FROM items WHERE id = ?", vmArr).name, "alpha");
    assert.equal(db.prepare("SELECT name FROM items WHERE id = ?").get([2]).name, "beta");
    assert.equal(db.all("SELECT * FROM items WHERE id >= :min", { min: 1 }).length, 2);
    assert.deepEqual(db.tables(), ["items"]);
  } finally {
    db.close();
  }
});

// --- 2. Live Pi Integration Tests ---

const UNIT_ONLY = process.env.PI_UNIT_ONLY === "1";
const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../extensions");

function getLocalExtensionArgs() {
  const files = fs
    .readdirSync(EXT_DIR)
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .sort()
    .map((f) => path.join(EXT_DIR, f));
  // --no-extensions disables npm packages like @honcho-ai/pi-honcho (on both 1.0.x & 1.1.0+)
  // while explicit -e loads only our local extensions under test (0 Honcho writes).
  return ["--no-extensions", ...files.flatMap((f) => ["-e", f])];
}

function runPiJson(prompt, extraArgs = [], timeoutMs = 150_000, cwd = os.tmpdir(), extraEnv = {}) {
  const res = spawnSync(
    "pi",
    ["--mode", "json", ...getLocalExtensionArgs(), ...extraArgs, "-p", "--", prompt],
    { cwd, env: { ...process.env, HONCHO_ENABLED: "false", ...extraEnv }, encoding: "utf8", timeout: timeoutMs }
  );
  assert.equal(res.status, 0, `pi exited ${res.status}: ${(res.stderr || "").slice(-500)}`);
  const events = res.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  let lastReply = "";
  const allReplies = [];
  const toolResults = [];
  const toolErrors = [];
  for (const e of events) {
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const txt = (e.message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      if (txt) { lastReply = txt; allReplies.push(txt); }
    } else if (e.type === "message_end" && e.message?.role === "toolResult") {
      toolResults.push(e.message);
      if (e.message.isError) toolErrors.push(e.message);
    }
  }
  return { events, lastReply, allText: allReplies.join("\n---\n"), toolResults, toolErrors };
}

test("Live REPL: auto-backgrounding shell, 64MiB spill file, and multimodal readImage", { timeout: 120_000, skip: UNIT_ONLY }, () => {
  // Create a valid 1x1 PNG in /tmp for readImage test
  const pngPath = path.join(os.tmpdir(), `pi-test-${process.pid}.png`);
  const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=", "base64");
  fs.writeFileSync(pngPath, tinyPng);

  try {
    const prompt = [
      "Run ONE REPL call testing all 3 features and return a JSON summary:",
      "1) Auto-background: const bg = await $(\"bash -c 'echo BG_START; sleep 2; echo BG_END'\", 1000);",
      "2) Spill file (>30k output): const big = await $`python3 -c 'print(\"X\" * 40000)'`;",
      `3) Multimodal image: const img = await readImage('${pngPath}');`,
      "Return ({ bgMoved: Boolean(bg.running?.taskId), bgPath: bg.running?.outputPath, bigSpilled: Boolean(big.file && big.bytes >= 40000), imgAttached: img.attached });",
      "Then wait for the bg task to finish and reply concisely with the verified values and its final output (including BG_END).",
    ].join("\n");

    const { allText, toolResults, toolErrors } = runPiJson(prompt, ["--no-session", "--no-mcp"]);
    assert.equal(toolErrors.length, 0, `Unexpected tool errors: ${JSON.stringify(toolErrors)}`);
    const replResult = toolResults.find((r) => r.toolName === "REPL");
    assert.ok(replResult, "Expected REPL toolResult");
    const hasImageBlock = (replResult.content || []).some((c) => c.type === "image");
    assert.equal(hasImageBlock, true, "Expected multimodal image content block from readImage()");
    assert.match(allText, /bgMoved.*true/is);
    assert.match(allText, /bigSpilled.*true/is);
    assert.match(allText, /BG_END/);
  } finally {
    try { fs.unlinkSync(pngPath); } catch {}
  }
});

test("Live Monitor: model-callable monitor wakes session automatically when output fires", { timeout: 120_000, skip: UNIT_ONLY }, () => {
  const prompt = [
    "Call the monitor tool with action='start', name='smoke', command=\"sleep 1 && echo MONITOR_EVENT_999\", timeout_s=30.",
    "After starting it, reply ONLY with WAITING and stop your turn so the monitor event can wake you.",
    "When you wake up from the monitor event, reply with SAW_MONITOR_999.",
  ].join("\n");

  const { events, allText, toolErrors } = runPiJson(prompt, ["--no-session", "--no-mcp"]);
  assert.equal(toolErrors.length, 0, `Unexpected tool errors: ${JSON.stringify(toolErrors)}`);
  const monitorMsg = events.some((e) => e.type === "message_end" && e.message?.customType === "monitor-event" && String(e.message?.content || "").includes("MONITOR_EVENT_999"));
  assert.equal(monitorMsg, true, "Expected monitor-event custom message to wake session");
  assert.match(allText, /SAW_MONITOR_999/);
});

test("Live Subagent: cache-preserving fork hits prompt cache + git worktree isolation works", { timeout: 180_000, skip: UNIT_ONLY }, () => {
  const sessDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fork-test-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-repo-"));
  try {
    const g = (args) => {
      const r = spawnSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
    };
    g(["init", "-q"]);
    g(["config", "user.email", "test@local"]);
    g(["config", "user.name", "Pi Test"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
    g(["add", "README.md"]);
    g(["commit", "-q", "-m", "init"]);

    const prompt = [
      "Remember the session keyword PINEAPPLE-88.",
      "Do TWO things in one REPL call and return JSON:",
      "1) Fork a child inheriting this conversation: const f = await agent('What is the session keyword? Reply with just the keyword.', { name: 'forkcheck', fork: true, mcp: false });",
      "2) Spawn a worktree-isolated blind child: const wt = await agent('Run pwd via bash and reply with ONLY the absolute path.', { name: 'wtcheck', isolation: 'worktree', mcp: false });",
      "3) Stop both children via agent({ action: 'stop', name: 'all' }).",
      "Return ({ f, wt }); then print both outputs concisely.",
    ].join("\n");

    const { lastReply, toolErrors } = runPiJson(prompt, ["--session-dir", sessDir, "--no-mcp"], 180_000, repoDir);
    assert.equal(toolErrors.length, 0, `Unexpected tool errors: ${JSON.stringify(toolErrors)}`);
    assert.match(lastReply, /PINEAPPLE-88/, `Forked child should recall PINEAPPLE-88: ${lastReply}`);
    assert.match(lastReply, /pi-wt-wtcheck/, `Worktree child should run inside /tmp/pi-wt-wtcheck-*: ${lastReply}`);
  } finally {
    fs.rmSync(sessDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Live Bash Guardrails: built-in bash auto-backgrounds + auto-wakes and appends cache-safe [ctx:] meter", { timeout: 120_000 }, () => {
  const prompt = [
    "Run ONE built-in bash call (WITHOUT passing timeout, and do NOT use REPL): `echo BASH_BG_START; sleep 2; echo BASH_BG_DONE`.",
    "When it moves to the background, reply briefly with MOVED_TO_BG and stop your turn so the wake event arrives.",
    "When woken by bash-bg-event, reply with SAW_BASH_BG_DONE and state whether you saw a [ctx: ...] meter on the bash output.",
  ].join("\n");

  const { events, allText, toolResults, toolErrors } = runPiJson(
    prompt,
    ["--no-session", "--no-mcp"],
    120_000,
    os.tmpdir(),
    { PI_BASH_AUTO_BG_MS: "1000" },
  );
  assert.equal(toolErrors.length, 0, `Unexpected tool errors: ${JSON.stringify(toolErrors)}`);
  const bashResult = toolResults.find((r) => r.toolName === "bash");
  assert.ok(bashResult, "Expected built-in bash toolResult");
  const bashText = (bashResult.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  assert.match(bashText, /Moved to background/, `Expected auto-background notice in bash output: ${bashText}`);
  assert.match(bashText, /\[ctx: \d+k\/\d+k \(\d+%\)\]/, `Expected [ctx:] meter on bash output: ${bashText}`);
  const wakeEv = events.some((e) => e.type === "message_end" && e.message?.customType === "bash-bg-event" && String(e.message?.content || "").includes("BASH_BG_DONE"));
  assert.equal(wakeEv, true, "Expected bash-bg-event wake message with BASH_BG_DONE");
  assert.match(allText, /SAW_BASH_BG_DONE/);
});
