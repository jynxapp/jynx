import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  applyLocalSessionCommands,
  buildHeadlessArguments,
  buildLaunchCommand,
  cleanupNativeHarnessSession,
  CROSS_HARNESS_FAILOVER_ORDER,
  discoverHarnessAutomations,
  findHeadlessBinary,
  runHeadlessVoiceTask,
  stageBridgeRuntime,
} from "../bridge.mjs";
import { readDeletedSessions, stageCoreModules } from "../core/fs-atomic.mjs";
import { nameFilePath, SENSITIVE_PATH, stopFilePath } from "../core/paths.mjs";
import { redactSecrets } from "../core/security.mjs";
import {
  compactionNotice,
  describeRequest,
  detectUsageAlert,
  isRisky,
  normalizeHookInvocation,
  parseHookCliArgs,
} from "../hook.mjs";
import {
  buildVoicePrompt,
  createConversationQueue,
  handleStopCommand,
  isStopCommandText,
  materializeSidecarNoteAttachments,
} from "../jynx-antigravity-sidecar.mjs";
import {
  configureTool,
  DEFAULT_MCP_URL,
  defaultPairAgentName,
  diagnoseSetup,
  installAntigravitySidecar,
  installSyncRuntime,
  normalizeTool,
  parseArgs,
  patchClaudeHooks,
  patchCodexToml,
  patchCursorHooks,
  patchGeminiHooks,
  saveProfile,
  sendTestGreeting,
  useProfile,
  writeSharedJynxConfig,
} from "../jynx-setup.mjs";
import {
  discoverHarnessCapabilities,
  readPrincipalKey,
  resolveHarnessConnection,
  sanitizeTurnText,
  syncHarnessHistory,
  writePrincipalKey,
} from "../session-history-sync.mjs";
import {
  collectUsageAnalytics,
  estimateTokenCostUsd,
  HARNESS_DISPLAY_NAMES,
  loadSubscriptions,
  usageAnalyticsPath,
} from "../usage-analytics.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_DIR = dirname(HERE);

function runNodeScript(scriptPath, args = [], { env = {}, stdin = "" } = {}) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, ...env },
    input: stdin,
    encoding: "utf8",
    timeout: 15_000,
  });
}

function makeFakeSpawn(stdoutText = "All checks passed cleanly.\n", exitCode = 0) {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {} };
    child.kill = () => {};
    process.nextTick(() => {
      if (stdoutText) child.stdout.emit("data", Buffer.from(stdoutText, "utf8"));
      child.emit("close", exitCode);
    });
    return child;
  };
  return { spawnImpl, calls };
}

test("standalone staging copies harnesses.json, core/, and harnesses/ and staged scripts execute cleanly outside repo", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-standalone-stage-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });

    installSyncRuntime({ home });
    configureTool("claude", { url: DEFAULT_MCP_URL, key: "agt_stage_claude", home });
    stageBridgeRuntime({ home, sourceDir: CLI_DIR });
    installAntigravitySidecar({ home });

    const stagedDirs = [
      join(home, ".jynx"),
      join(home, ".jynx", "bridge"),
      join(home, ".gemini", "config", "sidecars", "jynx-voice-listener"),
    ];
    for (const dir of stagedDirs) {
      assert.equal(existsSync(join(dir, "harnesses.json")), true, `missing harnesses.json in ${dir}`);
      assert.equal(existsSync(join(dir, "core", "paths.mjs")), true, `missing core/paths.mjs in ${dir}`);
      assert.equal(existsSync(join(dir, "core", "fs-atomic.mjs")), true, `missing core/fs-atomic.mjs in ${dir}`);
      assert.equal(existsSync(join(dir, "core", "security.mjs")), true, `missing core/security.mjs in ${dir}`);
      assert.equal(existsSync(join(dir, "core", "transport.mjs")), true, `missing core/transport.mjs in ${dir}`);
      assert.equal(existsSync(join(dir, "harnesses", "registry.mjs")), true, `missing harnesses/registry.mjs in ${dir}`);
      assert.equal(existsSync(join(dir, "harnesses", "adapters.mjs")), true, `missing harnesses/adapters.mjs in ${dir}`);
    }

    // Execute staged scripts in a fresh Node process pointing ONLY to temp home files.
    const stagedHook = join(home, ".jynx", "hook.mjs");
    const hookRun = runNodeScript(stagedHook, ["--harness", "gemini", "PreToolUse"], {
      env: { HOME: home, USERPROFILE: home, JYNX_CONFIG: join(home, ".jynx", "config.json") },
      stdin: JSON.stringify({ session_id: "s-stage-1", cwd: home, tool_name: "read_file", tool_input: { path: "README.md" } }),
    });
    assert.equal(hookRun.status, 0, hookRun.stderr);

    const moduleImportCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import ${JSON.stringify(pathToFileURL(join(home, ".jynx", "session-history-sync.mjs")).href)};`,
          `import ${JSON.stringify(pathToFileURL(join(home, ".jynx", "bridge", "bridge.mjs")).href)};`,
          `import ${JSON.stringify(pathToFileURL(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "listener.mjs")).href)};`,
          `import ${JSON.stringify(pathToFileURL(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "hook.mjs")).href)};`,
          `import ${JSON.stringify(pathToFileURL(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "guard-hook.mjs")).href)};`,
          `console.log("ALL_STAGED_OK");`,
        ].join("\n"),
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(moduleImportCheck.status, 0, moduleImportCheck.stderr);
    assert.match(moduleImportCheck.stdout, /ALL_STAGED_OK/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("bridge.mjs regressions: sessionId lookup (no ReferenceError), non-Claude session persistence, headless binary routing, and neutral error messages", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-bridge-reg-"));
  const projDir = join(home, "api-service");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(home, ".jynx"), { recursive: true });
  const sessionsPath = join(home, ".jynx", "sessions.json");

  try {
    // 1. Seed a codex session and invoke runHeadlessVoiceTask with explicit sessionId (old ReferenceError site)
    writeFileSync(
      sessionsPath,
      JSON.stringify({
        version: 1,
        sessions: {
          "codex:cx-session-42": {
            tool: "codex",
            id: "cx-session-42",
            name: "Billing API",
            cwd: projDir,
            updatedAt: Date.now(),
          },
        },
      }),
    );

    const { spawnImpl, calls } = makeFakeSpawn("Updated billing retry logic and tests pass.\n", 0);
    const resResume = await runHeadlessVoiceTask({
      prompt: "Check billing retries",
      workingDirectory: projDir,
      sessionId: "cx-session-42",
      home,
      sessionsPath,
      plat: "linux",
      spawnImpl,
      existsSyncImpl: (p) => String(p).endsWith("/codex") || existsSync(p),
    });
    assert.equal(resResume.status, "completed");
    assert.equal(resResume.tool, "codex");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes("cx-session-42"), `expected codex resume args to include cx-session-42: ${calls[0].args}`);

    // 2. Non-Claude headless persistence: fresh gemini task persists to sessions.json and last-headless-voice.json
    const { spawnImpl: gemSpawn } = makeFakeSpawn("Gemini checked the logs cleanly.\n", 0);
    const resGemini = await runHeadlessVoiceTask({
      prompt: "Check production logs",
      workingDirectory: projDir,
      preferredTool: "gemini",
      persistSession: true,
      forceNew: true,
      newSessionId: "gem-sess-99",
      home,
      sessionsPath,
      plat: "linux",
      spawnImpl: gemSpawn,
      existsSyncImpl: (p) => String(p).endsWith("/gemini") || existsSync(p),
    });
    assert.equal(resGemini.status, "completed");
    assert.equal(resGemini.tool, "gemini");
    const updatedSessions = JSON.parse(readFileSync(sessionsPath, "utf8"));
    const gemEntry = Object.values(updatedSessions.sessions).find((s) => s.tool === "gemini");
    assert.ok(gemEntry, "non-Claude headless session must persist to sessions.json");
    assert.equal(gemEntry.id, "gem-sess-99");
    const continuity = JSON.parse(readFileSync(join(home, ".jynx", "last-headless-voice.json"), "utf8"));
    assert.equal(continuity.tool, "gemini");
    assert.equal(continuity.id, "gem-sess-99");

    // 3. Headless binaries: agy (antigravity) and cursor-agent (grok-build)
    const agFound = findHeadlessBinary({
      preferredTool: "antigravity",
      dirs: ["/fake/bin"],
      plat: "darwin",
      existsSyncImpl: (p) => p === "/fake/bin/agy",
    });
    assert.deepEqual(agFound, { tool: "antigravity", path: "/fake/bin/agy" });

    const grokFound = findHeadlessBinary({
      preferredTool: "grok-build",
      dirs: ["/fake/bin"],
      plat: "darwin",
      existsSyncImpl: (p) => p === "/fake/bin/cursor-agent",
    });
    assert.deepEqual(grokFound, { tool: "grok-build", path: "/fake/bin/cursor-agent" });

    // 4. Headless args: gemini --approval-mode plan, claude --disallowedTools includes sync_history & register_capabilities, grok-build --model
    const gemArgs = buildHeadlessArguments({ tool: "gemini", prompt: "Inspect auth", readOnly: true });
    assert.ok(gemArgs.includes("--approval-mode") && gemArgs.includes("plan"), `expected plan mode in ${gemArgs}`);

    const claudeArgs = buildHeadlessArguments({ tool: "claude", prompt: "Inspect auth", readOnly: true });
    assert.ok(claudeArgs.includes("--disallowedTools"));
    assert.ok(claudeArgs.includes("mcp__jynx__sync_history"));
    assert.ok(claudeArgs.includes("mcp__jynx__register_capabilities"));

    const grokArgs = buildHeadlessArguments({
      tool: "grok-build",
      prompt: "Fix typo",
      controlMeta: { model: "grok-4" },
    });
    assert.ok(grokArgs.includes("--model") && grokArgs.includes("grok-4"));

    // 5. Interactive launch checks Grok Build.app and Cursor fallback on macOS and never silently defaults to claude
    const grokLaunch = buildLaunchCommand({ tool: "grok-build", project: { path: projDir }, model: "grok-4" }, "darwin");
    assert.match(grokLaunch, /Grok Build\.app/);
    assert.match(grokLaunch, /open -a Cursor/);
    assert.ok(!/claude/i.test(grokLaunch));

    // 6. CROSS_HARNESS_FAILOVER_ORDER includes antigravity
    assert.ok(CROSS_HARNESS_FAILOVER_ORDER.includes("antigravity"));

    // 7. Missing binary returns neutral status without falsely blaming "Claude Code"
    const missingRes = await runHeadlessVoiceTask({
      prompt: "Inspect code",
      workingDirectory: projDir,
      preferredTool: "gemini",
      home,
      sessionsPath,
      plat: "linux",
      existsSyncImpl: () => false,
    });
    assert.equal(missingRes.status, "noAgentInstalled");
    assert.equal(missingRes.tool, undefined);

    // 8. cleanupNativeHarnessSession & applyLocalSessionCommands remove canonical stop/name files and record v2 deleted-sessions.json
    const jynxDir = join(home, ".jynx");
    const stopFile = stopFilePath("cx-session-42", jynxDir);
    const nameFile = nameFilePath("cx-session-42", jynxDir);
    writeFileSync(stopFile, JSON.stringify({ stopped: true }));
    writeFileSync(nameFile, "Billing API");
    const delResult = applyLocalSessionCommands(
      [{ id: "cmd-del-1", action: "delete", session_name: "Billing API", external_id: "cx-session-42", harness: "codex" }],
      { home, sessionsPath },
    );
    assert.deepEqual(delResult, ["cmd-del-1"]);
    assert.equal(existsSync(stopFile), false);
    assert.equal(existsSync(nameFile), false);
    const delDoc = readDeletedSessions(home);
    assert.equal(delDoc.version, 2);
    assert.ok(delDoc.deleted["codex:cx-session-42"]);

    // Verify cleanupNativeHarnessSession directly also handles dotted/underscored session IDs cleanly
    const stopFile2 = stopFilePath("sess.dot_1", jynxDir);
    writeFileSync(stopFile2, JSON.stringify({ stopped: true }));
    cleanupNativeHarnessSession({ tool: "codex", id: "sess.dot_1", home });
    assert.equal(existsSync(stopFile2), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("bridge.mjs discoverHarnessAutomations normalizes claude, antigravity, and grok-build and sorts alphabetically", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-auto-reg-"));
  try {
    mkdirSync(join(home, ".gemini", "config", "sidecars", "morning-check"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "sidecars", "morning-check", "sidecar.json"),
      JSON.stringify({
        builtin: "schedule",
        display_name: "Morning Check",
        args: ["0 9 * * *", "--", "Check deploys"],
      }),
    );
    mkdirSync(join(home, ".claude", "scheduled-tasks", "nightly-audit"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "scheduled-tasks", "nightly-audit", "SKILL.md"),
      "---\nname: Nightly Audit\ncron: '0 2 * * *'\n---\nAudit open PRs.\n",
    );
    mkdirSync(join(home, ".cursor", "automations"), { recursive: true });
    writeFileSync(
      join(home, ".cursor", "automations", "lint.md"),
      "---\nname: Lint Sweep\ncron: '0 6 * * *'\n---\nRun lint.\n",
    );

    const autos = discoverHarnessAutomations({ home });
    assert.equal(autos.length, 3);
    const byHarness = Object.fromEntries(autos.map((a) => [a.metadata.harness, a]));
    assert.equal(byHarness.antigravity.spec.tool, "antigravity");
    assert.equal(byHarness.claude.metadata.harness, "claude");
    assert.equal(byHarness.claude.spec.tool, "claude");
    assert.equal(byHarness["grok-build"].metadata.harness_name, "Grok Build");
    assert.equal(byHarness["grok-build"].spec.tool, "grok-build");
    assert.ok(byHarness["grok-build"].metadata.id.startsWith("grok-build:"));

    // Pure alphabetical sort by harness_name ("Antigravity", "Claude Code", "Grok Build")
    assert.deepEqual(
      autos.map((a) => a.metadata.harness_name),
      ["Antigravity", "Claude Code", "Grok Build"],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("hook.mjs regressions: dynamic display names, --harness arg, generic-mcp default, call_mcp_tool risky detection, afterFileEdit PostToolUse, and generalized workspace write guard", async () => {
  // 1. Dynamic display names (zero hardcoded "Claude Code", zero filler openers)
  assert.equal(compactionNotice("billing", "auto", "grok-build"), "Grok Build is auto-compacting context on billing.");
  assert.equal(compactionNotice("billing", "manual", "codex"), "Codex is compacting context on billing.");
  assert.equal(compactionNotice("billing", "auto"), "Your coding agent is auto-compacting context on billing.");

  const alert = detectUsageAlert("429 rate limit exceeded", "billing", "gemini");
  assert.match(alert.spoken, /^Gemini CLI hit a usage or rate limit/);
  assert.ok(!alert.spoken.includes("Claude Code"));
  assert.ok(!/^heads up/i.test(alert.spoken));

  const genericReq = describeRequest("CustomTool", {}, "/tmp/app", "codex");
  assert.match(genericReq.text, /^Codex wants to use CustomTool/);
  assert.ok(!genericReq.text.includes("Claude Code"));

  // 2. parseHookCliArgs & normalizeHookInvocation: --harness wins, unknown defaults to generic-mcp
  assert.deepEqual(parseHookCliArgs(["--harness", "gemini", "BeforeTool"]), {
    explicitHarness: "gemini",
    rawEventName: "BeforeTool",
    extraArg: "",
  });
  const forced = normalizeHookInvocation("PreToolUse", { session_id: "s1", cwd: "/tmp/app" }, "", "codex");
  assert.equal(forced.harness, "codex");

  const unknown1 = normalizeHookInvocation("CustomEvent", { foo: "bar" });
  assert.equal(unknown1.harness, "generic-mcp");
  const unknown2 = normalizeHookInvocation("Stop", {});
  assert.equal(unknown2.harness, "generic-mcp");

  // 3. Antigravity call_mcp_tool -> mcp__* risky detection
  const agMcp = normalizeHookInvocation("AntigravityPreTool", {
    conversationId: "conv-1",
    toolCall: { name: "call_mcp_tool", args: { ServerName: "postgres", ToolName: "drop_table" } },
  });
  assert.equal(agMcp.event.tool_name, "mcp__postgres__drop_table");
  assert.equal(isRisky(agMcp.event.tool_name, agMcp.event.tool_input), true);

  // 4. Cursor/Grok Build afterFileEdit -> PostToolUse
  const curAfter = normalizeHookInvocation("afterFileEdit", { conversation_id: "c1", file_path: "/tmp/a.ts" });
  assert.equal(curAfter.harness, "grok-build");
  assert.equal(curAfter.eventName, "PostToolUse");

  // 5. Dynamic SENSITIVE_PATH blocks all harness configDirs
  for (const sensitive of [
    "/Users/dev/.codex/config.toml",
    "/Users/dev/.cursor/mcp.json",
    "/Users/dev/.gemini/settings.json",
    "/Users/dev/.config/opencode/opencode.json",
    "/Users/dev/.codeium/windsurf/mcp_config.json",
    "/Users/dev/.claude/settings.json",
  ]) {
    assert.equal(SENSITIVE_PATH.test(sensitive), true, `expected SENSITIVE_PATH to match ${sensitive}`);
  }

  // 6. Generalized workspace write guard works for non-Antigravity harnesses (Claude Code & Gemini CLI)
  const dir = mkdtempSync(join(tmpdir(), "jynx-hook-wsguard-"));
  const workspace = join(dir, "repo");
  const outsideFile = join(dir, "outside.txt");
  mkdirSync(workspace, { recursive: true });
  const hookCopy = join(dir, "hook.mjs");
  stageCoreModules(dir, CLI_DIR);
  writeFileSync(hookCopy, readFileSync(join(CLI_DIR, "hook.mjs")));
  const configPath = join(dir, "config.json");

  const askPayloads = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ notes: [] }));
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const rpc = JSON.parse(raw || "{}");
      const name = rpc.params?.name;
      let sc = {};
      if (name === "presence") sc = { phone_connected: true, phone_live: true, stopped: false };
      else if (name === "ask") {
        askPayloads.push(rpc.params.arguments);
        sc = { id: `q_${askPayloads.length}`, status: "answered", answer: "No" };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: sc } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${port}/mcp`, key: "test-key" }));

  try {
    const claudeRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookCopy, "--harness", "claude", "PreToolUse"], {
        env: { ...process.env, JYNX_CONFIG: configPath, JYNX_IGNORE_IDLE: "1" },
      });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(
        JSON.stringify({
          session_id: "cc-outside-1",
          cwd: workspace,
          tool_name: "Edit",
          tool_input: { file_path: outsideFile, old_string: "a", new_string: "b" },
        }),
      );
    });
    assert.equal(claudeRes.status, 0);
    const claudeOut = JSON.parse(claudeRes.stdout);
    assert.equal(claudeOut.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(askPayloads.length, 1);
    assert.match(askPayloads[0].spoken, /Claude Code wants to edit/);

    const geminiRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [hookCopy, "--harness", "gemini", "BeforeTool"], {
        env: { ...process.env, JYNX_CONFIG: configPath, JYNX_IGNORE_IDLE: "1" },
      });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout }));
      child.stdin.end(
        JSON.stringify({
          session_id: "gem-outside-1",
          cwd: workspace,
          tool_name: "write_file",
          tool_input: { file_path: outsideFile, content: "hi" },
        }),
      );
    });
    assert.equal(geminiRes.status, 0);
    const geminiOut = JSON.parse(geminiRes.stdout);
    assert.equal(geminiOut.decision, "deny");
    assert.equal(askPayloads.length, 2);
    assert.match(askPayloads[1].spoken, /Gemini CLI wants to edit/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("jynx-setup.mjs regressions: --harness flags, no silent sidecar on --skill, principal keys in doctor/test/profile, and all hook recommendations", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-setup-reg-"));
  try {
    // 1. --harness flags in all generated hook commands
    const hookPath = "/Users/me/.jynx/hook.mjs";
    const claudeHooks = patchClaudeHooks({}, hookPath);
    assert.ok(claudeHooks.hooks.PreToolUse[0].hooks[0].command.includes("--harness claude PreToolUse"));
    assert.ok(claudeHooks.hooks.Stop[0].hooks[1].command.includes("--harness claude Listen"));

    const grokHooks = patchCursorHooks({}, hookPath);
    assert.ok(grokHooks.hooks.stop[0].command.includes("--harness grok-build Stop"));

    const geminiHooks = patchGeminiHooks({}, hookPath);
    assert.ok(geminiHooks.hooks.BeforeTool[0].hooks[0].command.includes("--harness gemini PreToolUse"));

    const codexToml = patchCodexToml("", { url: DEFAULT_MCP_URL, key: "agt_1", hookPath });
    assert.ok(codexToml.includes('"--harness", "codex", "Notification"'));

    // 2. parseArgs no longer hardcodes bridgeTool: "claude"
    assert.equal(parseArgs(["bridge", "add", "/tmp/proj"]).bridgeTool, "");

    // 3. defaultPairAgentName uses canonical display names, and normalizeTool preserves unknown slugs
    assert.equal(defaultPairAgentName(["cursor"]), "Grok Build");
    assert.equal(defaultPairAgentName(["vscode"]), "VS Code Copilot");
    assert.equal(normalizeTool("cursor"), "grok-build");
    assert.equal(normalizeTool("copilot"), "vscode");
    assert.equal(normalizeTool("unknown-tool"), "unknown-tool");
    assert.throws(
      () => configureTool("typo-tool", { home }),
      /Unknown tool: typo-tool/,
    );

    // 4. Running `jynx-setup.mjs --skill` does NOT silently install Antigravity sidecar
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    const skillRun = runNodeScript(join(CLI_DIR, "jynx-setup.mjs"), ["--skill"], {
      env: { HOME: home, USERPROFILE: home },
    });
    assert.equal(skillRun.status, 0, skillRun.stderr);
    assert.equal(
      existsSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "sidecar.json")),
      false,
      "--skill alone must NOT silently install the Antigravity sidecar",
    );

    // 5. doctor --ping and sendTestGreeting work with ~/.jynx/keys/companion.json and non-secret config.json
    const calls = [];
    const fakeFetch = async (url, init) => {
      const rpc = JSON.parse(init.body);
      calls.push({ url, auth: init.headers.Authorization, tool: rpc.params.name });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { structuredContent: { phone_connected: true, phone_live: true, id: "m_1" } },
        }),
      };
    };

    writeSharedJynxConfig({ url: DEFAULT_MCP_URL, home });
    writePrincipalKey(home, "companion", { url: DEFAULT_MCP_URL, key: "agt_companion_key" });
    writePrincipalKey(home, "codex", { url: DEFAULT_MCP_URL, key: "agt_codex_key" });

    // Seed installed hook-capable harnesses without hooks to test expanded recommendations
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".gemini", "settings.json"), "{}");

    const diag = await diagnoseSetup({ home, ping: true, fetchImpl: fakeFetch, macAppPath: join(home, "None.app") });
    assert.equal(diag.ping.attempted, true);
    assert.equal(diag.ping.ok, true);
    assert.equal(calls[0].auth, "Bearer agt_companion_key");
    for (const expectedHarness of ["Claude Code", "Grok Build", "Codex", "Gemini CLI"]) {
      assert.ok(
        diag.recommendations.some((r) => r.includes(expectedHarness)),
        `doctor recommendations should include ${expectedHarness}: ${JSON.stringify(diag.recommendations)}`,
      );
    }

    const greet = await sendTestGreeting({ home, fetchImpl: fakeFetch });
    assert.equal(greet.ok, true);
    assert.equal(greet.source, "~/.jynx/keys/companion.json");

    // 6. saveProfile / useProfile preserve and isolate ~/.jynx/keys/companion.json & ~/.jynx/keys/<harness>.json
    saveProfile("work", { home });
    writePrincipalKey(home, "companion", { url: DEFAULT_MCP_URL, key: "agt_personal_comp" });
    writePrincipalKey(home, "codex", null);
    writePrincipalKey(home, "gemini", { url: DEFAULT_MCP_URL, key: "agt_personal_gem" });
    saveProfile("personal", { home });

    useProfile("work", { home });
    assert.equal(readPrincipalKey("companion", home)?.key, "agt_companion_key");
    assert.equal(readPrincipalKey("codex", home)?.key, "agt_codex_key");
    assert.equal(readPrincipalKey("gemini", home), null);

    useProfile("personal", { home });
    assert.equal(readPrincipalKey("companion", home)?.key, "agt_personal_comp");
    assert.equal(readPrincipalKey("codex", home), null);
    assert.equal(readPrincipalKey("gemini", home)?.key, "agt_personal_gem");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("session-history-sync.mjs regressions: alias normalization, hook_version gating, capability flags, is_unrestricted, and internal_only skills", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-sync-reg-"));
  try {
    mkdirSync(join(home, ".jynx"), { recursive: true });
    writeFileSync(join(home, ".jynx", "hook.mjs"), 'export const HOOK_VERSION = "0.8.1";\n');

    // Antigravity builtin vs user skill
    mkdirSync(join(home, ".gemini", "config", "skills", "custom-skill"), { recursive: true });
    writeFileSync(join(home, ".gemini", "config", "skills", "custom-skill", "SKILL.md"), "---\nname: custom-skill\n---\n");
    mkdirSync(join(home, ".gemini", "antigravity", "builtin", "skills", "internal-helper"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity", "builtin", "skills", "internal-helper", "SKILL.md"),
      "---\nname: internal-helper\n---\n",
    );

    // 1. Alias normalization: "cursor" -> "grok-build"
    const grokCap = discoverHarnessCapabilities("cursor", { home });
    assert.equal(grokCap.harness_id, "grok-build");
    assert.equal(grokCap.display_name, "Grok Build");
    assert.equal(grokCap.hook_version, "0.8.1");

    // 2. hook_version attached ONLY to native-hook harnesses, OMITTED on non-hook harnesses
    for (const noHook of ["opencode", "vscode", "windsurf", "cline", "roo", "claude-desktop"]) {
      const cap = discoverHarnessCapabilities(noHook, { home });
      assert.equal(cap.hook_version, undefined, `${noHook} must NOT advertise hook_version`);
    }

    // 3. Accurate capability flags from harnesses.json
    const claudeCap = discoverHarnessCapabilities("claude-code", { home });
    assert.equal(claudeCap.harness_id, "claude");
    assert.equal(claudeCap.supports_attachments, true);
    assert.equal(claudeCap.owns_session_lifecycle, false);
    assert.equal(claudeCap.is_remote_mcp_only, false);
    assert.equal(claudeCap.supports_remote_launch, true);
    const claudePerms = claudeCap.modes.find((m) => m.id === "permissions").option_details;
    assert.equal(claudePerms.find((o) => o.id === "auto").is_unrestricted, true);
    assert.equal(claudePerms.find((o) => o.id === "default").is_unrestricted, false);

    const codexCap = discoverHarnessCapabilities("codex", { home });
    assert.equal(codexCap.supports_attachments, true);
    const codexPerms = codexCap.modes.find((m) => m.id === "permissions").option_details;
    assert.equal(codexPerms.find((o) => o.id === "full-auto").is_unrestricted, true);
    assert.equal(codexPerms.find((o) => o.id === "on-request").is_unrestricted, false);

    const agCap = discoverHarnessCapabilities("antigravity", { home });
    assert.equal(agCap.supports_attachments, true);
    assert.equal(agCap.owns_session_lifecycle, true);
    assert.equal(agCap.plugins.find((p) => p.name === "internal-helper")?.internal_only, true);
    assert.equal(agCap.plugins.find((p) => p.name === "custom-skill")?.internal_only, undefined);

    const desktopCap = discoverHarnessCapabilities("claude-desktop", { home });
    assert.equal(desktopCap.supports_attachments, true);
    assert.equal(desktopCap.supports_remote_launch, false);
    assert.equal(desktopCap.supports_history_sync, false);
    assert.equal(desktopCap.is_remote_mcp_only, true);

    // 4. resolveHarnessConnection + syncHarnessHistory accept aliases
    writePrincipalKey(home, "grok-build", { url: DEFAULT_MCP_URL, key: "agt_gb_1" });
    const conn = resolveHarnessConnection("cursor", { home });
    assert.equal(conn?.harness, "grok-build");
    const syncRes = await syncHarnessHistory({
      harness: "cursor",
      home,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.harness, "grok-build");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("usage-analytics.mjs regressions: grok-build canonical key, Gemini CLI scanning, claude-desktop display name, and neutral unknown Cline model", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-usage-reg-"));
  const plat = "linux";
  try {
    const now = Date.parse("2026-12-26T15:00:00Z");

    // 1. Display names driven by harnesses.json
    assert.equal(HARNESS_DISPLAY_NAMES["grok-build"], "Grok Build");
    assert.equal(HARNESS_DISPLAY_NAMES.gemini, "Gemini CLI");
    assert.equal(HARNESS_DISPLAY_NAMES["claude-desktop"], "Claude Desktop");

    // 2. Subscriptions normalize cursor -> grok-build
    const subs = loadSubscriptions(home, { cursor: 20, "gemini-cli": 19 });
    assert.equal(subs.byHarness["grok-build"], 20);
    assert.equal(subs.byHarness.gemini, 19);
    assert.equal(subs.byHarness.cursor, undefined);

    // 3. Gemini CLI exact-token session + activity-only session
    const gemChats = join(home, ".gemini", "tmp", "proj-a", "chats");
    mkdirSync(gemChats, { recursive: true });
    writeFileSync(
      join(gemChats, "session-exact.json"),
      JSON.stringify({
        messages: [
          { type: "user", timestamp: "2026-12-26T10:00:00Z", content: "Check auth" },
          {
            type: "gemini",
            timestamp: "2026-12-26T10:00:25Z",
            model: "gemini-2.5-pro",
            tokens: { input: 500_000, cached: 400_000, output: 20_000, thoughts: 5_000 },
          },
        ],
      }),
    );

    // 4. Cline task with MISSING model name -> labeled "unknown" (NOT "claude-sonnet-4-6") with neutral pricing
    const clineDir = join(home, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks", "task-missing-model");
    mkdirSync(clineDir, { recursive: true });
    writeFileSync(
      join(clineDir, "ui_messages.json"),
      JSON.stringify([
        {
          ts: Date.parse("2026-12-26T12:00:00Z"),
          say: "api_req_started",
          text: JSON.stringify({ tokensIn: 100_000, tokensOut: 10_000 }),
        },
      ]),
    );

    // 5. Legacy persisted cursor record with harness:"cursor" migrates to "grok-build"
    const legacyCursorTranscript = join(home, ".cursor", "projects", "demo", "agent-transcripts", "legacy.jsonl");
    mkdirSync(dirname(legacyCursorTranscript), { recursive: true });
    writeFileSync(
      legacyCursorTranscript,
      JSON.stringify({ role: "assistant", timestamp: "2026-12-26T13:00:00Z", model: "grok-4", text: "Hi" }) + "\n",
    );
    mkdirSync(join(home, ".jynx"), { recursive: true });
    writeFileSync(
      usageAnalyticsPath(home),
      JSON.stringify({
        version: 1,
        files: {
          [legacyCursorTranscript]: {
            harness: "cursor",
            telemetryMode: "activity_only",
            ino: 0,
            size: 0,
            mtimeMs: 0,
            summary: { turns: 1, activeDurationMs: 0 },
            daily: {},
            models: {},
          },
        },
      }),
    );

    const report = collectUsageAnalytics({ home, plat, now, days: 30 });
    assert.ok(report.byHarness.gemini);
    assert.equal(report.byHarness.gemini.displayName, "Gemini CLI");
    assert.equal(report.byHarness.gemini.exactTokens, true);
    assert.equal(report.byHarness.gemini.inputTokens, 100_000);
    assert.equal(report.byHarness.gemini.cacheReadTokens, 400_000);
    assert.equal(report.byHarness.gemini.outputTokens, 20_000);
    assert.equal(report.byHarness.gemini.thinkingTokens, 5_000);

    assert.ok(report.byModel.unknown, "missing Cline model must be recorded under 'unknown'");
    assert.equal(report.byModel["claude-sonnet-4-6"], undefined);
    // Neutral pricing ($2/M input, $10/M output): 100k*2 + 10k*10 = $0.30 (NOT Sonnet's $0.45)
    assert.equal(estimateTokenCostUsd("unknown", { inputTokens: 100_000, outputTokens: 10_000 }), 0.3);
    assert.equal(report.byHarness.cline.costUsd, 0.3);

    assert.ok(report.byHarness["grok-build"]);
    assert.equal(report.byHarness.cursor, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("jynx-antigravity-sidecar.mjs [STOP] cancellation skips queued turns and writes canonical stop file", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-ag-stop-"));
  try {
    assert.equal(isStopCommandText("[STOP]"), true);
    assert.equal(isStopCommandText("[CANCEL] stop now"), true);
    assert.equal(isStopCommandText("please run tests"), false);

    // Queue cancellation skips pending tasks cleanly
    const q = createConversationQueue();
    const ran = [];
    let releaseFirst;
    const p1 = q.enqueue("id:conv-stop-1", async () => {
      ran.push("first");
      await new Promise((r) => {
        releaseFirst = r;
      });
    });
    const p2 = q.enqueue("id:conv-stop-1", async () => {
      ran.push("second-should-skip");
    });
    await new Promise((r) => setImmediate(r));

    const jynxCalls = [];
    const res = await handleStopCommand(
      { url: DEFAULT_MCP_URL, key: "agt_ag" },
      { id: "n-stop", session: "Billing Fix", session_id: "conv-stop-1", text: "[STOP]" },
      {
        home,
        convQueue: q,
        callJynxImpl: async (_conn, tool, args) => {
          jynxCalls.push({ tool, args });
          return {};
        },
      },
    );
    releaseFirst();
    await Promise.all([p1, p2]);

    assert.deepEqual(ran, ["first"]);
    assert.equal(res.stopped, true);
    assert.equal(res.convId, "conv-stop-1");
    const expectedStopPath = stopFilePath("conv-stop-1", join(home, ".jynx"));
    assert.equal(res.stopFileWritten, expectedStopPath);
    assert.equal(JSON.parse(readFileSync(expectedStopPath, "utf8")).stopped, true);
    assert.ok(jynxCalls.some((c) => c.tool === "status" && c.args.doing === ""));
    assert.ok(jynxCalls.some((c) => c.tool === "tell" && /Stopped Billing Fix/.test(c.args.spoken)));

    // Verify materializeSidecarNoteAttachments respects `home`, returns string[], and feeds buildVoicePrompt cleanly
    const attLines = await materializeSidecarNoteAttachments(
      {
        id: "note-att-1",
        attachments: [
          {
            filename: "screenshot.png",
            mime_type: "image/png",
            data: Buffer.from("fake-png-bytes").toString("base64"),
            caption: "Error dialog",
          },
        ],
      },
      null,
      { home },
    );
    assert.equal(Array.isArray(attLines), true);
    assert.equal(attLines.length, 1);
    const expectedAttPath = join(home, ".jynx", "attachments", "note-att-1", "screenshot.png");
    assert.equal(existsSync(expectedAttPath), true);
    assert.ok(attLines[0].includes(expectedAttPath));
    const voicePrompt = buildVoicePrompt("Fix this error", "Billing Fix", null, attLines);
    assert.match(voicePrompt, /Attached images\/files from user/);
    assert.ok(voicePrompt.includes(expectedAttPath));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("core/security.mjs redacts quoted and unquoted header secrets cleanly", () => {
  const quotedJson = `Using header "x-api-key": "super_secret_key_9999" and 'x-auth-token': 'tok_value_8888'`;
  const redacted = redactSecrets(quotedJson);
  assert.ok(!redacted.includes("super_secret_key_9999"), "quoted x-api-key value must be redacted");
  assert.ok(!redacted.includes("tok_value_8888"), "single-quoted x-auth-token value must be redacted");
  assert.equal(redactSecrets(redacted), redacted, "redaction must be idempotent");

  const unquoted = "Cookie: session=abcd1234567890";
  assert.equal(redactSecrets(unquoted), "Cookie: [REDACTED:HEADER_SECRET]");

  const turn = sanitizeTurnText(`Using header "x-api-key": "super_secret_key_9999"`);
  assert.ok(!turn.includes("super_secret_key_9999"), "sanitizeTurnText must redact quoted x-api-key");
});
