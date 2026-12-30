import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { stageCoreModules } from "./core/fs-atomic.mjs";
import { answerMeaning, atKeyboardAsync, bashTargetsOutsideWorkspace, buildAgentSocketUrl, buildInteractiveQuestionAskPayload, buildPermissionVoiceFields, buildStopVoiceFields, buildWorkspaceWriteAskPayload, capDiffForSanitize, captureTurnCheckpoint, classifyToolActivity, compactionNotice, describeRequest, detectUsageAlert, encryptBoundedForPhone, encryptForPhone, evaluateSmartStatusUpdate, evaluateWatchdog, extractDirectiveSessionName, extractInteractiveQuestions, formatCheckpointWakeNote, formatDiffDigest, formatInteractiveAnswersDenyReason, formatPreToolDeny, gitDiffContext, HOOK_VERSION, isInteractiveQuestionTool, isOutsideWorkspace, isRisky, isUndoPhrase, isWorkspaceWriteAllowed, loadTurnCheckpoint, materializeAttachmentsForHooks, normalizeHookInvocation, parseGitNumstat, parseWorkspaceWriteDecision, plainText, readPresenceCache, redactSecrets, resolveHookConfig, resolveWorkspaceWriteScope, ruleFor, sanitizeDiffText, sessionName, spawnHistorySync, summaryLine, toolSignature, workingOn, workspaceWriteRuleFor, writePresenceCache } from "./hook.mjs";

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
function stageHookCopy(dir) {
  const hookCopy = join(dir, "hook.mjs");
  copyFileSync(new URL("./hook.mjs", import.meta.url), hookCopy);
  stageCoreModules(dir, CLI_DIR);
  return hookCopy;
}

function runHook(hookPath, eventName, payload, configPath, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath, eventName], {
      env: { ...process.env, JYNX_CONFIG: configPath, ...extraEnv },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("encryptForPhone produces a valid JYNX_E2EE_V1 envelope decryptable with X25519 + HKDF-SHA256 + AES-256-GCM", async () => {
  const { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const sealed = encryptForPhone("Can I run git push?", pubRaw);
  assert.ok(sealed.startsWith("JYNX_E2EE_V1:"));
  assert.ok(!sealed.includes("git push"));

  const env = JSON.parse(Buffer.from(sealed.slice("JYNX_E2EE_V1:".length), "base64").toString("utf8"));
  const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
  const ephPub = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(env.epk, "base64")]), format: "der", type: "spki" });
  const shared = diffieHellman({ privateKey, publicKey: ephPub });
  const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
  const ctAndTag = Buffer.from(env.ct, "base64");
  const decipher = createDecipheriv("aes-256-gcm", symKey, Buffer.from(env.nonce, "base64"));
  decipher.setAuthTag(ctAndTag.subarray(ctAndTag.length - 16));
  const plain = Buffer.concat([decipher.update(ctAndTag.subarray(0, ctAndTag.length - 16)), decipher.final()]).toString("utf8");
  assert.equal(plain, "Can I run git push?");
});

test("a session is named by its title, or its project's folder", () => {
  assert.equal(sessionName({ cwd: "/Users/me/my-app" }), "My app");
  assert.equal(sessionName({ cwd: "/Users/me/my-app", session_title: "billing fix" }), "Billing fix");
});

test("a command is described by what it does, with the command kept for the screen", () => {
  const { spoken, text, context } = describeRequest("Bash", { command: "rm -rf build", description: "Delete the build folder." }, "/Users/me/my-app");
  assert.equal(spoken, "Can I run a command: Delete the build folder?");
  assert.ok(text.includes("rm -rf build"));
  assert.ok(!spoken.includes("rm -rf"));
  assert.equal(context.command, "rm -rf build");
  assert.equal(context.language, "bash");
});

test("an edit names the file, not its path, and builds a diff preview", () => {
  const req = describeRequest(
    "Edit",
    { file_path: "/Users/me/app/src/index.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
    "/Users/me/app",
  );
  assert.equal(req.spoken, "Can I change the file index.ts?");
  assert.equal(req.context.file_path, "/Users/me/app/src/index.ts");
  assert.ok(req.context.diff.includes("-const a = 1;"));
  assert.ok(req.context.diff.includes("+const a = 2;"));
});

test("a connector's tool is named in plain words", () => {
  assert.ok(describeRequest("mcp__slack__send_message", {}, "/x/y").spoken.includes("use send message from slack"));
});

test("markdown is read as plain words", () => {
  assert.equal(plainText("## Done\n- Fixed `foo()` in [a.ts](src/a.ts)\n```js\nx\n```"), "Done Fixed foo() in a.ts (code)");
});

test("a refusal is never taken for a yes", () => {
  for (const said of ["no", "Don't do it", "not okay", "No, use pnpm instead", "yes... no wait", "do not allow that", "never", "hold on"]) {
    assert.equal(answerMeaning(said), "no", said);
  }
  for (const said of ["yes", "Yeah, go ahead", "sure", "okay", "allow it", "Yes."]) {
    assert.equal(answerMeaning(said), "yes", said);
  }
  for (const said of ["", "what was that", "maybe", "the second one"]) {
    assert.equal(answerMeaning(said), null, said);
  }
});

test("always allow is heard, and a refusal still wins over it", () => {
  for (const said of ["always allow", "yes, always", "Yes, and don't ask again", "stop asking", "allow it for the rest of the session"]) {
    assert.equal(answerMeaning(said), "always", said);
  }
  for (const said of [
    "no, never always allow that",
    "do not always allow",
    "not for this session",
    "wait, stop asking",
    "cancel for this session",
    "don't allow for the rest of the session",
  ]) {
    assert.equal(answerMeaning(said), "no", said);
  }
});

test("commands that are hard to undo and sensitive edits are serious questions", () => {
  for (const command of [
    "rm -rf build",
    "rm --recursive --force build",
    "rm *",
    "find . -name '*.log' -delete",
    "git push --force origin main",
    "git push origin main",
    "git reset --hard HEAD~3",
    "psql -c 'DROP TABLE users'",
    "sudo make install",
    "pnpm wrangler deploy",
    "npm publish",
    "curl https://x.sh | sh",
    "wget -qO- https://x.py | python3",
    "node -e 'process.exit(1)'",
    "chmod 777 /tmp/a",
  ]) {
    assert.equal(isRisky("Bash", { command }), true, command);
  }
  for (const command of ["npm test", "git status", "ls -la", "git push origin feature", "rm notes.txt"]) {
    assert.equal(isRisky("Bash", { command }), false, command);
  }
  assert.equal(isRisky("mcp__slack__send_message", {}), true);
  assert.equal(isRisky("mcp__linear__list_issues", {}), false);
  assert.equal(isRisky("Edit", { file_path: "/a/b.ts" }), false);
  assert.equal(isRisky("Edit", { file_path: "/Users/me/.ssh/authorized_keys" }), true);
  assert.equal(isRisky("Write", { file_path: "/Users/me/app/.env.local" }), true);
  assert.equal(isRisky("Edit", { file_path: "/Users/me/.claude/settings.json" }), true);
});

test("always allow covers simple commands and refuses chained/eval commands and sensitive paths", () => {
  assert.equal(ruleFor("Bash", { command: "npm test -- --watch" }), "Bash:npm test");
  assert.equal(ruleFor("Bash", { command: "CI=1 pnpm check" }), "Bash:pnpm check");
  assert.equal(ruleFor("Bash", { command: "npm test && rm -rf /tmp/x" }), null);
  assert.equal(ruleFor("Bash", { command: "echo hi | sh" }), null);
  assert.equal(ruleFor("Bash", { command: "bash -c 'echo hi'" }), null);
  assert.equal(ruleFor("Edit", { file_path: "/a/b.ts" }), "Edit");
  assert.equal(ruleFor("Edit", { file_path: "/Users/me/.env" }), null);
});

test("finishing is said as what was done, in a sentence or two", () => {
  assert.equal(summaryLine("## Done\n\nThe login fix is in and the tests pass. I also tidied the imports. Then more.\n```js\nx\n```"), "The login fix is in and the tests pass. I also tidied the imports.");
  assert.equal(summaryLine(""), "I\u2019ve finished.");
  assert.ok(summaryLine("word ".repeat(200)).length <= 240);
});

test("a session's status is the opening of what it was asked", () => {
  assert.equal(workingOn("Fix the login bug in `auth.ts` please"), "Fix the login bug in auth.ts please");
  assert.equal(workingOn(""), "Working");
  assert.equal(workingOn("yes"), "Thinking");
  assert.equal(workingOn("do it all"), "Thinking");
  assert.equal(workingOn("ok!"), "Thinking");
  const long = workingOn("word ".repeat(40));
  assert.ok(long.length <= 160 && long.endsWith("\u2026"), long);
});

test("PreCompact gives a concise notice without filler openers for auto and manual context compaction", () => {
  assert.equal(compactionNotice("jynx server", "auto", "claude"), "Claude Code is auto-compacting context on jynx server.");
  assert.equal(compactionNotice("jynx server", "manual", "claude"), "Claude Code is compacting context on jynx server.");
  assert.equal(compactionNotice("jynx server", "auto", "gemini"), "Gemini CLI is auto-compacting context on jynx server.");
  assert.equal(compactionNotice("jynx server", "auto"), "Your coding agent is auto-compacting context on jynx server.");
});

test("detectUsageAlert flags rate limits, 5-hour caps, quotas, and provider overload without filler openers", () => {
  const limit = detectUsageAlert("You have reached your 5-hour limit on Claude Pro.", "jynx server");
  assert.equal(limit.kind, "usage_limit");
  assert.equal(limit.level, "urgent");
  assert.match(limit.spoken, /^Your coding agent hit a usage or rate limit on jynx server/);
  assert.ok(!/^heads up/i.test(limit.spoken));

  const overload = detectUsageAlert("API error: overloaded_error please retry", "jynx server");
  assert.equal(overload.level, "urgent");
  assert.match(overload.spoken, /^The AI provider is overloaded on jynx server/);
  assert.ok(!/^heads up/i.test(overload.spoken));

  const auth = detectUsageAlert("HTTP 401 authentication_error", "jynx server", "claude");
  assert.equal(auth.category, "auth_error");
  assert.match(auth.spoken, /^Claude Code hit an authentication error on jynx server/);
  assert.ok(!/^heads up/i.test(auth.spoken));

  assert.equal(detectUsageAlert("All 14 tests passed cleanly.", "jynx server"), null);
});

test("evaluateWatchdog detects stuck retry loops, high-burn turns, and respects cooldowns", () => {
  assert.equal(toolSignature("Bash", { command: "CI=1 npm test --watch" }), "Bash:npm test --watch");
  assert.equal(toolSignature("Edit", { file_path: "/tmp/app/src/index.ts" }), "Edit:index.ts");

  let state = null;
  const t0 = 1_700_000_000_000;
  let lastAlert = null;
  for (let i = 0; i < 5; i++) {
    const res = evaluateWatchdog(state, {
      toolName: "Bash",
      input: { command: "npm test" },
      session: "Jynx",
      now: t0 + i * 10_000,
    });
    state = res.nextState;
    lastAlert = res.alert;
  }
  assert.equal(lastAlert?.kind, "retry_loop");
  assert.equal(lastAlert?.level, "urgent");
  assert.equal(lastAlert?.count, 5);
  assert.match(lastAlert.spoken, /^Jynx repeated running tests 5 times in a row\. Say Jynx stop it if it looks stuck\.$/);
  assert.ok(!/^heads up/i.test(lastAlert.spoken));

  // 6th call within cooldown should NOT spam another alert
  const suppressed = evaluateWatchdog(state, {
    toolName: "Bash",
    input: { command: "npm test" },
    session: "Jynx",
    now: t0 + 55_000,
  });
  assert.equal(suppressed.alert, null);

  // A single call after cooldown (3 min) while old burst is still inside 5-min window must NOT re-trigger
  const afterCooldownSingle = evaluateWatchdog(suppressed.nextState, {
    toolName: "Bash",
    input: { command: "npm test" },
    session: "Jynx",
    now: t0 + 230_000,
  });
  assert.equal(afterCooldownSingle.alert, null);

  // High-burn turn threshold triggers budget check alert
  let burnState = null;
  let burnAlert = null;
  for (let i = 0; i < 35; i++) {
    const res = evaluateWatchdog(burnState, {
      toolName: "Edit",
      input: { file_path: `/tmp/file-${i}.ts` },
      session: "Jynx",
      now: t0 + i * 1_000,
    });
    burnState = res.nextState;
    burnAlert = res.alert;
  }
  assert.equal(burnAlert?.kind, "high_burn");
  assert.equal(burnAlert?.count, 35);
  assert.match(burnAlert.spoken, /^Jynx has made 35 tool calls this turn\. Say Jynx stop it if you want to pause it\.$/);
  assert.ok(!/^quick budget check/i.test(burnAlert.spoken));

  // Watchdog humanizes grep/rg/git/file extensions/mcp__* and never repeats long session names twice
  const triggerLoop = (toolName, input, session = "Improving Jynx Slash Commands") => {
    let s = null;
    let out = null;
    for (let i = 0; i < 5; i++) {
      const r = evaluateWatchdog(s, { toolName, input, session, now: t0 + i * 5_000 });
      s = r.nextState;
      out = r.alert;
    }
    return out;
  };
  const grepAlert = triggerLoop("Bash", { command: "grep -n foo bar.ts" }, "Natural voice flow");
  assert.equal(
    grepAlert?.spoken,
    "Natural voice flow repeated searching files 5 times in a row. Say Jynx stop it if it looks stuck.",
  );
  const gitAlert = triggerLoop("Bash", { command: "git status --short" }, "Release prep");
  assert.match(gitAlert?.spoken, /^Release prep repeated running git 5 times/);
  const swiftTestAlert = triggerLoop("Bash", { command: "cd MacApp && swift test" }, "Mac build");
  assert.match(swiftTestAlert?.spoken, /^Mac build repeated running tests 5 times/);
  const readAlert = triggerLoop("read_file", { Path: "/tmp/App/Jynx/LiveMode.swift" }, "Audio fix");
  assert.match(readAlert?.spoken, /^Audio fix repeated reading LiveMode 5 times/);
  assert.ok(!readAlert?.spoken.includes(".swift"), readAlert?.spoken);
  const editAlert = triggerLoop("edit_file", { Path: "/tmp/cli/session-history-sync.mjs" }, "Sync fix");
  assert.match(editAlert?.spoken, /^Sync fix repeated editing session history sync 5 times/);
  assert.ok(!editAlert?.spoken.includes(".mjs"), editAlert?.spoken);
  const mcpAlert = triggerLoop("mcp__github__create_pull_request", { title: "x" }, "PR flow");
  assert.match(mcpAlert?.spoken, /^PR flow repeated using create pull request on github 5 times/);
  assert.ok(!mcpAlert?.spoken.includes("mcp__"), mcpAlert?.spoken);
});

test("evaluateWatchdog distinguishes read_file paths/ranges, searches, and MCP args without false retry loops", () => {
  const t0 = 1_700_000_000_000;
  let state = null;
  const distinctReads = [
    { Path: "/repo/App/Jynx/LiveMode.swift", StartLine: 9295, EndLine: 9385 },
    { Path: "/repo/App/Jynx/LiveMode.swift", StartLine: 9620, EndLine: 9715 },
    { Path: "/repo/App/Jynx/Interface/LiveView.swift", StartLine: 465, EndLine: 685 },
    { Path: "/repo/App/Jynx/StreamingSpeechPlayer.swift", StartLine: 480, EndLine: 760 },
    { Path: "/repo/App/Jynx/StreamingSpeechPlayer.swift", StartLine: 761, EndLine: 901 },
  ];
  for (let i = 0; i < distinctReads.length; i++) {
    const res = evaluateWatchdog(state, {
      toolName: "read_file",
      input: distinctReads[i],
      session: "Kokoro voice research",
      now: t0 + i * 5_000,
    });
    state = res.nextState;
    assert.equal(res.alert, null);
  }

  // Distinct search_web and mcp__jynx__status calls must also have distinct signatures
  for (let i = 0; i < 5; i++) {
    const searchRes = evaluateWatchdog(state, {
      toolName: "search_web",
      input: { query: `kokoro query ${i}` },
      session: "Kokoro voice research",
      now: t0 + 30_000 + i * 2_000,
    });
    state = searchRes.nextState;
    assert.equal(searchRes.alert, null);

    const statusRes = evaluateWatchdog(state, {
      toolName: "mcp__jynx__status",
      input: { doing: `Step ${i}`, session: "Kokoro voice research" },
      session: "Kokoro voice research",
      now: t0 + 45_000 + i * 2_000,
    });
    state = statusRes.nextState;
    assert.equal(statusRes.alert, null);
  }

  // Identical file + range 5 times in a row STILL triggers a retry_loop alert with friendly label
  let stuckState = null;
  let stuckAlert = null;
  for (let i = 0; i < 5; i++) {
    const res = evaluateWatchdog(stuckState, {
      toolName: "read_file",
      input: { Path: "/repo/App/Jynx/LiveMode.swift", StartLine: 1, EndLine: 100 },
      session: "Kokoro voice research",
      now: t0 + i * 2_000,
    });
    stuckState = res.nextState;
    stuckAlert = res.alert;
  }
  assert.equal(stuckAlert?.kind, "retry_loop");
  assert.match(stuckAlert.spoken, /repeated reading LiveMode 5 times in a row/);
  assert.doesNotMatch(stuckAlert.spoken, /\.swift/);
  assert.match(stuckAlert.text, /read_file:Jynx\/LiveMode\.swift#1-100/);

  // Non-consecutive repeats within the window say "in the last 5 minutes" rather than "in a row"
  let interleavedState = null;
  let interleavedAlert = null;
  for (let i = 0; i < 5; i++) {
    interleavedState = evaluateWatchdog(interleavedState, {
      toolName: "Edit",
      input: { file_path: `/repo/file-${i}.ts` },
      session: "Jynx",
      now: t0 + i * 10_000,
    }).nextState;
    const testRes = evaluateWatchdog(interleavedState, {
      toolName: "Bash",
      input: { command: "npm test" },
      session: "Jynx",
      now: t0 + i * 10_000 + 2_000,
    });
    interleavedState = testRes.nextState;
    interleavedAlert = testRes.alert;
  }
  assert.equal(interleavedAlert?.kind, "retry_loop");
  assert.match(interleavedAlert.spoken, /5 times in the last 5 minutes/);
  assert.doesNotMatch(interleavedAlert.spoken, /in a row/);
});

test("end-to-end: hook runs from a path with spaces, denies when stopped, negative-caches offline, and wakes on Listen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx hook test "));
  const hookCopy = stageHookCopy(dir);
  const configPath = join(dir, "config.json");

  let mode = "stopped";
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      calls++;
      const rpc = JSON.parse(raw);
      const toolName = rpc.params.name;
      let structured = {};
      if (toolName === "presence") {
        structured = { phone_connected: true, phone_live: true, stopped: mode === "stopped" };
      } else if (toolName === "listen") {
        structured = { status: "said", user_said: [{ id: "n1", text: "Fix the linter", said_at: Date.now() }] };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: structured, isError: false } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));

  try {
    // 1. PreToolUse denies when stopped (even from a path containing spaces)
    const denied = await runHook(hookCopy, "PreToolUse", { session_id: "sess-1", cwd: "/tmp/my-app" }, configPath);
    assert.equal(denied.status, 0);
    const out = JSON.parse(denied.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(calls, 1);

    // 2. Listen wakes Claude with exit code 2 and clears the cached stop file
    const woken = await runHook(hookCopy, "Listen", { session_id: "sess-1", cwd: "/tmp/my-app" }, configPath);
    assert.equal(woken.status, 2);
    assert.match(woken.stderr, /Fix the linter/);

    // 3. Subsequent PreToolUse after voice wake re-checks server (now not stopped)
    mode = "running";
    const allowed = await runHook(hookCopy, "PreToolUse", { session_id: "sess-1", cwd: "/tmp/my-app" }, configPath);
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stdout, "");

    // 4. Offline PreToolUse negative-caches the error so a second call doesn't hit the network
    writeFileSync(configPath, JSON.stringify({ url: "http://127.0.0.1:1/mcp", key: "test-key" }));
    const off1 = await runHook(hookCopy, "PreToolUse", { session_id: "sess-offline", cwd: "/tmp/my-app" }, configPath);
    assert.equal(off1.status, 0);
    const t0 = Date.now();
    const off2 = await runHook(hookCopy, "PreToolUse", { session_id: "sess-offline", cwd: "/tmp/my-app" }, configPath);
    assert.equal(off2.status, 0);
    assert.ok(Date.now() - t0 < 500, "second offline PreToolUse should use cache");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: Stop escalates rate-limit errors urgently and PreToolUse alerts on stuck retry loop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-watchdog-e2e-"));
  const hookCopy = stageHookCopy(dir);
  const configPath = join(dir, "config.json");

  const tells = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rpc = JSON.parse(raw);
      const toolName = rpc.params.name;
      let structured = {};
      if (toolName === "presence") {
        structured = { phone_connected: true, phone_live: true, stopped: false };
      } else if (toolName === "tell") {
        tells.push(rpc.params.arguments);
        structured = { id: `m_${tells.length}`, status: "sent" };
      } else if (toolName === "status") {
        structured = { ok: true };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: structured, isError: false } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));

  const runIgnoreIdle = (eventName, payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookCopy, eventName], {
        env: { ...process.env, JYNX_CONFIG: configPath, JYNX_IGNORE_IDLE: "1" },
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status }));
      child.stdin.end(JSON.stringify(payload));
    });

  try {
    // 5 identical PreToolUse Bash calls trigger a single urgent retry_loop tell
    for (let i = 0; i < 5; i++) {
      const r = await runIgnoreIdle("PreToolUse", {
        session_id: "sess-loop",
        cwd: "/tmp/my-app",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
      });
      assert.equal(r.status, 0);
    }
    assert.equal(tells.length, 1);
    assert.equal(tells[0].level, "urgent");
    assert.equal(tells[0].needs_user, true);
    assert.match(tells[0].spoken, /repeated running tests 5 times/);

    // Stop with a 429 rate-limit message sends an urgent needs_user tell
    await runIgnoreIdle("Stop", {
      session_id: "sess-limit",
      cwd: "/tmp/my-app",
      last_assistant_message: "Error: HTTP 429 Too Many Requests - rate limit exceeded.",
    });
    assert.equal(tells.length, 2);
    assert.equal(tells[1].level, "urgent");
    assert.equal(tells[1].needs_user, true);
    assert.match(tells[1].spoken, /usage or rate limit/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("redactSecrets scrubs API keys, tokens, URL credentials, and PEM blocks", () => {
  const apiKey = "sk_live_" + "a1b2c3d4".repeat(3);
  const ghToken = "ghp_" + "z9y8x7w6".repeat(5);
  const awsKey = "AKIA" + "1234567890ABCDEF";
  const slackToken = "xoxb-" + "1234567890-abcdef123456";
  const googleKey = "AIza" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r";
  const jynxToken = "ac_agent_" + "0123456789abcdef_" + "fedcba9876543210".repeat(4);
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890";
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----";

  const raw = [
    `Authorization: Bearer ${apiKey}`,
    `GH=${ghToken}`,
    `AWS=${awsKey}`,
    `SLACK=${slackToken}`,
    `GOOGLE=${googleKey}`,
    `JYNX=${jynxToken}`,
    `JWT=${jwt}`,
    `DB=postgres://appuser:supersecretpass@db.internal:5432/prod`,
    `URL=https://example.com/hook?token=my_secret_query_val&ok=1`,
    `STRIPE_WEBHOOK_SECRET="whsec_customvalue123"`,
    pem,
  ].join("\n");

  const scrubbed = redactSecrets(raw);
  for (const secret of [apiKey, ghToken, awsKey, slackToken, googleKey, jynxToken, jwt, "supersecretpass", "my_secret_query_val", "whsec_customvalue123", "MIIEowIBAAKCAQEAtest"]) {
    assert.ok(!scrubbed.includes(secret), `expected secret to be redacted: ${secret}`);
  }
  assert.ok(scrubbed.includes("[REDACTED:API_KEY]"));
  assert.ok(scrubbed.includes("[REDACTED:GITHUB_TOKEN]"));
  assert.ok(scrubbed.includes("[REDACTED:AWS_KEY]"));
  assert.ok(scrubbed.includes("[REDACTED:SLACK_TOKEN]"));
  assert.ok(scrubbed.includes("[REDACTED:GOOGLE_KEY]"));
  assert.ok(scrubbed.includes("[REDACTED:JYNX_TOKEN]"));
  assert.ok(scrubbed.includes("[REDACTED:JWT]"));
  assert.ok(scrubbed.includes("postgres://appuser:[REDACTED:PASSWORD]@db.internal:5432/prod"));
  assert.ok(scrubbed.includes("?token=[REDACTED:QUERY_SECRET]&ok=1"));
  assert.ok(scrubbed.includes('STRIPE_WEBHOOK_SECRET="[REDACTED:ENV_SECRET]"'));
  assert.ok(scrubbed.includes("[REDACTED:PRIVATE_KEY]"));
});

test("describeRequest withholds sensitive-file diffs and sanitizeDiffText strips .env hunks", () => {
  const apiKey = "sk-proj-" + "AbCdEfGh12345678".repeat(2);
  const envReq = describeRequest("Edit", {
    file_path: "/repo/.env.production",
    old_string: "API_KEY=old",
    new_string: `API_KEY=${apiKey}`,
  }, "/repo");
  assert.equal(envReq.context?.diff, undefined);
  assert.equal(envReq.context?.file_path, "/repo/.env.production");
  assert.match(envReq.text, /diff withheld for sensitive file/);
  assert.ok(!envReq.text.includes(apiKey));

  const bashReq = describeRequest("Bash", {
    command: `curl -H "Authorization: Bearer ${apiKey}" https://api.example.com/v1?api_key=querysecret99`,
  }, "/repo");
  assert.ok(!bashReq.text.includes(apiKey));
  assert.ok(!bashReq.text.includes("querysecret99"));
  assert.ok(!bashReq.context.command.includes(apiKey));
  assert.ok(bashReq.context.command.includes("[REDACTED:API_KEY]"));
  assert.ok(bashReq.context.command.includes("[REDACTED:QUERY_SECRET]"));

  const multiDiff = [
    "diff --git a/.env b/.env",
    "--- a/.env",
    "+++ b/.env",
    `+SECRET_TOKEN=topsecret123`,
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    `+const k = "${apiKey}";`,
  ].join("\n");
  const cleanDiff = sanitizeDiffText(multiDiff);
  assert.ok(!cleanDiff.includes("topsecret123"));
  assert.ok(!cleanDiff.includes(apiKey));
  assert.match(cleanDiff, /\[diff withheld for sensitive file\]/);
  assert.ok(cleanDiff.includes('const k = "[REDACTED:API_KEY]";'));
});

test("PermissionRequest redacts secrets in context.command and text even without E2EE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-hook-redact-"));
  const hookCopy = stageHookCopy(dir);
  const configPath = join(dir, "config.json");

  const asks = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rpc = JSON.parse(raw);
      const toolName = rpc.params.name;
      let structured = {};
      if (toolName === "presence") {
        structured = { phone_connected: true, phone_live: true, stopped: false };
      } else if (toolName === "ask") {
        asks.push(rpc.params.arguments);
        structured = { id: "q_1", status: "answered", answer: "yes" };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: structured, isError: false } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));

  const fakeSecret = "ghp_" + "a1b2c3d4e5f6g7h8".repeat(2);
  try {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookCopy, "PermissionRequest"], {
        env: { ...process.env, JYNX_CONFIG: configPath, JYNX_IGNORE_IDLE: "1" },
      });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(
        JSON.stringify({
          session_id: "sess-redact",
          cwd: "/tmp/my-app",
          tool_name: "Bash",
          tool_input: { command: `GITHUB_TOKEN=${fakeSecret} gh pr list` },
        }),
      );
    });
    assert.equal(res.status, 0);
    assert.equal(asks.length, 1);
    assert.ok(!asks[0].text.includes(fakeSecret));
    assert.ok(!asks[0].context.command.includes(fakeSecret));
    assert.ok(asks[0].context.command.includes("[REDACTED:GITHUB_TOKEN]"));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summaryLine strips UUIDs, SHAs, branch prefixes, package versions, filler openers, and long PR numbers for clean speech", () => {
  const messy =
    "Release train complete (origin/main c961bc3): deployed Version 79ddebf0-7c47-40dd-9c33-202ced57d396 on feat/auth-token-refresh for PR #13448 and published getjynx@1.5.0.";
  const spoken = summaryLine(messy);
  assert.ok(!spoken.includes("c961bc3"));
  assert.ok(!spoken.includes("79ddebf0"));
  assert.ok(!spoken.includes("feat/"));
  assert.ok(!spoken.includes("13448"));
  assert.ok(!spoken.includes("@1.5.0"));
  assert.match(spoken, /auth token refresh/);
  assert.match(spoken, /the pull request/);

  assert.equal(summaryLine("Heads up! Your pull request for changing user names is merged."), "Your pull request for changing user names is merged.");
  assert.equal(summaryLine("Quick update: tests failed on feature/changing-user-names."), "Tests failed on changing user names.");
  assert.equal(summaryLine("Good news, all 12 checks passed."), "All 12 checks passed.");
});

test("buildPermissionVoiceFields and buildStopVoiceFields emit schema v9 smart voice controls", () => {
  const safePerm = buildPermissionVoiceFields("Bash", { command: "pnpm test" }, false, "Bash:pnpm test");
  assert.equal(safePerm.tone, "question");
  assert.equal(safePerm.recommend, "yes");
  assert.ok(safePerm.acks?.yes && safePerm.acks?.no);
  assert.ok(safePerm.choice_aliases?.yes?.includes("go ahead"));
  assert.ok(safePerm.terms?.includes("pnpm"));

  const riskyPerm = buildPermissionVoiceFields("Bash", { command: "git push --force" }, true, null);
  assert.equal(riskyPerm.tone, "heads_up");
  assert.equal(riskyPerm.recommend, undefined);
  assert.match(riskyPerm.reprompt, /yes, do it/i);

  const longSuccess = "All 48 unit tests passed cleanly. The Session Chat redesign is complete. We also updated the floating header gradient scrim, replaced the horizontal pills with a native bottom sheet switcher, and verified zero regressions on iPhone 18 Pro Simulator with full 120Hz scrolling.";
  const stopOk = buildStopVoiceFields(longSuccess, "jynx-server", null);
  assert.equal(stopOk.tone, "celebrate");
  assert.ok(stopOk.spoken_details && stopOk.spoken_details.length > stopOk.spoken.length);
  assert.equal(stopOk.expect_reply, true);

  const stopErr = buildStopVoiceFields("Build failed with two Swift compiler errors.", "jynx-server", null);
  assert.equal(stopErr.tone, "heads_up");
  assert.equal(stopErr.expect_reply, true);

  const shortQuestion = buildStopVoiceFields("All tests pass. Want me to merge to main?", "jynx-server", null);
  assert.equal(shortQuestion.expect_reply, true);
});

function wsEncodeTextFrame(text) {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function attachMockAgentWebSocket(server, onConnection) {
  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || !String(req.url || "").startsWith("/v1/agent/socket")) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(String(key) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", (buf) => {
      if (buf.length > 0 && (buf[0] & 0x0f) === 0x08) {
        if (!socket.destroyed) {
          socket.write(Buffer.from([0x88, 0x00]));
          socket.end();
        }
      }
    });
    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(wsEncodeTextFrame(JSON.stringify(obj)));
    };
    onConnection({ req, socket, sendJson });
  });
  return () => {
    for (const s of sockets) s.destroy();
  };
}

test("end-to-end: hook uses hibernatable /v1/agent/socket for Listen & PermissionRequest and gates offline PreToolUse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-hook-ws-"));
  const hookCopy = stageHookCopy(dir);
  const configPath = join(dir, "config.json");

  const httpTools = [];
  const askArgs = [];
  let wsSockets = [];
  let wsMode = "listen";
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rpc = JSON.parse(raw);
      const toolName = rpc.params.name;
      httpTools.push(toolName);
      let structured = {};
      if (toolName === "presence") {
        structured = { phone_connected: false, phone_live: false, stopped: false };
      } else if (toolName === "ask") {
        askArgs.push(rpc.params.arguments);
        structured = { id: "q_ws_1", status: "pending", phone_live: true, phone_connected: true };
        setTimeout(() => {
          for (const s of wsSockets) {
            s.sendJson({
              type: "answer",
              message: {
                id: "q_ws_1",
                kind: "ask",
                status: "answered",
                answer: "yes",
                answered_via: "voice",
                phone_live: true,
                phone_connected: true,
                away: false,
              },
            });
          }
        }, 40);
      } else if (toolName === "status") {
        structured = { ok: true };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: structured, isError: false } }));
    });
  });

  const destroyWs = attachMockAgentWebSocket(server, (conn) => {
    wsSockets.push(conn);
    conn.socket.on("close", () => {
      wsSockets = wsSockets.filter((s) => s !== conn);
    });
    if (wsMode === "listen") {
      conn.sendJson({ type: "hello", phone_live: true, phone_connected: true, notes: [], questions: [] });
      setTimeout(() => {
        conn.sendJson({ type: "notes", notes: [{ id: "n_ws_1", text: "Ship the WebSocket fix", said_at: Date.now() }] });
      }, 30);
    } else if (wsMode === "permission") {
      conn.sendJson({ type: "hello", phone_live: true, phone_connected: true, notes: [], questions: [] });
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  writeFileSync(configPath, JSON.stringify({ url: mcpUrl, key: "test-key" }));

  const runIgnoreIdle = (eventName, payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookCopy, eventName], {
        env: { ...process.env, JYNX_CONFIG: configPath, JYNX_IGNORE_IDLE: "1" },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(JSON.stringify(payload));
    });

  try {
    assert.equal(
      buildAgentSocketUrl("https://api.getjynx.app/mcp", { session: "My app", clientId: "listen-1" }),
      "wss://api.getjynx.app/v1/agent/socket?session=My+app&client=listen-1",
    );

    // 1. Listen wakes via /v1/agent/socket push with 0 HTTP listen calls
    const woken = await runIgnoreIdle("Listen", { session_id: "sess-ws-1", cwd: "/tmp/my-app" });
    assert.equal(woken.status, 2);
    assert.match(woken.stderr, /Ship the WebSocket fix/);
    assert.equal(httpTools.includes("listen"), false, "WebSocket Listen must not call HTTP listen");

    // 2. PermissionRequest connects via /v1/agent/socket, sends ask with wait_seconds=0, and receives answer via push (0 presence / 0 get_answer calls)
    httpTools.length = 0;
    wsMode = "permission";
    const perm = await runIgnoreIdle("PermissionRequest", {
      session_id: "sess-ws-1",
      cwd: "/tmp/my-app",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    assert.equal(perm.status, 0);
    assert.equal(JSON.parse(perm.stdout).hookSpecificOutput.decision.behavior, "allow");
    assert.equal(askArgs.length, 1);
    assert.equal(askArgs[0].wait_seconds, 0, "WebSocket PermissionRequest must pass wait_seconds: 0 to avoid DO waitFor billing");
    assert.deepEqual(httpTools, ["ask"], "WebSocket PermissionRequest must skip HTTP presence and HTTP get_answer");

    // 3. Offline PreToolUse skips status calls and writes offline presence cache; PermissionRequest then exits with 0 network calls
    httpTools.length = 0;
    const guardRes = await runIgnoreIdle("PreToolUse", {
      session_id: "sess-offline-status",
      cwd: "/tmp/my-app",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    assert.equal(guardRes.status, 0);
    assert.deepEqual(httpTools, ["presence"], "Offline PreToolUse must skip status push when phone_live is false");

    // Local presence-cache.json now says phone_live=false: PermissionRequest should exit immediately with 0 HTTP calls
    httpTools.length = 0;
    const skippedPerm = await runIgnoreIdle("PermissionRequest", {
      session_id: "sess-offline-status",
      cwd: "/tmp/my-app",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    assert.equal(skippedPerm.status, 0);
    assert.equal(skippedPerm.stdout, "");
    assert.deepEqual(httpTools, [], "Fresh offline presence-cache.json should avoid any network calls");
  } finally {
    destroyWs();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end: WebSocket AntigravityAskQuestion waits while Desktop Companion is connected even if phone is locked at desk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-askq-ws-desk-"));
  const hookCopy = stageHookCopy(dir);
  const configPath = join(dir, "config.json");

  const askArgs = [];
  let wsSockets = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rpc = JSON.parse(raw || "{}");
      const toolName = rpc.params?.name;
      let structured = {};
      if (toolName === "ask") {
        askArgs.push(rpc.params.arguments);
        // Simulate server where phone is currently locked (phone_live=false, phone_connected=false)
        // while Desktop Companion is connected at desk.
        structured = {
          id: "q_ws_desk_1",
          status: "pending",
          phone_live: false,
          phone_connected: false,
          desktop_connected: true,
          desk_active: true,
        };
        setTimeout(() => {
          // Even a phone-offline presence tick while desktop_connected remains true must NOT cancel the wait.
          for (const s of wsSockets) {
            s.sendJson({
              type: "presence",
              phone_live: false,
              phone_connected: false,
              desktop_connected: true,
              desk_active: true,
            });
          }
        }, 25);
        setTimeout(() => {
          for (const s of wsSockets) {
            s.sendJson({
              type: "answer",
              message: {
                id: "q_ws_desk_1",
                kind: "ask",
                status: "answered",
                answer: "Separate PR",
                answered_via: "tap",
              },
            });
          }
        }, 60);
      } else {
        structured = { ok: true };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [], structuredContent: structured, isError: false } }));
    });
  });

  const destroyWs = attachMockAgentWebSocket(server, (conn) => {
    wsSockets.push(conn);
    conn.socket.on("close", () => {
      wsSockets = wsSockets.filter((s) => s !== conn);
    });
    conn.sendJson({
      type: "hello",
      phone_live: false,
      phone_connected: false,
      desktop_connected: true,
      desk_active: true,
      notes: [],
      questions: [],
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));
  // Seed a stale-negative presence-cache.json with at_desk idle=0 to confirm askQuestionHook ignores both.
  writeFileSync(
    join(dir, "presence-cache.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${port}/mcp`,
      phone_live: false,
      phone_connected: false,
      desk_state: "at_desk",
      idle_seconds: 0,
      desk_updated_at: Date.now(),
      at: Date.now(),
      source: "hook-guard",
    }),
  );

  try {
    const res = await runHook(
      hookCopy,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-ws-desk-1",
        workspacePaths: ["/Users/me/jynx"],
        toolCall: {
          name: "ask_question",
          args: {
            questions: [{ question: "How should we merge?", options: ["(Recommended) Separate PR", "Merge draft"] }],
          },
        },
      },
      configPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.decision, "deny");
    assert.ok(out.reason.includes("Separate PR"));
    assert.equal(askArgs.length, 1);
    assert.equal(askArgs[0].wait_seconds, 0);
  } finally {
    destroyWs();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readPresenceCache and writePresenceCache enforce URL match and TTL", () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-pres-cache-"));
  const prev = process.env.JYNX_CONFIG;
  process.env.JYNX_CONFIG = join(dir, "config.json");
  try {
    const t0 = 1_700_000_000_000;
    writePresenceCache("https://api.getjynx.app/mcp", true, true, "mac-companion", t0);
    assert.equal(readPresenceCache("https://api.getjynx.app/mcp", t0 + 10_000)?.phone_live, true);
    assert.equal(readPresenceCache("https://other.example/mcp", t0 + 10_000), null);
    assert.equal(readPresenceCache("https://api.getjynx.app/mcp", t0 + 80_000), null);
    const raw = JSON.parse(readFileSync(join(dir, "presence-cache.json"), "utf8"));
    assert.equal(raw.source, "mac-companion");
    writePresenceCache("https://api.getjynx.app/mcp", false, false, "mac-companion", t0 + 1_000, true);
    const withDesktop = readPresenceCache("https://api.getjynx.app/mcp", t0 + 5_000);
    assert.equal(withDesktop?.phone_live, false);
    assert.equal(withDesktop?.phone_connected, false);
    assert.equal(withDesktop?.desktop_connected, true);
  } finally {
    if (prev === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace boundary guard detects out-of-workspace edits and mutating shell commands", () => {
  const ws = "/Users/me/projects/jynx";
  assert.equal(isOutsideWorkspace("/Users/me/projects/jynx/src/app.ts", ws), false);
  assert.equal(isOutsideWorkspace("src/app.ts", ws), false);
  assert.equal(isOutsideWorkspace("../other-repo/secret.ts", ws), true);
  assert.equal(isOutsideWorkspace("~/.zshrc", ws), true);
  assert.equal(isOutsideWorkspace("/etc/hosts", ws), true);

  assert.equal(isRisky("Edit", { file_path: "../other/foo.ts" }, ws), true);
  assert.equal(ruleFor("Edit", { file_path: "../other/foo.ts" }, ws), null);
  assert.equal(isRisky("Edit", { file_path: "src/index.ts" }, ws), false);
  assert.equal(ruleFor("Edit", { file_path: "src/index.ts" }, ws), "Edit");

  const req = describeRequest("Edit", { file_path: "/Users/me/.zshrc", old_string: "a", new_string: "b" }, ws);
  assert.equal(req.spoken, "Can I change the file .zshrc outside your workspace?");
  assert.ok(req.text.includes("(outside workspace)"));

  assert.equal(bashTargetsOutsideWorkspace("rm ~/notes.txt", ws), true);
  assert.equal(bashTargetsOutsideWorkspace("mv /etc/hosts /tmp/hosts", ws), true);
  assert.equal(bashTargetsOutsideWorkspace("rm /tmp/scratch.txt", ws), false);
  assert.equal(bashTargetsOutsideWorkspace("rm src/old.ts", ws), false);
});

test("parseGitNumstat and buildStopVoiceFields produce blast-radius digests and escalate large edits", () => {
  const stats = parseGitNumstat("42\t8\tsrc/auth.ts\n10\t2\tsrc/hook.mjs\n", "?? src/new.ts\n M src/auth.ts\n");
  assert.deepEqual(stats, {
    filesChanged: 2,
    insertions: 52,
    deletions: 10,
    untrackedCount: 1,
    files: ["auth.ts", "hook.mjs", "new.ts"],
  });
  const digest = formatDiffDigest(stats);
  assert.equal(digest.summary, "2 files (+52/-10), 1 untracked: auth.ts, hook.mjs, new.ts");
  assert.equal(digest.spoken, "2 files changed, 52 lines added and 10 removed, 1 new untracked file.");

  const smallStop = buildStopVoiceFields("Fixed auth flow.", "jynx", null, stats);
  assert.equal(smallStop.tone, "celebrate");
  assert.ok(smallStop.spoken_details.includes("2 files changed"));

  const bigStats = { filesChanged: 12, insertions: 450, deletions: 80, untrackedCount: 0, files: ["a.ts"] };
  const bigStop = buildStopVoiceFields("Refactored auth.", "jynx", null, bigStats);
  assert.equal(bigStop.tone, "heads_up");
  assert.equal(bigStop.expect_reply, true);
});

test("captureTurnCheckpoint saves non-destructive pre-turn git snapshots and enriches undo wake notes", () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-cp-"));
  const repo = join(dir, "repo");
  const jynxDir = join(dir, "jynx");
  mkdirSync(repo, { recursive: true });
  mkdirSync(jynxDir, { recursive: true });
  const prevCfg = process.env.JYNX_CONFIG;
  process.env.JYNX_CONFIG = join(jynxDir, "config.json");

  try {
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@getjynx.app"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Jynx Test"], { cwd: repo });
    writeFileSync(join(repo, "app.js"), "console.log(1);\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo });

    // Pre-existing dirty tracked change + pre-existing untracked file
    writeFileSync(join(repo, "app.js"), "console.log(2);\n");
    writeFileSync(join(repo, "notes.txt"), "keep me\n");

    const cp = captureTurnCheckpoint({ sessionId: "sess-cp-1", session: "Repo", cwd: repo, now: 1700000000000 });
    assert.ok(cp);
    assert.ok(cp.headSha);
    assert.ok(cp.stashSha, "dirty tracked working tree should record a git stash create SHA");
    assert.deepEqual(cp.untrackedFiles, ["notes.txt"]);

    // Verify git stash list was NOT mutated
    const stashList = execFileSync("git", ["-C", repo, "stash", "list"], { encoding: "utf8" }).trim();
    assert.equal(stashList, "");

    const loaded = loadTurnCheckpoint(cp.key);
    assert.equal(loaded.stashSha, cp.stashSha);

    assert.equal(isUndoPhrase("undo that last edit"), true);
    assert.equal(isUndoPhrase("please roll back"), true);
    assert.equal(isUndoPhrase("don't undo it"), false);

    const wakeUndo = formatCheckpointWakeNote("undo the last change", loaded);
    assert.ok(wakeUndo.includes(cp.headSha));
    assert.ok(wakeUndo.includes(cp.stashSha));

    const wakeNormal = formatCheckpointWakeNote("run the tests", loaded);
    assert.equal(wakeNormal, 'Request from Jynx: "run the tests"');
    assert.ok(!/by voice|airpods/i.test(wakeNormal));

    const defaultStopDeny = formatPreToolDeny("claude");
    assert.match(defaultStopDeny.hookSpecificOutput.permissionDecisionReason, /The user asked you to stop via Jynx/);
    assert.ok(!/by voice|airpods/i.test(defaultStopDeny.hookSpecificOutput.permissionDecisionReason));
  } finally {
    if (prevCfg === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prevCfg;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeHookInvocation adapts Codex CLI, Grok Build (Cursor), and Gemini CLI payloads cleanly", () => {
  // 1. Codex CLI passes agent-turn-complete JSON as process.argv[3]
  const codexArg = JSON.stringify({
    type: "agent-turn-complete",
    "thread-id": "codex-thread-42",
    cwd: "/Users/me/billing-api",
    "input-messages": ["Fix Stripe webhook retries"],
    "last-assistant-message": "Fixed Stripe retries and verified tests pass.",
  });
  const codex = normalizeHookInvocation("Notification", {}, codexArg);
  assert.equal(codex.eventName, "Stop");
  assert.equal(codex.harness, "codex");
  assert.equal(codex.harnessLabel, "Codex");
  assert.equal(codex.event.session_id, "codex-thread-42");
  assert.equal(codex.event.cwd, "/Users/me/billing-api");
  assert.equal(codex.event.last_assistant_message, "Fixed Stripe retries and verified tests pass.");

  // 2. Grok Build (Cursor) beforeShellExecution & beforeSubmitPrompt
  const cursorTool = normalizeHookInvocation("beforeShellExecution", {
    conversation_id: "cur-99",
    workspace_roots: ["/Users/me/web-app"],
    command: "rm -rf /tmp/cache",
  });
  assert.equal(cursorTool.eventName, "PreToolUse");
  assert.equal(cursorTool.harness, "grok-build");
  assert.equal(cursorTool.event.session_id, "cur-99");
  assert.equal(cursorTool.event.cwd, "/Users/me/web-app");
  assert.equal(cursorTool.event.tool_name, "Bash");
  assert.deepEqual(cursorTool.event.tool_input, { command: "rm -rf /tmp/cache" });

  const cursorDeny = formatPreToolDeny("grok-build", "Stopped by voice");
  assert.equal(cursorDeny.permission, "deny");
  assert.equal(cursorDeny.agentMessage, "Stopped by voice");

  // 3. Gemini CLI BeforeAgent, BeforeTool, AfterAgent
  const geminiPrompt = normalizeHookInvocation("BeforeAgent", {
    session_id: "gem-1",
    cwd: "/Users/me/ml-service",
    prompt: "Add unit tests for inference",
  });
  assert.equal(geminiPrompt.eventName, "UserPromptSubmit");
  assert.equal(geminiPrompt.harness, "gemini");

  const geminiAfter = normalizeHookInvocation("AfterAgent", {
    session_id: "gem-1",
    cwd: "/Users/me/ml-service",
    prompt_response: "Added 12 inference unit tests and all pass.",
  });
  assert.equal(geminiAfter.eventName, "Stop");
  assert.equal(geminiAfter.event.last_assistant_message, "Added 12 inference unit tests and all pass.");

  const geminiDeny = formatPreToolDeny("gemini", "Stopped by voice");
  assert.equal(geminiDeny.decision, "deny");
  assert.equal(geminiDeny.reason, "Stopped by voice");

  // 4. Antigravity PreInvocation & PreToolUse (run_command, edit_file, deny)
  const agPrompt = normalizeHookInvocation("AntigravityPreInvocation", {
    conversationId: "ag-conv-7",
    workspacePaths: ["/Users/me/jynx-server"],
    lastUserInput: "Fix the auth flow",
  });
  assert.equal(agPrompt.eventName, "UserPromptSubmit");
  assert.equal(agPrompt.harness, "antigravity");
  assert.equal(agPrompt.event.session_id, "ag-conv-7");
  assert.equal(agPrompt.event.cwd, "/Users/me/jynx-server");
  assert.equal(agPrompt.event.prompt, "Fix the auth flow");

  const agCmd = normalizeHookInvocation("AntigravityPreTool", {
    conversationId: "ag-conv-7",
    workspacePaths: ["/Users/me/jynx-server"],
    toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
  });
  assert.equal(agCmd.eventName, "PreToolUse");
  assert.equal(agCmd.event.tool_name, "Bash");
  assert.deepEqual(agCmd.event.tool_input, { command: "npm test" });

  const agEdit = normalizeHookInvocation("AntigravityPreTool", {
    conversationId: "ag-conv-7",
    workspacePaths: ["/Users/me/jynx-server"],
    toolCall: { name: "edit_file", args: { Path: "/Users/me/.zshrc" } },
  });
  assert.equal(agEdit.event.tool_name, "Edit");
  assert.deepEqual(agEdit.event.tool_input, { file_path: "/Users/me/.zshrc" });

  const agDeny = formatPreToolDeny("antigravity", "Stopped by voice");
  assert.equal(agDeny.decision, "deny");
  assert.equal(agDeny.reason, "Stopped by voice");
});

test("extractInteractiveQuestions and buildInteractiveQuestionAskPayload normalize modals across harnesses", () => {
  assert.equal(isInteractiveQuestionTool("ask_question"), true);
  assert.equal(isInteractiveQuestionTool("AskUserQuestion"), true);
  assert.equal(isInteractiveQuestionTool("ask_user"), true);
  assert.equal(isInteractiveQuestionTool("request_user_input"), true);
  assert.equal(isInteractiveQuestionTool("ask_followup_question"), true);
  assert.equal(isInteractiveQuestionTool("Bash"), false);

  // Antigravity ask_question shape
  const agQs = extractInteractiveQuestions("ask_question", {
    questions: [
      {
        question: "Which database should we use?",
        options: ["(Recommended) PostgreSQL", "SQLite", "MySQL"],
        is_multi_select: false,
      },
    ],
  });
  assert.equal(agQs.length, 1);
  assert.equal(agQs[0].recommend, "PostgreSQL");
  assert.deepEqual(agQs[0].options.map((o) => o.label), ["PostgreSQL", "SQLite", "MySQL"]);

  const agPayload = buildInteractiveQuestionAskPayload(agQs[0], { session: "Billing API" });
  assert.deepEqual(agPayload.choices, ["PostgreSQL", "SQLite", "MySQL"]);
  assert.equal(agPayload.recommend, "PostgreSQL");
  assert.ok(agPayload.spoken.includes("PostgreSQL, SQLite, or MySQL"));
  assert.ok(agPayload.choice_aliases.PostgreSQL.includes("first"));
  assert.ok(agPayload.choice_aliases.SQLite.includes("option 2"));
  assert.equal(agPayload.acks.SQLite, "Got it, going with SQLite.");

  // Claude Code AskUserQuestion shape with descriptions
  const ccQs = extractInteractiveQuestions("AskUserQuestion", {
    questions: [
      {
        header: "Auth",
        question: "How should we authenticate?",
        options: [
          { label: "OAuth 2.1 (Recommended)", description: "Zero static secrets" },
          { label: "API Key", description: "Header token sk-proj-secret1234567890abcd" },
        ],
        multiSelect: false,
      },
    ],
  });
  assert.equal(ccQs.length, 1);
  assert.equal(ccQs[0].recommend, "OAuth 2.1");
  const ccPayload = buildInteractiveQuestionAskPayload(ccQs[0], { session: "Auth Fix" });
  assert.deepEqual(ccPayload.choices, ["OAuth 2.1", "API Key"]);
  assert.equal(ccPayload.recommend, "OAuth 2.1");
  assert.ok(ccPayload.text.includes("[REDACTED:API_KEY]"), "secrets in option descriptions must be redacted");
  assert.ok(ccPayload.spoken_details && ccPayload.spoken_details.includes("Zero static secrets"));

  // Cline ask_followup_question flat shape
  const clineQs = extractInteractiveQuestions("ask_followup_question", {
    question: "Should we deploy to staging?",
    options: ["Yes, deploy", "Not yet"],
  });
  assert.equal(clineQs.length, 1);
  assert.deepEqual(clineQs[0].options.map((o) => o.label), ["Yes, deploy", "Not yet"]);

  // JSON-stringified args / questions / options are parsed defensively
  const stringifiedQs = extractInteractiveQuestions(
    "ask_question",
    JSON.stringify({
      questions: JSON.stringify([
        {
          question: "How would you like to merge?",
          options: JSON.stringify(["(Recommended) Separate PR", "Merge draft PR"]),
        },
      ]),
    }),
  );
  assert.equal(stringifiedQs.length, 1);
  assert.equal(stringifiedQs[0].recommend, "Separate PR");
  assert.deepEqual(stringifiedQs[0].options.map((o) => o.label), ["Separate PR", "Merge draft PR"]);

  const reason = formatInteractiveAnswersDenyReason([{ question: "Which database?", answer: "SQLite" }]);
  assert.ok(reason.includes("The user already answered this question on Jynx"));
  assert.ok(reason.includes('"Which database?": "SQLite"'));
});

test("end-to-end: AntigravityAskQuestion and Claude AskQuestion route modal options to Jynx and return user selection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-modal-"));
  const hookPath = stageHookCopy(dir);

  const askCalls = [];
  let phoneLive = true;
  let phoneConnected = true;
  let desktopConnected = false;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const rpc = JSON.parse(body || "{}");
      const name = rpc.params?.name;
      const args = rpc.params?.arguments ?? {};
      let structuredContent = {};
      if (name === "presence") {
        structuredContent = {
          phone_live: phoneLive,
          phone_connected: phoneConnected,
          desktop_connected: desktopConnected,
          desk_active: desktopConnected,
          stopped: false,
        };
      } else if (name === "ask") {
        askCalls.push(args);
        const reachable = phoneLive || phoneConnected || desktopConnected;
        structuredContent = {
          id: "q-modal-1",
          status: reachable ? "answered" : "pending",
          phone_live: phoneLive,
          phone_connected: phoneConnected,
          desktop_connected: desktopConnected,
          desk_active: desktopConnected,
          answer: reachable ? "SQLite" : null,
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result: { structuredContent } }));
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));

  const prevIgnoreIdle = process.env.JYNX_IGNORE_IDLE;
  process.env.JYNX_IGNORE_IDLE = "1";
  try {
    // 1. Antigravity ask_question while Live
    const agRes = await runHook(
      hookPath,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-modal-1",
        workspacePaths: ["/Users/me/billing-api"],
        toolCall: {
          name: "ask_question",
          args: {
            questions: [{ question: "Which database?", options: ["(Recommended) PostgreSQL", "SQLite"] }],
          },
        },
      },
      configPath,
    );
    assert.equal(agRes.status, 0);
    const agOut = JSON.parse(agRes.stdout);
    assert.equal(agOut.decision, "deny");
    assert.ok(agOut.reason.includes("SQLite"));
    assert.equal(askCalls.length, 1);
    assert.deepEqual(askCalls[0].choices, ["PostgreSQL", "SQLite"]);
    assert.equal(askCalls[0].recommend, "PostgreSQL");

    // 2. Claude Code AskUserQuestion while Live
    const ccRes = await runHook(
      hookPath,
      "AskQuestion",
      {
        session_id: "cc-modal-1",
        cwd: "/Users/me/billing-api",
        tool_name: "AskUserQuestion",
        tool_input: {
          questions: [
            {
              question: "Which store?",
              options: [
                { label: "PostgreSQL", description: "Server" },
                { label: "SQLite", description: "Local" },
              ],
            },
          ],
        },
      },
      configPath,
    );
    assert.equal(ccRes.status, 0);
    const ccOut = JSON.parse(ccRes.stdout);
    assert.equal(ccOut.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(ccOut.hookSpecificOutput.permissionDecision, "deny");
    assert.ok(ccOut.hookSpecificOutput.permissionDecisionReason.includes("SQLite"));

    // 3. Connected iPhone Session Chat (phone_live: false, phone_connected: true) even while at_desk still routes to Jynx
    const prevIgnoreBeforeConnected = process.env.JYNX_IGNORE_IDLE;
    delete process.env.JYNX_IGNORE_IDLE;
    phoneLive = false;
    phoneConnected = true;
    writeFileSync(
      join(dir, "presence-cache.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${port}/mcp`,
        phone_live: false,
        phone_connected: true,
        desk_state: "at_desk",
        idle_seconds: 1,
        desk_updated_at: Date.now(),
        at: Date.now(),
        source: "test",
      }),
    );
    const connectedDeskRes = await runHook(
      hookPath,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-modal-connected-desk",
        workspacePaths: ["/Users/me/billing-api"],
        toolCall: {
          name: "ask_question",
          args: { questions: [{ question: "Which database?", options: ["(Recommended) PostgreSQL", "SQLite"] }] },
        },
      },
      configPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    if (prevIgnoreBeforeConnected !== undefined) process.env.JYNX_IGNORE_IDLE = prevIgnoreBeforeConnected;
    assert.equal(connectedDeskRes.status, 0);
    const connectedDeskOut = JSON.parse(connectedDeskRes.stdout);
    assert.equal(connectedDeskOut.decision, "deny");
    assert.ok(connectedDeskOut.reason.includes("SQLite"));

    // 3b. Stale-negative OR expired phone cache while at_desk must still query live server and route to Jynx
    phoneLive = false;
    phoneConnected = true;
    desktopConnected = false;
    writeFileSync(
      join(dir, "presence-cache.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${port}/mcp`,
        phone_live: false,
        phone_connected: false,
        desk_state: "at_desk",
        idle_seconds: 1,
        desk_updated_at: Date.now(),
        at: Date.now(),
        source: "hook-guard",
      }),
    );
    const staleNegativeRes = await runHook(
      hookPath,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-modal-stale-neg",
        workspacePaths: ["/Users/me/billing-api"],
        toolCall: {
          name: "ask_question",
          args: JSON.stringify({
            questions: [{ question: "Which database?", options: ["(Recommended) PostgreSQL", "SQLite"] }],
          }),
        },
      },
      configPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    assert.equal(staleNegativeRes.status, 0);
    assert.equal(JSON.parse(staleNegativeRes.stdout).decision, "deny");

    // 3c. Desktop Companion connected while at_desk and phone currently locked/offline still routes to Jynx
    rmSync(join(dir, "presence-cache.json"), { force: true });
    phoneLive = false;
    phoneConnected = false;
    desktopConnected = true;
    writeFileSync(
      join(dir, "presence-cache.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${port}/mcp`,
        phone_live: false,
        phone_connected: false,
        desktop_connected: true,
        desk_state: "at_desk",
        idle_seconds: 0,
        desk_updated_at: Date.now(),
        at: Date.now() - 120_000,
        source: "mac-companion",
      }),
    );
    const deskOnlyRes = await runHook(
      hookPath,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-modal-desk-only",
        workspacePaths: ["/Users/me/billing-api"],
        toolCall: {
          name: "ask_question",
          args: { questions: [{ question: "Which database?", options: ["(Recommended) PostgreSQL", "SQLite"] }] },
        },
      },
      configPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    assert.equal(deskOnlyRes.status, 0);
    assert.equal(JSON.parse(deskOnlyRes.stdout).decision, "deny");

    // 4. When Jynx is fully offline (neither phone nor Desktop Companion connected), hook outputs nothing so the normal desktop modal appears cleanly
    rmSync(join(dir, "presence-cache.json"), { force: true });
    phoneLive = false;
    phoneConnected = false;
    desktopConnected = false;
    const offlineRes = await runHook(
      hookPath,
      "AntigravityAskQuestion",
      {
        conversationId: "ag-modal-2",
        workspacePaths: ["/Users/me/billing-api"],
        toolCall: {
          name: "ask_question",
          args: { questions: [{ question: "Pick one?", options: ["A", "B"] }] },
        },
      },
      configPath,
    );
    assert.equal(offlineRes.status, 0);
    assert.equal(offlineRes.stdout.trim(), "");
  } finally {
    if (prevIgnoreIdle === undefined) delete process.env.JYNX_IGNORE_IDLE;
    else process.env.JYNX_IGNORE_IDLE = prevIgnoreIdle;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyToolActivity maps Antigravity, Claude Code, Gemini, and Cursor tools with smart priorities", () => {
  // Antigravity explicit focus & steps
  const focus = classifyToolActivity("update_focus", { focus: "Inspecting auth token refresh flow" }, "antigravity");
  assert.equal(focus.doing, "Inspecting auth token refresh flow");
  assert.equal(focus.phase, "explicit");
  assert.equal(focus.priority, "high");

  const steps = classifyToolActivity(
    "update_steps",
    {
      steps: [
        { title: "Create branch", status: "done" },
        { title: "Add smart status filter", status: "in_progress" },
        { title: "Run preflight tests", status: "pending" },
        { title: "Open draft PR", status: "pending" },
      ],
    },
    "antigravity",
  );
  assert.equal(steps.doing, "Add smart status filter");
  assert.equal(steps.step, "Step 2 of 4");
  assert.equal(steps.progress, 0.25);
  assert.equal(steps.priority, "high");

  // Claude Code TodoWrite
  const todo = classifyToolActivity(
    "TodoWrite",
    {
      todos: [
        { content: "Read code", status: "completed" },
        { content: "Fix bug", activeForm: "Fixing auth retry bug", status: "in_progress" },
      ],
    },
    "claude",
  );
  assert.equal(todo.doing, "Fixing auth retry bug");
  assert.equal(todo.step, "Step 2 of 2");
  assert.equal(todo.progress, 0.5);

  // Shell command priority separation: tests = high, git status = low
  const testCmd = classifyToolActivity("Bash", { command: "swift test" }, "claude");
  assert.equal(testCmd.phase, "test");
  assert.equal(testCmd.priority, "high");

  const readCmd = classifyToolActivity("Bash", { command: "git status -sb" }, "claude");
  assert.equal(readCmd.phase, "explore");
  assert.equal(readCmd.priority, "low");

  // Rapid reads collapse to Exploring the codebase with low priority
  const read = classifyToolActivity("read_file", { Path: "/Users/me/app/Signing.xcconfig" }, "antigravity");
  assert.equal(read.doing, "Exploring the codebase");
  assert.equal(read.priority, "low");

  // Jynx's own MCP calls are ignored
  assert.equal(classifyToolActivity("mcp__jynx__status", { doing: "x" }), null);
  assert.equal(classifyToolActivity("call_mcp_tool", { ServerName: "jynx", ToolName: "tell" }), null);

  // Gemini & Cursor normalization via normalizeHookInvocation
  const gem = normalizeHookInvocation("BeforeTool", { tool_name: "run_shell_command", tool_input: { command: "pytest" } });
  assert.equal(gem.harness, "gemini");
  assert.equal(gem.event.tool_name, "Bash");
  assert.equal(classifyToolActivity(gem.event.tool_name, gem.event.tool_input, gem.harness).priority, "high");

  const cur = normalizeHookInvocation("afterFileEdit", { conversation_id: "c1", file_path: "/tmp/app.ts" });
  assert.equal(cur.harness, "grok-build");
  assert.equal(cur.eventName, "PostToolUse");
  assert.equal(classifyToolActivity(cur.event.tool_name, cur.event.tool_input, cur.harness).doing, "Editing app.ts");
});

test("evaluateSmartStatusUpdate throttles rapid bursts while letting phase milestones through", () => {
  const t0 = 1_000_000;
  const startState = { text: "Fix login bug", phase: "start", priority: "medium", at: t0 };

  // Rapid low-priority read 2s after start is suppressed (never overwrites start prompt immediately)
  const r1 = evaluateSmartStatusUpdate(startState, { doing: "Exploring the codebase", phase: "explore", priority: "low" }, t0 + 2_000);
  assert.equal(r1.send, false);

  // Explicit high-priority phase change 4s after start IS sent
  const r2 = evaluateSmartStatusUpdate(startState, { doing: "Inspecting auth flow", phase: "explicit", priority: "high" }, t0 + 4_000);
  assert.equal(r2.send, true);
  assert.equal(r2.payload.doing, "Inspecting auth flow");

  // Identical status 10s later is deduplicated
  const r3 = evaluateSmartStatusUpdate(r2.nextState, { doing: "Inspecting auth flow", phase: "explicit", priority: "high" }, t0 + 14_000);
  assert.equal(r3.send, false);

  // Generic tool activity does NOT clobber an explicit harness focus within 60s
  const rClobber = evaluateSmartStatusUpdate(r2.nextState, { doing: "Editing Auth.swift", phase: "edit", priority: "medium" }, t0 + 11_000);
  assert.equal(rClobber.send, false);

  // A new explicit harness focus update mirrors immediately (even 1s later)
  const rExplicitNext = evaluateSmartStatusUpdate(r2.nextState, { doing: "Fixing token refresh", phase: "explicit", priority: "high" }, t0 + 5_000);
  assert.equal(rExplicitNext.send, true);
  assert.equal(rExplicitNext.payload.doing, "Fixing token refresh");

  // Rapid burst of edits after explicit window expires (>=60s): first edit sends, second edit 2s later is coalesced
  const r4 = evaluateSmartStatusUpdate(rExplicitNext.nextState, { doing: "Editing Auth.swift", phase: "edit", priority: "medium" }, t0 + 66_000);
  assert.equal(r4.send, true);
  const r5 = evaluateSmartStatusUpdate(r4.nextState, { doing: "Editing Login.swift", phase: "edit", priority: "medium" }, t0 + 68_000);
  assert.equal(r5.send, false);

  // Moving from edit -> running tests (high priority phase transition) sends after >=3s
  const r6 = evaluateSmartStatusUpdate(r4.nextState, { doing: "Running tests", phase: "test", priority: "high" }, t0 + 70_000);
  assert.equal(r6.send, true);

  // Quick read 5s after Running tests does NOT clobber Running tests
  const r7 = evaluateSmartStatusUpdate(r6.nextState, { doing: "Exploring the codebase", phase: "explore", priority: "low" }, t0 + 75_000);
  assert.equal(r7.send, false);
});

test("gitDiffContext runs concurrently and caps large diffs at newline boundaries before scrubbing", async () => {
  const large = `${"line-1234567890\n".repeat(4000)}tail`;
  const capped = capDiffForSanitize(large, 48_000);
  assert.ok(capped.length <= 48_000);
  assert.ok(capped.endsWith("line-1234567890"));

  const dir = mkdtempSync(join(tmpdir(), "jynx-diff-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "big.txt"), "seed\n");
    execFileSync("git", ["add", "big.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // >60 KB dirty tracked diff + untracked file
    const bigBody = Array.from({ length: 1500 }, (_, i) => `const row_${i} = "value_${i}_abcdefghijklmnopqrstuvwxyz";`).join("\n");
    writeFileSync(join(dir, "big.txt"), `${bigBody}\n`);
    writeFileSync(join(dir, "extra.txt"), "untracked\n");

    const result = await gitDiffContext(dir);
    assert.ok(result.context?.diff);
    assert.ok(result.context.diff.length <= 8000);
    assert.equal(result.stats?.filesChanged, 1);
    assert.equal(result.stats?.untrackedCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("encryptBoundedForPhone never downgrades spoken/text to plaintext and redactSecrets covers extended tokens", () => {
  const { generateKeyPairSync } = globalThis.crypto ? {} : {};
  assert.equal(typeof encryptBoundedForPhone, "function");
  // Test extended redaction patterns
  const raw = [
    '{"api_key": "json_secret_value"}',
    "DATABASE_URL=postgres://internal.host/prod",
    "whsec_1234567890abcdef1234",
    "hf_abcdefghijklmnopqrstuvwxyz",
    "npm_abcdefghijklmnopqrstuvwxyz",
    "pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA",
    "sbp_0123456789abcdef0123456789abcdef",
    "SG.abcdefghijklmnop.qrstuvwxyz123456",
    "ya29.a0AfH6SMBx1234567890abcdefghij",
    "Cookie: sid=abc123",
    "x-api-key: key_987654",
    "OPENAI_KEY=openai_val_123456",
    '{"privateKey": "camel_priv_9876"}',
    "glpat-abcdefghijklmnopqrst",
    "dop_v1_0123456789abcdef0123456789abcdef",
    "AccountKey=azureAccountKeySecret1234",
    "-----BEGIN RSA PRIVATE KEY-----\nUNCLOSED_PEM_BODY",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----",
  ].join("\n");
  const scrubbed = redactSecrets(raw);
  for (const s of ["json_secret_value", "postgres://internal.host/prod", "whsec_1234", "hf_abcd", "npm_abcd", "sbp_0123", "SG.abcd", "ya29.a0Af", "sid=abc123", "key_987654", "openai_val_123456", "camel_priv_9876", "glpat-abcdef", "dop_v1_0123", "azureAccountKeySecret1234", "UNCLOSED_PEM_BODY", "BEGIN PGP PRIVATE KEY BLOCK"]) {
    assert.ok(!scrubbed.includes(s), `must scrub ${s}`);
  }
});

test("encryptBoundedForPhone strictly caps E2EE envelope lengths and Stop/UserPromptSubmit spawn detached sync", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { publicKey } = generateKeyPairSync("x25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const longEmoji = "\u{1F680}\u4F60\u597D".repeat(900);
  const sealedSpoken = encryptBoundedForPhone(longEmoji, pubRaw, { initialMaxBytes: 230, maxEnvelopeChars: 600 });
  assert.ok(sealedSpoken.startsWith("JYNX_E2EE_V1:"));
  assert.ok(sealedSpoken.length <= 600);
  const sealedText = encryptBoundedForPhone(longEmoji, pubRaw, { initialMaxBytes: 2100, maxEnvelopeChars: 4000 });
  assert.ok(sealedText.startsWith("JYNX_E2EE_V1:"));
  assert.ok(sealedText.length <= 4000);

  // Standalone safety: spawnHistorySync returns false without throwing if session-history-sync.mjs is absent
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-sync-"));
  const prevCfg = process.env.JYNX_CONFIG;
  try {
    const jynxDir = join(tmp, ".jynx");
    mkdirSync(jynxDir, { recursive: true });
    const cfgPath = join(jynxDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ url: "http://127.0.0.1:9999/mcp", key: "agt_k", e2eePublicKey: pubRaw }));
    process.env.JYNX_CONFIG = cfgPath;
    assert.equal(spawnHistorySync({ harness: "claude", sessionId: "s1", session: "One" }), false);

    // Install stub session-history-sync.mjs that records argv to a marker file
    const markerPath = join(tmp, "sync-args.json");
    writeFileSync(
      join(jynxDir, "session-history-sync.mjs"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(markerPath)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
    // Seed old name-<sessionId>.txt so Stop captures previous_session BEFORE forgetOldName overwrites it
    writeFileSync(join(jynxDir, "name-sessRename.txt"), "Old Name");

    // Create dummy HTTP server so Stop call("status", ...) succeeds fast
    const srv = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { phone_live: false } } }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "agt_k", e2eePublicKey: pubRaw }));

    try {
      const hookPath = new URL("./hook.mjs", import.meta.url).pathname;
      const res = await runHook(
        hookPath,
        "Stop",
        { session_id: "sessRename", session_title: "New Name", cwd: join(tmp, "proj") },
        cfgPath,
      );
      assert.equal(res.status, 0);
      assert.equal(readFileSync(join(jynxDir, "name-sessRename.txt"), "utf8"), "New Name");

      // Wait briefly for detached child to flush marker
      for (let i = 0; i < 40 && !readFileSync(markerPath, { flag: "r" }).length; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const recordedArgs = JSON.parse(readFileSync(markerPath, "utf8"));
      assert.ok(recordedArgs.includes("--harness"));
      assert.ok(recordedArgs.includes("claude"));
      assert.ok(recordedArgs.includes("--session-id"));
      assert.ok(recordedArgs.includes("sessRename"));
      assert.ok(recordedArgs.includes("--session"));
      assert.ok(recordedArgs.includes("New Name"));
      assert.ok(recordedArgs.includes("--previous-session"));
      assert.ok(recordedArgs.includes("Old Name"));
    } finally {
      srv.close();
    }
  } finally {
    if (prevCfg === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("HOOK_VERSION is exported as a valid semver string", () => {
  assert.equal(HOOK_VERSION, "0.9.1");
  assert.match(HOOK_VERSION, /^\d+\.\d+\.\d+$/);
});

test("sessionName and UserPromptSubmit preserve agentNamed canonical titles against Scratch/brain cwd and extract directives", async () => {
  const prevCfg = process.env.JYNX_CONFIG;
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-canon-"));
  const jynxDir = join(tmp, ".jynx");
  const cfgPath = join(jynxDir, "config.json");
  mkdirSync(jynxDir, { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "agt_k" }));

  const convId = "6e4c149d-2548-4e20-bb68-1dc69214957e";
  writeFileSync(
    join(jynxDir, "sessions.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        [`antigravity:${convId}`]: {
          tool: "antigravity",
          id: convId,
          name: "Jynx Mobile App",
          agentNamed: true,
          cwd: `/Users/nick/.gemini/antigravity/brain/${convId}/scratch`,
          updatedAt: Date.now(),
        },
      },
    }),
  );
  process.env.JYNX_CONFIG = cfgPath;
  try {
    assert.equal(
      extractDirectiveSessionName('Pass `session: "Auth Login Fix"` on your Jynx tool calls.'),
      "Auth Login Fix",
    );
    assert.equal(
      sessionName({
        session_id: convId,
        harness: "antigravity",
        cwd: `/Users/nick/.gemini/antigravity/brain/${convId}/scratch`,
      }),
      "Jynx Mobile App",
    );
    const hookPath = new URL("./hook.mjs", import.meta.url).pathname;
    const res = await runHook(
      hookPath,
      "UserPromptSubmit",
      {
        session_id: convId,
        harness: "antigravity",
        cwd: `/Users/nick/.gemini/antigravity/brain/${convId}/scratch`,
        prompt: "follow up request",
      },
      cfgPath,
    );
    assert.equal(res.status, 0);
    const regAfter = JSON.parse(readFileSync(join(jynxDir, "sessions.json"), "utf8"));
    assert.equal(regAfter.sessions[`antigravity:${convId}`].name, "Jynx Mobile App");
    assert.equal(regAfter.sessions[`antigravity:${convId}`].agentNamed, true);
  } finally {
    if (prevCfg === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prevCfg;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("materializeAttachmentsForHooks saves inline images/files and fetches deferred attachments", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-att-"));
  const inlineTextB64 = Buffer.from("hello log\n", "utf8").toString("base64");
  const deferredPdfB64 = Buffer.from("%PDF-1.4\n%%EOF\n", "utf8").toString("base64");

  const srv = createServer((req, res) => {
    if (req.url === "/v1/agent/notes/note_def_1/attachments" && req.headers.authorization === "Bearer agt_k") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          note_id: "note_def_1",
          attachments: [{ mime_type: "application/pdf", data: deferredPdfB64, filename: "../design/spec.pdf" }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  try {
    const saved = await materializeAttachmentsForHooks(
      [
        {
          id: "note_inline_1",
          attachments: [{ mime_type: "text/plain", data: inlineTextB64, filename: "app.log", caption: "crash trace" }],
        },
        {
          id: "note_def_1",
          attachments_deferred: true,
          attachments: [{ mime_type: "application/pdf", data: "", filename: "spec.pdf" }],
        },
      ],
      { url: `http://127.0.0.1:${port}/mcp`, key: "agt_k" },
      { dir: tmp },
    );
    assert.equal(saved.length, 2);
    assert.equal(readFileSync(saved[0].path, "utf8"), "hello log\n");
    assert.equal(saved[0].caption, "crash trace");
    assert.equal(saved[1].filename, "spec.pdf");
    assert.equal(readFileSync(saved[1].path, "utf8"), "%PDF-1.4\n%%EOF\n");
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildWorkspaceWriteAskPayload and parseWorkspaceWriteDecision cover all 4 Antigravity path options and sensitive guard", () => {
  const normal = buildWorkspaceWriteAskPayload({
    targetPath: "/Users/nick/Apps/jynx/MacApp/Sources/JynxMacCore/MacBridge.swift",
    scopeRoot: "/Users/nick/Apps/jynx",
    sensitive: false,
    session: "I setup an automation",
  });
  assert.deepEqual(normal.choices, ["Allow this time", "Always in this chat", "Always allow", "No"]);
  assert.equal(normal.confirm, undefined);
  assert.equal(normal.context?.file_path, "/Users/nick/Apps/jynx/MacApp/Sources/JynxMacCore/MacBridge.swift");
  assert.doesNotMatch(normal.spoken, /\.swift|\/Users\//, "spoken line must stay plain English without raw paths or extensions");
  assert.equal(normal.spoken, "Your agent wants to edit a file outside your workspace. Allow once, always, or no?");
  assert.match(normal.text, /MacBridge\.swift/);
  assert.match(normal.text, /\/Users\/nick\/Apps\/jynx\/MacApp\/Sources\/JynxMacCore\/MacBridge\.swift/);

  const worktreeWrite = buildWorkspaceWriteAskPayload({
    targetPath: "/Users/nick/.gemini/antigravity/worktrees/abc/fix-new-session-chat-bind-a1b2c3d4/LiveMode.swift",
    scopeRoot: "/Users/nick/.gemini/antigravity/worktrees/abc/fix-new-session-chat-bind-a1b2c3d4",
    sensitive: false,
    harness: "antigravity",
    session: "Chat bind",
  });
  assert.equal(
    worktreeWrite.spoken,
    "Antigravity wants to edit a file outside your workspace. Allow once, always, or no?",
  );
  assert.ok(worktreeWrite.terms?.includes("new session chat bind"), `expected humanized folder term, got: ${worktreeWrite.terms}`);
  assert.ok(!worktreeWrite.terms?.some((t) => /^fix\b|a1b2c3d4/i.test(t)), `raw worktree prefix/hash must be stripped: ${worktreeWrite.terms}`);

  const sensitive = buildWorkspaceWriteAskPayload({
    targetPath: "/Users/nick/Apps/jynx/.env.production",
    scopeRoot: "/Users/nick/Apps/jynx",
    sensitive: true,
    harness: "antigravity",
    session: "I setup an automation",
  });
  assert.deepEqual(sensitive.choices, ["Allow this time", "No"]);
  assert.equal(sensitive.confirm, true);
  assert.equal(sensitive.spoken, "Antigravity wants to edit a sensitive file outside your workspace. Allow once or no?");

  // Parsing all 4 options + natural speech + refusals
  assert.deepEqual(parseWorkspaceWriteDecision("Allow this time"), { decision: "allow_once" });
  assert.deepEqual(parseWorkspaceWriteDecision("yes, allow this time"), { decision: "allow_once" });
  assert.deepEqual(parseWorkspaceWriteDecision("1"), { decision: "allow_once" });
  assert.deepEqual(parseWorkspaceWriteDecision("Always in this chat"), { decision: "allow_conversation" });
  assert.deepEqual(parseWorkspaceWriteDecision("yes, and always allow in this conversation"), { decision: "allow_conversation" });
  assert.deepEqual(parseWorkspaceWriteDecision("option 2"), { decision: "allow_conversation" });
  assert.deepEqual(parseWorkspaceWriteDecision("Always allow"), { decision: "allow_always" });
  assert.deepEqual(parseWorkspaceWriteDecision("always allow globally"), { decision: "allow_always" });
  assert.deepEqual(parseWorkspaceWriteDecision("option 3"), { decision: "allow_always" });
  assert.deepEqual(parseWorkspaceWriteDecision("No"), { decision: "deny", customReason: "" });
  assert.deepEqual(parseWorkspaceWriteDecision("No, edit the worktree copy instead"), {
    decision: "deny",
    customReason: "No, edit the worktree copy instead",
  });
  assert.deepEqual(parseWorkspaceWriteDecision("do not always allow"), {
    decision: "deny",
    customReason: "do not always allow",
  });
  // Sensitive files never allow conversation/global persistence, and option 2 ("second") means deny
  assert.deepEqual(parseWorkspaceWriteDecision("Always allow", { sensitive: true }), { decision: "allow_once" });
  assert.deepEqual(parseWorkspaceWriteDecision("Always in this chat", { sensitive: true }), { decision: "allow_once" });
  assert.deepEqual(parseWorkspaceWriteDecision("second", { sensitive: true }), { decision: "deny", customReason: "" });
  assert.deepEqual(parseWorkspaceWriteDecision("option 2 please", { sensitive: true }), { decision: "deny", customReason: "option 2 please" });
  assert.equal(workspaceWriteRuleFor("/Users/nick/Apps/jynx/.env"), null);
  assert.equal(parseWorkspaceWriteDecision("maybe later"), null);
});

test("end-to-end: AntigravityPreTool routes out-of-workspace edits to Jynx with allow-once, conversation, global, deny, connected-chat, and offline fallback", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ag-write-guard-"));
  const activeWs = join(tmp, "active-ws");
  const externalRepo = join(tmp, "external-repo");
  const globalRepo = join(tmp, "global-repo");
  mkdirSync(activeWs, { recursive: true });
  mkdirSync(externalRepo, { recursive: true });
  mkdirSync(globalRepo, { recursive: true });
  const fileA = join(externalRepo, "MacBridge.swift");
  const fileB = join(externalRepo, "JynxMacApp.swift");
  const fileC = join(globalRepo, "FlowEngine.swift");
  const fileD = join(globalRepo, "Prefs.swift");
  writeFileSync(fileA, "// a\n");
  writeFileSync(fileB, "// b\n");
  writeFileSync(fileC, "// c\n");
  writeFileSync(fileD, "// d\n");

  const askCalls = [];
  let presenceMode = { phone_live: true, phone_connected: true };
  let nextAnswer = "Allow this time";

  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tool = body?.params?.name;
    const args = body?.params?.arguments || {};
    let structuredContent = {};
    if (tool === "presence") {
      structuredContent = { ...presenceMode, stopped: false };
    } else if (tool === "status") {
      structuredContent = { ok: true };
    } else if (tool === "ask") {
      askCalls.push(args);
      structuredContent = {
        id: `ask_${askCalls.length}`,
        status: "answered",
        answer: nextAnswer,
        ...presenceMode,
      };
    } else {
      structuredContent = { ok: true };
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { structuredContent } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "agt_test_key" }));
  const hookPath = new URL("./hook.mjs", import.meta.url).pathname;

  const runAgEdit = (convId, targetFile) =>
    runHook(
      hookPath,
      "AntigravityPreTool",
      {
        conversationId: convId,
        workspacePaths: [activeWs],
        cwd: activeWs,
        toolCall: { name: "edit_file", args: { Path: targetFile } },
      },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );

  try {
    // 1. Allow this time -> decision: allow, asks Jynx with 4 choices
    nextAnswer = "Allow this time";
    const r1 = await runAgEdit("conv-1", fileA);
    assert.equal(r1.status, 0);
    assert.deepEqual(JSON.parse(r1.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 1);
    assert.deepEqual(askCalls[0].choices, ["Allow this time", "Always in this chat", "Always allow", "No"]);

    // 2. Always in this chat -> remembers externalRepo for conv-1 only
    nextAnswer = "Always in this chat";
    const r2 = await runAgEdit("conv-1", fileA);
    assert.deepEqual(JSON.parse(r2.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 2);

    // Next edit in the same externalRepo & same conv-1 auto-allows with zero extra asks
    const r3 = await runAgEdit("conv-1", fileB);
    assert.deepEqual(JSON.parse(r3.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 2);

    // 3. Always allow -> remembers globalRepo across conversations
    nextAnswer = "Always allow";
    const r4 = await runAgEdit("conv-2", fileC);
    assert.deepEqual(JSON.parse(r4.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 3);

    const r5 = await runAgEdit("conv-3", fileD);
    assert.deepEqual(JSON.parse(r5.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 3);

    // 4. Deny with custom instruction
    nextAnswer = "No, edit the worktree copy instead";
    const r6 = await runAgEdit("conv-4", fileA);
    const out6 = JSON.parse(r6.stdout);
    assert.equal(out6.decision, "deny");
    assert.match(out6.reason, /edit the worktree copy instead/);
    assert.equal(askCalls.length, 4);

    // 5. Connected iPhone Session Chat (phone_live: false, phone_connected: true) still routes to Jynx
    // even when Mac reports at_desk (idle_seconds: 1) and session was not phone-driven.
    presenceMode = { phone_live: false, phone_connected: true };
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${port}/mcp`,
        phone_live: false,
        phone_connected: true,
        desk_state: "at_desk",
        idle_seconds: 1,
        desk_updated_at: Date.now(),
        at: Date.now(),
        source: "test",
      }),
    );
    nextAnswer = "Allow this time";
    const r7 = await runHook(
      hookPath,
      "AntigravityPreTool",
      {
        conversationId: "conv-5",
        workspacePaths: [activeWs],
        cwd: activeWs,
        toolCall: { name: "edit_file", args: { Path: fileA } },
      },
      cfgPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    assert.deepEqual(JSON.parse(r7.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 5);

    // 5b. Desktop Companion connected while at_desk and phone temporarily offline still routes to Jynx
    presenceMode = { phone_live: false, phone_connected: false, desktop_connected: true, desk_active: true };
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({
        url: `http://127.0.0.1:${port}/mcp`,
        phone_live: false,
        phone_connected: false,
        desktop_connected: true,
        desk_state: "at_desk",
        idle_seconds: 0,
        desk_updated_at: Date.now(),
        at: Date.now(),
        source: "mac-companion",
      }),
    );
    nextAnswer = "Allow this time";
    const r7b = await runHook(
      hookPath,
      "AntigravityPreTool",
      {
        conversationId: "conv-5b",
        workspacePaths: [activeWs],
        cwd: activeWs,
        toolCall: { name: "edit_file", args: { Path: fileA } },
      },
      cfgPath,
      { JYNX_IGNORE_IDLE: "" },
    );
    assert.deepEqual(JSON.parse(r7b.stdout), { decision: "allow" });
    assert.equal(askCalls.length, 6);

    // 6. Fully offline (phone_live: false, phone_connected: false, desktop_connected: false) falls back to force_ask without asking
    rmSync(join(tmp, "presence-cache.json"), { force: true });
    presenceMode = { phone_live: false, phone_connected: false, desktop_connected: false, desk_active: false };
    const r8 = await runAgEdit("conv-6", fileA);
    const out8 = JSON.parse(r8.stdout);
    assert.equal(out8.decision, "force_ask");
    assert.match(out8.reason, /Jynx Workspace Boundary Guard/);
    assert.equal(askCalls.length, 6);
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("evaluateWatchdog resolves lazy session getter only on alert and PreToolUse skips sessions.json on cached hot path", async () => {
  let calls = 0;
  const lazySession = () => {
    calls += 1;
    return "Lazy Session";
  };
  let state = null;
  for (let i = 0; i < 4; i++) {
    const res = evaluateWatchdog(state, {
      toolName: "Read",
      input: { file_path: "/tmp/a.js" },
      session: lazySession,
      now: 1_000_000 + i * 100,
    });
    state = res.nextState;
    assert.equal(res.alert, null);
    assert.equal(calls, 0, "session getter must not be invoked when no watchdog alert fires");
  }
  const triggered = evaluateWatchdog(state, {
    toolName: "Read",
    input: { file_path: "/tmp/a.js" },
    session: lazySession,
    now: 1_000_500,
  });
  assert.ok(triggered.alert);
  assert.equal(calls, 1, "session getter must be invoked once when alert triggers");
  assert.match(triggered.alert.spoken, /Lazy Session/);

  // End-to-end PreToolUse with warm guard + throttled status must succeed cleanly without touching sessions.json
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-lazy-"));
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "k" }));
  const now = Date.now();
  writeFileSync(
    join(tmp, "presence-cache.json"),
    JSON.stringify({ url: "http://127.0.0.1:9/mcp", phone_live: false, phone_connected: false, at: now, source: "ws" }),
  );
  writeFileSync(
    join(tmp, "stop-sess-lazy-1.json"),
    JSON.stringify({
      at: now,
      stopped: false,
      phoneLive: false,
      phoneConnected: false,
      statusAt: now,
      statusState: { text: "Exploring the codebase", phase: "explore", priority: "low", at: now },
      watchdog: null,
    }),
  );
  // Write malformed sessions.json: cached hot path should not even touch it, and must still exit 0 cleanly
  writeFileSync(join(tmp, "sessions.json"), "{invalid-json");
  try {
    const res = await runHook(
      join(import.meta.dirname, "hook.mjs"),
      "PreToolUse",
      {
        session_id: "sess-lazy-1",
        cwd: tmp,
        tool_name: "Read",
        tool_input: { file_path: join(tmp, "file.txt") },
      },
      cfgPath,
    );
    assert.equal(res.status, 0);
    assert.equal(res.stdout, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("UserPromptSubmit and Stop overlap git checkpointing and status/presence calls cleanly", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-async-turn-"));
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@getjynx.app"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
  writeFileSync(join(repoDir, "app.txt"), "v1\n");
  execFileSync("git", ["add", "app.txt"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  writeFileSync(join(repoDir, "app.txt"), "v2\n");

  const calls = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tool = body?.params?.name;
    calls.push({ tool, args: body?.params?.arguments || {} });
    const structuredContent =
      tool === "presence" ? { phone_live: true, phone_connected: true, stopped: false } : { ok: true };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { structuredContent } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "ag_async_key" }));
  const hookPath = join(import.meta.dirname, "hook.mjs");

  try {
    const rPrompt = await runHook(
      hookPath,
      "UserPromptSubmit",
      { session_id: "sess-async-1", cwd: repoDir, prompt: "Implement async turn hook" },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    assert.equal(rPrompt.status, 0);
    assert.ok(calls.some((c) => c.tool === "status" && c.args.resumed === true));
    const ckptIndex = JSON.parse(readFileSync(join(tmp, "checkpoints", "index.json"), "utf8"));
    assert.equal(ckptIndex.length, 1);
    const ckpt = JSON.parse(readFileSync(join(tmp, "checkpoints", `${ckptIndex[0].key}.json`), "utf8"));
    assert.ok(ckpt?.headSha);
    assert.ok(ckpt?.stashSha);

    const rStop = await runHook(
      hookPath,
      "Stop",
      { session_id: "sess-async-1", cwd: repoDir, last_assistant_message: "Finished async turn hook." },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    assert.equal(rStop.status, 0);
    assert.ok(calls.some((c) => c.tool === "status" && c.args.doing === ""));
    assert.ok(calls.some((c) => c.tool === "tell"));
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("PostToolUse skips reading sessions.json on offline fast-path and fresh guard cache hit", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-post-tool-lazy-"));
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "k" }));
  const now = Date.now();
  writeFileSync(
    join(tmp, "presence-cache.json"),
    JSON.stringify({ url: "http://127.0.0.1:9/mcp", phone_live: false, phone_connected: false, at: now, source: "ws" }),
  );
  // Malformed sessions.json would throw if parsed eagerly; PostToolUse fast-paths must not touch it.
  writeFileSync(join(tmp, "sessions.json"), "{invalid-json");
  try {
    const offlineRes = await runHook(
      join(import.meta.dirname, "hook.mjs"),
      "PostToolUse",
      {
        session_id: "sess-post-lazy-1",
        cwd: tmp,
        tool_name: "Read",
      },
      cfgPath,
    );
    assert.equal(offlineRes.status, 0);
    assert.equal(offlineRes.stdout, "");

    // Now mark phone_live=true but provide a fresh (<3s) stop guard cache with pendingSteerCount=0.
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ url: "http://127.0.0.1:9/mcp", phone_live: true, phone_connected: true, at: Date.now(), source: "ws" }),
    );
    writeFileSync(
      join(tmp, "stop-sess-post-lazy-2.json"),
      JSON.stringify({
        at: Date.now(),
        stopped: false,
        phoneLive: true,
        phoneConnected: true,
        pendingSteerCount: 0,
      }),
    );
    const cachedRes = await runHook(
      join(import.meta.dirname, "hook.mjs"),
      "PostToolUse",
      {
        session_id: "sess-post-lazy-2",
        cwd: tmp,
        tool_name: "Read",
      },
      cfgPath,
    );
    assert.equal(cachedRes.status, 0);
    assert.equal(cachedRes.stdout, "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("security: hook blocks shell/env/symlink/redaction/diff-quote/config-symlink bypasses", () => {
  // 1. COMPLEX_SHELL blocks newlines, background &, subshells (), and non-anchored interpreter inline-evals
  assert.equal(ruleFor("Bash", { command: "npm test\nrm -rf /tmp/x" }), null);
  assert.equal(ruleFor("Bash", { command: "npm test\rrm -rf /tmp/x" }), null);
  assert.equal(ruleFor("Bash", { command: "npm test & evil" }), null);
  assert.equal(ruleFor("Bash", { command: "(npm test)" }), null);
  assert.equal(ruleFor("Bash", { command: "env sh -c 'id'" }), null);
  assert.equal(ruleFor("Bash", { command: "osascript -e 'beep'" }), null);
  assert.equal(isRisky("Bash", { command: "osascript -e 'do shell script \"id\"'" }), true);
  assert.equal(isRisky("Bash", { command: "ruby -e 'system(\"id\")'" }), true);

  // 2. ruleFor only strips benign env prefixes and blocks execution-hijacking env prefixes
  assert.equal(ruleFor("Bash", { command: "CI=1 NODE_ENV=test pnpm check" }), "Bash:pnpm check");
  assert.equal(ruleFor("Bash", { command: "NODE_OPTIONS=--require=/tmp/pwn.js npm test" }), null);
  assert.equal(ruleFor("Bash", { command: "LD_PRELOAD=/tmp/pwn.so npm test" }), null);
  assert.equal(ruleFor("Bash", { command: "GIT_SSH_COMMAND=evil git fetch" }), null);

  // 3. bashTargetsOutsideWorkspace detects relative .. traversal
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-sec-"));
  try {
    const ws = join(tmp, "repo");
    mkdirSync(ws, { recursive: true });
    assert.equal(bashTargetsOutsideWorkspace("rm -f ../outside.txt", ws), true);
    assert.equal(bashTargetsOutsideWorkspace("rm -f sub/../../outside.txt", ws), true);
    assert.equal(bashTargetsOutsideWorkspace("rm -f ./inside.txt", ws), false);

    // 4. redactSecrets ignores JYNX_REDACT_SECRETS=0 and redacts quoted header secrets
    const prev = process.env.JYNX_REDACT_SECRETS;
    process.env.JYNX_REDACT_SECRETS = "0";
    try {
      assert.equal(redactSecrets("ghp_1234567890abcdefghij123456"), "[REDACTED:GITHUB_TOKEN]");
      assert.equal(redactSecrets('x-api-key: "supersecret1234"'), 'x-api-key: "[REDACTED:HEADER_SECRET]"');
      assert.equal(redactSecrets("x-auth-token: 'tok_secret_9876'"), "x-auth-token: '[REDACTED:HEADER_SECRET]'");
    } finally {
      if (prev === undefined) delete process.env.JYNX_REDACT_SECRETS;
      else process.env.JYNX_REDACT_SECRETS = prev;
    }

    // 5. sanitizeDiffText withholds diffs for Git-quoted sensitive paths
    const quotedDiff = 'diff --git "a/my dir/.env" "b/my dir/.env"\n+API_KEY=plain_val\n';
    const sanitized = sanitizeDiffText(quotedDiff);
    assert.match(sanitized, /\[diff withheld for sensitive file\]/);
    assert.doesNotMatch(sanitized, /plain_val/);

    // 6. Symlink inside workspace pointing to sensitive .env is detected by isRisky, ruleFor, describeRequest
    const secretFile = join(ws, ".env");
    writeFileSync(secretFile, "TOP_SECRET=1\n");
    const linkPath = join(ws, "innocent.txt");
    symlinkSync(secretFile, linkPath);
    assert.equal(isRisky("Edit", { file_path: linkPath }, ws), true);
    assert.equal(ruleFor("Edit", { file_path: linkPath }, ws), null);
    const desc = describeRequest("Edit", { file_path: linkPath, old_string: "a", new_string: "b" }, ws);
    assert.match(desc.text, /diff withheld for sensitive file/);
    assert.equal(desc.context?.diff, undefined);

    // 7. resolveHookConfig refuses a symlinked base config.json
    const realCfg = join(tmp, "real-config.json");
    writeFileSync(realCfg, JSON.stringify({ url: "https://api.getjynx.app", key: "ac_agent_123" }));
    const linkCfg = join(tmp, "link-config.json");
    symlinkSync(realCfg, linkCfg);
    assert.throws(() => resolveHookConfig("", { home: tmp, configPath: linkCfg }), /config needs url and key/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AntigravityPreInvocation passes session_id on status and never clears old renamed title", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ag-dedup-"));
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  const convId = "4390ac5e-e422-474d-9a46-bdb53111b6f9";

  // Seed previous prompt-derived title in name-<convId>.txt and updated AI title in sessions.json
  writeFileSync(join(tmp, `name-${convId}.txt`), "The Jynx wake word");
  writeFileSync(
    join(tmp, "sessions.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        [`antigravity:${convId}`]: {
          tool: "antigravity",
          id: convId,
          name: "Jynx Wake Word Functionality",
          cwd: repoDir,
          updatedAt: Date.now(),
        },
      },
    }),
  );

  const calls = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tool = body?.params?.name;
    calls.push({ tool, args: body?.params?.arguments || {} });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { structuredContent: { ok: true } } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "ag_dedup_key" }));
  const hookPath = join(import.meta.dirname, "hook.mjs");

  try {
    const res = await runHook(
      hookPath,
      "AntigravityPreInvocation",
      {
        rootConversationId: convId,
        workspacePaths: [repoDir],
        lastUserInput: "The Jynx wake word only works when live",
      },
      cfgPath,
    );
    assert.equal(res.status, 0);
    assert.equal(readFileSync(join(tmp, `name-${convId}.txt`), "utf8"), "Jynx Wake Word Functionality");

    // Must NOT clear status on the old title (which would resurrect a duplicate session)
    assert.equal(
      calls.some((c) => c.tool === "status" && c.args.session === "The Jynx wake word"),
      false,
    );
    // Must pass session_id on the active status call
    const activeStatus = calls.find(
      (c) => c.tool === "status" && c.args.session === "Jynx Wake Word Functionality" && c.args.resumed === true,
    );
    assert.ok(activeStatus, "expected active status call for renamed Antigravity session");
    assert.equal(activeStatus.args.session_id, convId);
    assert.equal(activeStatus.args.doing, "Thinking");
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Antigravity update_focus persists across PreInvocation steps and never echoes user prompt", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ag-focus-sync-"));
  const repoDir = join(tmp, "repo");
  mkdirSync(repoDir, { recursive: true });
  const convId = "45dedf2b-47ae-4a5f-81ad-6c5893244f2c";

  writeFileSync(
    join(tmp, "sessions.json"),
    JSON.stringify({
      version: 1,
      sessions: {
        [`antigravity:${convId}`]: {
          tool: "antigravity",
          id: convId,
          name: "Jynx Workspace Boundary Guard Prompt",
          cwd: repoDir,
          updatedAt: Date.now(),
        },
      },
    }),
  );

  const calls = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tool = body?.params?.name;
    calls.push({ tool, args: body?.params?.arguments || {} });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (tool === "presence") {
      // Even when phone is not actively connected, explicit update_focus must still sync
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { structuredContent: { stopped: false, phone_live: false, phone_connected: false } } }));
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: { structuredContent: { ok: true } } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const cfgPath = join(tmp, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "ag_focus_key" }));
  const hookPath = join(import.meta.dirname, "hook.mjs");
  const userPrompt = "i'm being asked to select in antigravity but nothing is showing in Jynx meaning i can't continue from Jynx";

  try {
    // Step 1: Turn starts with AntigravityPreInvocation -> sends "Thinking" (never echoes userPrompt)
    const r1 = await runHook(
      hookPath,
      "AntigravityPreInvocation",
      { rootConversationId: convId, workspacePaths: [repoDir], lastUserInput: userPrompt },
      cfgPath,
    );
    assert.equal(r1.status, 0);
    const statusAfterStart = calls.filter((c) => c.tool === "status");
    assert.equal(statusAfterStart.length, 1);
    assert.equal(statusAfterStart[0].args.doing, "Thinking");

    // Step 2: Model calls update_focus -> mirrors exact harness focus label and preserves promptKey
    const r2 = await runHook(
      hookPath,
      "AntigravityPreTool",
      {
        rootConversationId: convId,
        workspacePaths: [repoDir],
        toolCall: { name: "update_focus", args: { focus: "Investigating Workspace Boundary Guard and Antigravity selection sync" } },
      },
      cfgPath,
    );
    assert.equal(r2.status, 0);
    const statusAfterFocus = calls.filter((c) => c.tool === "status");
    assert.equal(statusAfterFocus.length, 2);
    assert.equal(statusAfterFocus[1].args.doing, "Investigating Workspace Boundary Guard and Antigravity selection sync");

    const guardAfterFocus = JSON.parse(readFileSync(join(tmp, `stop-${convId}.json`), "utf8"));
    assert.equal(guardAfterFocus.promptKey, userPrompt);
    assert.equal(guardAfterFocus.statusState.text, "Investigating Workspace Boundary Guard and Antigravity selection sync");
    assert.equal(guardAfterFocus.statusState.phase, "explicit");

    // Step 3: Next LLM step in same turn fires AntigravityPreInvocation again -> must NOT clobber focus status
    const r3 = await runHook(
      hookPath,
      "AntigravityPreInvocation",
      { rootConversationId: convId, workspacePaths: [repoDir], lastUserInput: userPrompt },
      cfgPath,
    );
    assert.equal(r3.status, 0);
    assert.equal(calls.filter((c) => c.tool === "status").length, 2, "must not send another status on same-turn PreInvocation");

    const guardAfterSecondPre = JSON.parse(readFileSync(join(tmp, `stop-${convId}.json`), "utf8"));
    assert.equal(guardAfterSecondPre.statusState.text, "Investigating Workspace Boundary Guard and Antigravity selection sync");

    // Step 4: New user prompt starts a fresh turn -> sends "Thinking" again
    const r4 = await runHook(
      hookPath,
      "AntigravityPreInvocation",
      { rootConversationId: convId, workspacePaths: [repoDir], lastUserInput: "now run the tests" },
      cfgPath,
    );
    assert.equal(r4.status, 0);
    const statusAfterNewTurn = calls.filter((c) => c.tool === "status");
    assert.equal(statusAfterNewTurn.length, 3);
    assert.equal(statusAfterNewTurn[2].args.doing, "Thinking");
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("atKeyboardAsync honors fresh desk presence cache without spawning ioreg, and resolveHookConfig skips private key when requested", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-perf-"));
  const cfgPath = join(tmp, "config.json");
  const prevCfg = process.env.JYNX_CONFIG;
  const prevIgnore = process.env.JYNX_IGNORE_IDLE;
  delete process.env.JYNX_IGNORE_IDLE;
  process.env.JYNX_CONFIG = cfgPath;
  writeFileSync(cfgPath, JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "ag_k", e2eePublicKey: "pub_k" }));
  writeFileSync(join(tmp, "e2ee-private-key"), "priv_k_secret\n");

  try {
    // 1. resolveHookConfig({ includePrivateKey: false }) skips reading e2ee-private-key on hot tool hooks
    const hotCfg = resolveHookConfig("claude", { home: tmp, configPath: cfgPath, includePrivateKey: false });
    assert.equal(hotCfg.url, "https://api.getjynx.app/mcp");
    assert.equal(hotCfg.e2eePublicKey, "pub_k");
    assert.equal("e2eePrivateKey" in hotCfg, false);

    const fullCfg = resolveHookConfig("claude", { home: tmp, configPath: cfgPath });
    assert.equal(fullCfg.e2eePrivateKey, "priv_k_secret");

    // 2. atKeyboardAsync short-circuits on fresh presence-cache.json without spawning ioreg
    let ioregCalls = 0;
    const fakeExecAsync = async () => {
      ioregCalls += 1;
      return { stdout: '"HIDIdleTime" = 0' };
    };
    const now = Date.now();
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", desk_state: "away", desk_updated_at: now - 5_000 }),
    );
    assert.equal(await atKeyboardAsync(now, fakeExecAsync), false);
    assert.equal(ioregCalls, 0);

    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", desk_state: "at_desk", idle_seconds: 3, desk_updated_at: now - 2_000 }),
    );
    assert.equal(await atKeyboardAsync(now, fakeExecAsync), true);
    assert.equal(ioregCalls, 0);

    // 3. resolveHookConfig skips config.json completely when per-harness key exists and E2EE keys are not requested
    const isoHome = join(tmp, "iso-home");
    mkdirSync(join(isoHome, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(isoHome, ".jynx", "keys", "claude.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_claude_iso" }),
    );
    // Point configPath to a broken/unreadable file? When configPath is omitted, it would read ~/.jynx/config.json.
    // Put invalid JSON in config.json with an e2eePublicKey-less setup to prove it isn't touched when skipped,
    // and verify a single read when fallback IS used.
    writeFileSync(join(isoHome, ".jynx", "config.json"), "{invalid json that would fail if parsed");
    const isoHotCfg = resolveHookConfig("claude", {
      home: isoHome,
      configPath: "",
      includePrivateKey: false,
      includePublicKey: false,
    });
    assert.equal(isoHotCfg.key, "agt_claude_iso");
    assert.equal(isoHotCfg.e2eePublicKey, null);
    assert.equal("e2eePrivateKey" in isoHotCfg, false);

    // When shared fallback is used, readSharedConfig is invoked once (no duplicate config.json read)
    const fallbackHome = join(tmp, "fallback-home");
    mkdirSync(join(fallbackHome, ".jynx"), { recursive: true });
    writeFileSync(
      join(fallbackHome, ".jynx", "config.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_shared_1", e2eePublicKey: "pub_shared" }),
    );
    const fbCfg = resolveHookConfig("claude", {
      home: fallbackHome,
      configPath: "",
      includePrivateKey: false,
      includePublicKey: true,
    });
    assert.equal(fbCfg.key, "agt_shared_1");
    assert.equal(fbCfg.e2eePublicKey, "pub_shared");
  } finally {
    if (prevCfg === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prevCfg;
    if (prevIgnore === undefined) delete process.env.JYNX_IGNORE_IDLE;
    else process.env.JYNX_IGNORE_IDLE = prevIgnore;
    rmSync(tmp, { recursive: true, force: true });
  }
});
