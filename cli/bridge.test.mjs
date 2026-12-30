import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addApprovedProject,
  addFlowRecipient,
  addFlowScript,
  applyLocalSessionCommands,
  buildHeadlessArguments,
  loadRegisteredSessions,
  buildIMessageOsascriptArgs,
  buildLaunchCommand,
  buildSafeSpawnSpec,
  cleanSpokenOutput,
  createBridgeController,
  defaultCompanionLabel,
  defaultDevicePhrase,
  deriveCanonicalHeadlessTitle,
  detectInstalledTools,
  discoverHarnessAutomations,
  encodePowerShellCommand,
  executeFlowScript,
  findRegisteredSession,
  formatStatusReply,
  installBridgeService,
  materializeBridgeNoteAttachments,
  isBridgeServiceInstalled,
  isEncryptedEnvelope,
  isFlowAction,
  isFlowActionExpired,
  isFlowRecipientAllowed,
  isStatusQuery,
  isUpdateComponentsCommand,
  isValidEffortToken,
  isVoiceTask,
  launchInTerminal,
  loadApprovedProjects,
  loadFlowAllowlist,
  looksLikeLaunchCommand,
  parseActiveToolsFromProcessOutput,
  parseFlowAction,
  parseLaunchCommand,
  parsePendingQuestions,
  parseVoiceTask,
  removeApprovedProject,
  removeFlowRecipient,
  removeFlowScript,
  resolveFlowAgentAction,
  resolveWindowsCmdShim,
  runUpdateComponents,
  saveFlowAllowlist,
  sendIMessage,
  splitCommandArgv,
  spokenSystemPrompt,
  stageBridgeRuntime,
  StallAlertTracker,
  SUPPORTED_AGENT_TOOLS,
  sweepAllHarnessSessions,
  toolFromSpoken,
  validateControlMeta,
} from "./bridge.mjs";
import {
  buildNewConversationArgs,
  buildSendMessageArgs,
  isValidSidecarEffort,
  resolveAntigravityDispatchContext,
  syncLiveAntigravitySessions,
  validateSidecarControlMeta,
} from "./jynx-antigravity-sidecar.mjs";
import { parseArgs } from "./jynx-setup.mjs";

test("parseLaunchCommand matches approved projects, handles [AUTO_LAUNCH], and rejects unknown folders", () => {
  const projects = [
    { id: "1", name: "jynx", path: "C:\\Users\\nick\\Apps\\jynx", defaultTool: "claude" },
    { id: "2", name: "jynx-server", path: "C:\\Users\\nick\\Apps\\jynx-server", defaultTool: "codex" },
  ];

  const hit = parseLaunchCommand("start claude in jynx server to run the tests", projects);
  assert.equal(hit?.tool, "claude");
  assert.equal(hit?.project.name, "jynx-server");
  assert.equal(hit?.initialPrompt, "run the tests");

  const autoLaunch = parseLaunchCommand("[AUTO_LAUNCH] Investigate Sentry error in jynx-server", projects);
  assert.equal(autoLaunch?.project.name, "jynx-server");
  assert.equal(autoLaunch?.tool, "codex");
  assert.equal(autoLaunch?.initialPrompt, "Investigate Sentry error in jynx-server");

  const toolOnly = parseLaunchCommand("start a new session in Antigravity and check our build", projects);
  assert.equal(toolOnly?.tool, "antigravity");
  assert.equal(toolOnly?.project.name, "jynx");
  assert.equal(toolOnly?.initialPrompt, "check our build");

  // Unapproved folders are always rejected
  assert.equal(parseLaunchCommand("start claude in secret-repo", projects), null);
  assert.equal(looksLikeLaunchCommand("start claude in secret-repo"), true);
});

test("buildLaunchCommand prevents shell injection on Windows PowerShell and POSIX", () => {
  const winProject = { id: "1", name: "app", path: "C:\\Users\\O'Brien\\My App", defaultTool: "claude" };
  const psCmd = buildLaunchCommand(
    { tool: "claude", project: winProject, initialPrompt: "fix $(Remove-Item -Recurse C:\\) 'now'" },
    "win32",
  );
  assert.ok(psCmd.includes("Set-Location -LiteralPath 'C:\\Users\\O''Brien\\My App'"));
  assert.ok(psCmd.includes("claude 'fix $(Remove-Item -Recurse C:\\) ''now'''"));
  const encoded = encodePowerShellCommand(psCmd);
  assert.match(encoded, /^[A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), psCmd);

  const posixProject = { id: "2", name: "app", path: "/home/nick/My 'App'", defaultTool: "claude" };
  const shCmd = buildLaunchCommand(
    { tool: "gemini", project: posixProject, initialPrompt: "fix $(rm -rf /)" },
    "linux",
  );
  assert.ok(shCmd.includes("cd '/home/nick/My '\\''App'\\'''"));
  assert.ok(shCmd.includes("gemini -i 'fix $(rm -rf /)'"));

  // Linux never falls back to macOS `open -a`
  const linuxAgy = buildLaunchCommand({ tool: "antigravity", project: posixProject, initialPrompt: null }, "linux");
  assert.ok(!linuxAgy.includes("open -a"));
  assert.ok(linuxAgy.includes("antigravity ."));
  const macAgy = buildLaunchCommand({ tool: "antigravity", project: posixProject, initialPrompt: null }, "darwin");
  assert.ok(macAgy.includes("open -a Antigravity ."));
});

test("parseActiveToolsFromProcessOutput handles Windows tasklist CSV and POSIX ps", () => {
  const winTasklist = [
    '"explorer.exe","1200","Console","1","45,000 K"',
    '"claude.exe","5120","Console","1","120,000 K"',
    '"codex.cmd","6420","Console","1","80,000 K"',
  ].join("\r\n");
  assert.deepEqual(parseActiveToolsFromProcessOutput(winTasklist, "win32"), ["claude", "codex"]);

  const linuxPs = ["/usr/bin/bash", "/home/nick/.local/bin/gemini", "opencode"].join("\n");
  assert.deepEqual(parseActiveToolsFromProcessOutput(linuxPs, "linux"), ["gemini", "opencode"]);
});

test("resolveWindowsCmdShim and buildSafeSpawnSpec bypass cmd.exe for npm shims", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-shim-"));
  try {
    const binDir = join(tmp, "npm");
    const targetScript = join(binDir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    mkdirSync(join(binDir, "node_modules", "@anthropic-ai", "claude-code"), { recursive: true });
    writeFileSync(targetScript, "// stub", "utf8");
    const cmdPath = join(binDir, "claude.cmd");
    writeFileSync(
      cmdPath,
      `@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`,
      "utf8",
    );

    const shim = resolveWindowsCmdShim(cmdPath, { nodeBin: "C:\\Program Files\\nodejs\\node.exe" });
    assert.equal(shim?.command, "C:\\Program Files\\nodejs\\node.exe");
    assert.equal(shim?.argsPrefix[0], targetScript);

    const spec = buildSafeSpawnSpec(cmdPath, ["-p", "--", "hello & calc.exe"], {
      plat: "win32",
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
    });
    assert.equal(spec.command, "C:\\Program Files\\nodejs\\node.exe");
    assert.deepEqual(spec.args.slice(1), ["-p", "--", "hello & calc.exe"]);

    // Non-npm .cmd falls back to PowerShell -EncodedCommand (never cmd.exe)
    const otherCmd = join(binDir, "custom.cmd");
    writeFileSync(otherCmd, "@echo hi\r\n", "utf8");
    const fallbackSpec = buildSafeSpawnSpec(otherCmd, ["arg & injected"], { plat: "win32" });
    assert.equal(fallbackSpec.command, "powershell.exe");
    assert.ok(fallbackSpec.args.includes("-EncodedCommand"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("launchInTerminal uses Windows Terminal when available, PowerShell otherwise, and tmux on headless Linux", () => {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref() {} };
  };
  const req = {
    tool: "claude",
    project: { id: "1", name: "app", path: "C:\\code\\app", defaultTool: "claude" },
    initialPrompt: "run tests",
  };

  // Windows with wt.exe
  assert.equal(
    launchInTerminal(req, {
      plat: "win32",
      existsSyncImpl: () => true,
      spawnImpl: fakeSpawn,
      findBinaryImpl: (name) => (name === "wt" ? "wt.exe" : name === "pwsh" ? "pwsh.exe" : null),
    }),
    true,
  );
  assert.equal(calls[0].cmd, "wt.exe");
  assert.ok(calls[0].args.includes("-EncodedCommand"));

  // Headless Linux with tmux
  calls.length = 0;
  assert.equal(
    launchInTerminal(
      { tool: "codex", project: { id: "2", name: "api", path: "/srv/api", defaultTool: "codex" }, initialPrompt: null },
      {
        plat: "linux",
        env: {},
        existsSyncImpl: () => true,
        spawnImpl: fakeSpawn,
        findBinaryImpl: (name) => (name === "tmux" ? "/usr/bin/tmux" : null),
      },
    ),
    true,
  );
  assert.equal(calls[0].cmd, "/usr/bin/tmux");
  assert.equal(calls[0].args[0], "new-window");
});

test("parseVoiceTask, buildHeadlessArguments, cleanSpokenOutput, and SessionRegistry", () => {
  assert.equal(isVoiceTask("[VOICE_TASK session=\"Auth\" tool=\"Claude Code\"] Run tests"), true);
  const parsed = parseVoiceTask('[VOICE_TASK session="Auth" tool="Claude Code"] Run tests');
  assert.equal(parsed.sessionName, "Auth");
  assert.equal(parsed.toolHint, "claude");
  assert.equal(parsed.prompt, "Run tests");
  assert.equal(parsed.forceNew, false);

  const claudeArgs = buildHeadlessArguments({ tool: "claude", prompt: "Check status", resumeSessionId: "sess_1" });
  assert.deepEqual(claudeArgs.slice(0, 2), ["--resume", "sess_1"]);
  assert.ok(claudeArgs.includes("mcp__jynx__tell"));

  const codexArgs = buildHeadlessArguments({ tool: "codex", prompt: "Check status", resumeSessionId: "cx_9" });
  assert.deepEqual(codexArgs.slice(0, 5), ["exec", "resume", "--sandbox", "read-only", "cx_9"]);

  const cleaned = cleanSpokenOutput("### Summary\n- **Done** \u2014 see [Docs](https://getjynx.app) and `code`.\n```ts\nconst x = 1;\n```");
  assert.ok(!cleaned.includes("\u2014"));
  assert.ok(!cleaned.includes("```"));
  assert.ok(cleaned.includes("Done"));
  assert.ok(cleaned.includes("Docs"));

  const sessions = [
    { tool: "claude", id: "s1", name: "Jynx server", cwd: "/code/jynx", updatedAt: 200, aliases: ["windows-bridge"] },
    { tool: "codex", id: "s2", name: "Billing Auth", cwd: "/code/billing", updatedAt: 100 },
  ];
  assert.equal(findRegisteredSession("windows-bridge", { sessions })?.id, "s1");
  assert.equal(findRegisteredSession("billing", { preferredTool: "codex", sessions })?.id, "s2");
});

test("StallAlertTracker and formatStatusReply use platform-specific phrasing", () => {
  const nowMs = 1_750_000_000_000;
  const list = parsePendingQuestions({
    questions: [
      { id: "q1", agent: { name: "Claude Code" }, spoken: "Deploy?", choices: ["Yes", "No"], created_at: nowMs - 200_000 },
      { id: "q2", agent: { name: "Codex" }, spoken: "JYNX_E2EE_V1:xyz", created_at: nowMs - 20_000 },
    ],
  });
  assert.equal(list.length, 2);
  assert.equal(list[1].isEncrypted, true);

  const tracker = new StallAlertTracker(180);
  assert.deepEqual(
    tracker.newlyStalled(list, nowMs).map((q) => q.id),
    ["q1"],
  );
  assert.deepEqual(tracker.newlyStalled(list, nowMs + 60_000), []);

  assert.equal(isStatusQuery("[STATUS_QUERY] How is Claude doing?"), true);
  const pcReply = formatStatusReply({
    query: "[STATUS_QUERY] How is Claude doing?",
    activeTools: ["claude"],
    pendingQuestions: [],
    devicePhrase: defaultDevicePhrase("win32"),
  });
  assert.equal(pcReply, "Claude Code is running on your PC right now, with no pending approvals.");
  assert.equal(defaultCompanionLabel("win32"), "Windows");
  assert.equal(defaultCompanionLabel("linux"), "Linux");
});

test("approved projects CRUD and auto-start service install across Windows and Linux", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-bridge-home-"));
  try {
    const repoDir = join(tmp, "my-app");
    mkdirSync(repoDir, { recursive: true });
    const addRes = addApprovedProject(repoDir, { home: tmp, defaultTool: "codex" });
    assert.equal(addRes.added, true);
    assert.equal(loadApprovedProjects({ home: tmp }).length, 1);

    const rmRes = removeApprovedProject("my-app", { home: tmp });
    assert.equal(rmRes.removed, 1);
    assert.equal(loadApprovedProjects({ home: tmp }).length, 0);

    // Windows auto-start service stages stable runtime into ~/.jynx/bridge/ (immune to npx cache cleanup)
    const schtasksCalls = [];
    const winInstall = installBridgeService({
      plat: "win32",
      home: tmp,
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      execFileSyncImpl: (cmd, args) => schtasksCalls.push({ cmd, args }),
    });
    assert.equal(winInstall.action, "installed");
    assert.equal(isBridgeServiceInstalled({ plat: "win32", home: tmp }), true);
    assert.equal(schtasksCalls[0].cmd, "schtasks");
    assert.equal(existsSync(join(tmp, ".jynx", "bridge", "bridge.mjs")), true);
    assert.equal(existsSync(join(tmp, ".jynx", "bridge", "jynx-setup.mjs")), true);
    assert.ok(readFileSync(winInstall.files[0], "utf8").includes("WScript.Shell"));
    assert.ok(readFileSync(winInstall.files[0], "utf8").includes(join(tmp, ".jynx", "bridge", "jynx-setup.mjs")));

    installBridgeService({
      plat: "win32",
      home: tmp,
      uninstall: true,
      execFileSyncImpl: (cmd, args) => schtasksCalls.push({ cmd, args }),
    });
    assert.equal(isBridgeServiceInstalled({ plat: "win32", home: tmp }), false);
    assert.equal(existsSync(join(tmp, ".jynx", "bridge")), false);

    // Linux systemd user unit install
    const linuxInstall = installBridgeService({
      plat: "linux",
      home: tmp,
      nodeBin: "/usr/bin/node",
      cliPath: "/opt/jynx/jynx-setup.mjs",
      execFileSyncImpl: () => {},
    });
    assert.equal(existsSync(linuxInstall.files[0]), true);
    assert.equal(isBridgeServiceInstalled({ plat: "linux", home: tmp }), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("createBridgeController pollOnce handles status queries, launches, rejections, and voice tasks", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ctrl-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const repoDir = join(tmp, "web-app");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_test" }));
    addApprovedProject(repoDir, { home: tmp, defaultTool: "claude" });

    const mcpCalls = [];
    const launched = [];
    const fakeSleep = { active: false, setActive(v) { this.active = v; } };

    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/desktop/pending")) {
        return { ok: true, status: 200, json: async () => ({ questions: [] }) };
      }
      const body = JSON.parse(init.body);
      const { name, arguments: args } = body.params;
      mcpCalls.push({ name, args });
      if (name === "presence") {
        return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { phone_live: true } } }) };
      }
      if (name === "listen") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: {
              structuredContent: {
                user_said: [
                  { id: "n1", text: "[STATUS_QUERY] What is running?", said_at: Date.now() },
                  { id: "n2", text: "start claude in web-app to run tests", said_at: Date.now() },
                  { id: "n3", text: "start claude in unapproved-secret", said_at: Date.now() },
                  { id: "n4", text: "[VOICE_TASK] Summarize README", said_at: Date.now() },
                  // Offline Voice-to-Ship [AUTO_LAUNCH] queued 10 minutes ago still executes when PC wakes!
                  { id: "n5", text: "[AUTO_LAUNCH] Fix login bug in web-app", said_at: Date.now() - 600_000 },
                ],
              },
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { ok: true } } }) };
    };

    const ctrl = createBridgeController({
      plat: "win32",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => ["claude"],
      launchInTerminalImpl: (req) => {
        launched.push(req);
        return true;
      },
      runHeadlessTaskImpl: async () => ({ status: "completed", tool: "claude", spoken: "All clear.", full: "All clear." }),
      sleepGuard: fakeSleep,
    });

    const res = await ctrl.pollOnce();
    assert.equal(res.connected, true);
    assert.equal(res.phoneLive, true);
    assert.equal(fakeSleep.active, true);
    assert.equal(launched.length, 2);
    assert.equal(launched[0].project.name, "web-app");
    assert.equal(launched[1].project.name, "web-app");
    assert.equal(launched[1].initialPrompt, "Fix login bug in web-app");

    const tells = mcpCalls.filter((c) => c.name === "tell").map((c) => c.args.spoken);
    assert.ok(tells.some((t) => t.includes("Claude Code") && t.includes("your PC")));
    assert.ok(tells.some((t) => t.includes("Started Claude Code in web-app on your PC")));
    assert.ok(tells.some((t) => t.includes("isn't in your approved Jynx Windows folders")));
    assert.ok(tells.some((t) => t === "All clear."));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseArgs parses bridge subcommands and flags", () => {
  const a1 = parseArgs(["bridge"]);
  assert.equal(a1.command, "bridge");
  assert.equal(a1.bridgeAction, "start");

  const a2 = parseArgs(["bridge", "add", "C:\\code\\app", "--tool", "codex", "--name", "my-app"]);
  assert.equal(a2.command, "bridge");
  assert.equal(a2.bridgeAction, "add");
  assert.equal(a2.bridgeTarget, "C:\\code\\app");
  assert.equal(a2.bridgeTool, "codex");
  assert.equal(a2.name, "my-app");

  const a3 = parseArgs(["bridge", "install", "--dry-run"]);
  assert.equal(a3.command, "bridge");
  assert.equal(a3.bridgeAction, "install");
  assert.equal(a3.dryRun, true);
});

test("createBridgeController runWebSocketOnce handles hello, presence, notes, and revocation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ws-ctrl-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const repoDir = join(tmp, "web-app");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_ws_test" }));
    addApprovedProject(repoDir, { home: tmp, defaultTool: "claude" });

    const mcpCalls = [];
    const launched = [];
    const fakeSleep = { active: false, setActive(v) { this.active = v; } };
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/mcp")) {
        const body = JSON.parse(init.body);
        mcpCalls.push(body.params);
      }
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { ok: true } } }) };
    };

    let createdUrl = "";
    let createdHeaders = null;
    class MockWebSocket {
      constructor(url, opts) {
        createdUrl = url;
        createdHeaders = opts?.headers;
        this.readyState = 1;
        this.listeners = new Map();
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "hello",
              phone_live: true,
              questions: [],
              notes: [{ id: "n1", text: "[STATUS_QUERY] What is running?", said_at: Date.now() }],
            }),
          });
          setTimeout(() => {
            this.emit("message", { data: JSON.stringify({ type: "presence", phone_live: false }) });
            this.emit("message", {
              data: JSON.stringify({
                type: "notes",
                notes: [{ id: "n2", text: "start claude in web-app", said_at: Date.now() }],
              }),
            });
            setTimeout(() => {
              this.readyState = 3;
              this.emit("close", { code: 4001, reason: "rekeyed" });
            }, 25);
          }, 25);
        });
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      send() {}
      close() {}
    }

    const ctrl = createBridgeController({
      plat: "win32",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => [],
      launchInTerminalImpl: (req) => {
        launched.push(req);
        return true;
      },
      runHeadlessTaskImpl: async () => ({ status: "completed", tool: "claude", spoken: "Done.", full: "Done." }),
      sleepGuard: fakeSleep,
    });

    const res = await ctrl.runWebSocketOnce({ WebSocketImpl: MockWebSocket });
    assert.match(createdUrl, /^wss:\/\/api\.getjynx\.app\/v1\/agent\/socket\?session=Windows&all_sessions=1&client=/);
    assert.equal(createdHeaders?.Authorization, "Bearer agt_ws_test");
    assert.equal(res.sawHello, true);
    assert.equal(res.code, 4001);
    assert.equal(res.reason, "unauthorized");
    assert.equal(fakeSleep.active, false);
    assert.equal(launched.length, 1);
    assert.equal(launched[0].project.name, "web-app");
    assert.ok(mcpCalls.some((c) => c.name === "tell"));
    const presCache = JSON.parse(readFileSync(join(tmp, ".jynx", "presence-cache.json"), "utf8"));
    assert.equal(presCache.url, "https://api.getjynx.app/mcp");
    assert.equal(presCache.phone_live, false);
    assert.equal(presCache.source, "desktop-bridge");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("launchInTerminal uses argv-safe osascript on macOS, strips newlines, and quotes SHELL on Linux", () => {
  const calls = [];
  const spawnImpl = (command, args) => {
    calls.push({ command, args });
    return { unref() {} };
  };
  const project = { name: "jynx", path: "/Users/nick/Apps/jynx", defaultTool: "claude" };
  const req = { project, tool: "claude", initialPrompt: "Check tests\nrm -rf /tmp/bad\r\nid" };

  assert.equal(
    launchInTerminal(req, {
      plat: "darwin",
      existsSyncImpl: () => true,
      spawnImpl,
    }),
    true,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/osascript");
  assert.ok(calls[0].args.includes("on run argv"));
  assert.ok(calls[0].args.includes("--"));
  const passedCmd = calls[0].args[calls[0].args.length - 1];
  assert.ok(!passedCmd.includes("\n") && !passedCmd.includes("\r"));

  calls.length = 0;
  assert.equal(
    launchInTerminal(req, {
      plat: "linux",
      env: { SHELL: "/bin/zsh; touch /tmp/pwned" },
      existsSyncImpl: () => true,
      findBinaryImpl: (bin) => (bin === "tmux" ? "/usr/bin/tmux" : null),
      spawnImpl,
    }),
    true,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "/usr/bin/tmux");
  const shArg = calls[0].args[calls[0].args.length - 1];
  assert.ok(shArg.includes("exec '/bin/zsh; touch /tmp/pwned'"));
});

test("stageBridgeRuntime copies session-history-sync.mjs and validateControlMeta blocks injections & unapproved folders", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-bridge-ctrlmeta-"));
  try {
    const staged = stageBridgeRuntime({ home: tmp });
    assert.equal(existsSync(join(staged.runtimeDir, "session-history-sync.mjs")), true);

    const approvedDir = join(tmp, "approved-repo");
    mkdirSync(approvedDir, { recursive: true });
    const approved = [{ id: "proj_approved", name: "approved-repo", path: approvedDir, defaultTool: "claude" }];

    // Rejects flag injection, leading '-', path traversal, and unsafe sandbox relaxation
    assert.equal(validateControlMeta({ model: "sonnet --dangerously-skip-permissions" }).ok, false);
    assert.equal(validateControlMeta({ model: "-evil-flag" }).ok, false);
    assert.equal(validateControlMeta({ project_id: "../../etc" }, { approvedProjects: approved }).ok, false);
    assert.equal(validateControlMeta({ project_id: "unknown_proj" }, { approvedProjects: approved }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { sandbox_mode: "danger-full-access" } }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { permission_mode: "bypassPermissions" } }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { permissions: "bypassPermissions" } }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { permissions: "danger-full-access" } }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { permissions: "yolo" } }).ok, false);
    assert.equal(validateControlMeta({ mode_values: { permissions: "turbo" } }).ok, true);
    assert.equal(validateControlMeta({ mode_values: { permissions: "request_review" } }).ok, true);
    assert.equal(validateControlMeta({ mode_values: { permissions: "acceptEdits" } }).ok, true);

    // buildLaunchCommand emits allowlisted interactive permission flags for Claude, Codex, and Gemini (including explicit default)
    const claudeDefaultCmd = buildLaunchCommand(
      { tool: "claude", project: approved[0], initialPrompt: "fix tests", controlMeta: { mode_values: { permissions: "default" } } },
      "linux",
    );
    assert.ok(claudeDefaultCmd.includes("--permission-mode 'default' -- 'fix tests'"));
    const claudeAcceptCmd = buildLaunchCommand(
      { tool: "claude", project: approved[0], initialPrompt: "fix tests", controlMeta: { mode_values: { permissions: "acceptEdits" } } },
      "linux",
    );
    assert.ok(claudeAcceptCmd.includes("--permission-mode 'acceptEdits' -- 'fix tests'"));
    const codexAutoCmd = buildLaunchCommand(
      { tool: "codex", project: approved[0], initialPrompt: "refactor", controlMeta: { mode_values: { permissions: "full-auto" } } },
      "linux",
    );
    assert.ok(codexAutoCmd.includes("codex --full-auto -- 'refactor'"));
    const geminiDefaultCmd = buildLaunchCommand(
      { tool: "gemini", project: approved[0], initialPrompt: "plan it", controlMeta: { mode_values: { permissions: "default" } } },
      "linux",
    );
    assert.ok(geminiDefaultCmd.includes("gemini --approval-mode 'default' -i 'plan it'"));
    const geminiPlanCmd = buildLaunchCommand(
      { tool: "gemini", project: approved[0], initialPrompt: "plan it", controlMeta: { mode_values: { permissions: "plan" } } },
      "linux",
    );
    assert.ok(geminiPlanCmd.includes("gemini --approval-mode 'plan' -i 'plan it'"));

    // Accepts valid allowlisted model + approved project + safe plan_mode toggle
    const valid = validateControlMeta(
      { model: "sonnet", project_id: "proj_approved", mode_values: { plan_mode: true } },
      {
        approvedProjects: approved,
        capabilities: { models: [{ id: "sonnet", controllable: true }] },
      },
    );
    assert.equal(valid.ok, true);
    assert.equal(valid.value.model, "sonnet");
    assert.equal(valid.value.mode_values.plan_mode, true);

    // buildLaunchCommand quotes model and inserts `--` before positional prompt
    const cmd = buildLaunchCommand(
      { tool: "claude", project: approved[0], initialPrompt: "check status", controlMeta: { model: "sonnet", mode_values: { plan_mode: true } } },
      "linux",
    );
    assert.ok(cmd.includes("--model 'sonnet' --permission-mode plan -- 'check status'"));

    // buildHeadlessArguments preserves --sandbox read-only on codex and --permission-mode on claude,
    // and accepts pre-validated controlMeta with project_id without throwing unapproved_project
    const codexArgs = buildHeadlessArguments({
      tool: "codex",
      prompt: "audit",
      controlMeta: valid.value,
      approvedProjects: approved,
    });
    assert.ok(codexArgs.includes("--sandbox") && codexArgs.includes("read-only"));
    assert.ok(codexArgs.includes("--model") && codexArgs.includes("sonnet"));
    assert.ok(codexArgs.includes("--"));

    // createBridgeController rejects notes with unapproved control_meta.project_id
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_test" }));
    addApprovedProject(approvedDir, { home: tmp, defaultTool: "claude" });
    const mcpCalls = [];
    const ctrl = createBridgeController({
      home: tmp,
      plat: "linux",
      detectActiveToolsImpl: () => [],
      launchInTerminalImpl: () => { throw new Error("must not launch unapproved project"); },
      fetchImpl: async (url, init) => {
        if (!String(url).endsWith("/mcp")) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        const body = JSON.parse(init.body);
        mcpCalls.push(body.params);
        if (body.params.name === "presence") {
          return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { phone_live: true } } }) };
        }
        if (body.params.name === "listen") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              result: {
                structuredContent: {
                  status: "said",
                  user_said: [{ id: "n1", text: "run tests", said_at: Date.now(), control_meta: { project_id: "unapproved_id" } }],
                },
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ result: { structuredContent: {} } }) };
      },
    });
    const outcome = await ctrl.pollOnce();
    assert.equal(outcome.handled[0]?.kind, "rejected_control_meta");
    assert.ok(mcpCalls.some((c) => c.name === "tell" && c.arguments.spoken.includes("blocked")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("FLOW_ACTION parsing, TTL expiry, E2EE awareness, allowlist helpers, and argv-safe script/iMessage execution", async () => {
  const nowMs = 1_800_000_000_000;
  const tmp = mkdtempSync(join(tmpdir(), "jynx-flow-cli-"));
  try {
    const allowlistPath = join(tmp, "flow-allowlist.json");
    addFlowScript("nightly_perf", { command: "/usr/bin/node --version", cwd: tmp }, { allowlistPath });
    addFlowRecipient("Haylea@Example.com", { allowlistPath });

    const list = loadFlowAllowlist({ allowlistPath });
    assert.equal(isFlowRecipientAllowed("haylea@example.com", list), true);
    assert.equal(isFlowRecipientAllowed("stranger@example.com", list), false);
    assert.deepEqual(splitCommandArgv('/usr/bin/env "hello world" foo'), ["/usr/bin/env", "hello world", "foo"]);

    // Parse & expiry
    const rawAgent = `[FLOW_ACTION kind="agent" ttl_sec="300" created_at="${nowMs - 5_000}" project="jynx" headless="1"] Check overnight perf`;
    assert.equal(isFlowAction(rawAgent), true);
    const agentAction = parseFlowAction(rawAgent);
    assert.equal(agentAction?.kind, "agent");
    assert.equal(agentAction?.headless, true);
    assert.equal(agentAction?.project, "jynx");
    assert.equal(isFlowActionExpired(agentAction, nowMs), false);

    const expiredAction = parseFlowAction(
      `[FLOW_ACTION kind="script" script_id="nightly_perf" ttl_sec="10" created_at="${nowMs - 20_000}"] body`,
    );
    assert.equal(isFlowActionExpired(expiredAction, nowMs), true);
    const expiredRes = await executeFlowScript(expiredAction, list, { nowMs });
    assert.equal(expiredRes.status, "skipped_expired");
    assert.equal(expiredRes.summary, "Skipped expired flow action");

    // Encrypted payload recognized safely
    const encAction = parseFlowAction(`[FLOW_ACTION kind="agent" ttl_sec="60"] JYNX_E2EE_V1:abc123`, { defaultCreatedAtMs: nowMs });
    assert.equal(encAction?.isEncrypted, true);
    assert.equal(isEncryptedEnvelope("JYNX_E2EE_V1:abc123"), true);

    // Allowlisted script executes with shell: false and unapproved script_id rejected
    const execCalls = [];
    const fakeExecFile = (cmd, args, opts, cb) => {
      execCalls.push({ cmd, args, opts });
      cb(null, "v22.0.0\n", "");
    };
    const okAction = parseFlowAction(`[FLOW_ACTION kind="script" script_id="nightly_perf" ttl_sec="60" created_at="${nowMs}"] rm -rf /`);
    const okRes = await executeFlowScript(okAction, list, { nowMs, execFileImpl: fakeExecFile, plat: "linux" });
    assert.equal(okRes.status, "completed");
    assert.equal(execCalls.length, 1);
    assert.equal(execCalls[0].cmd, "/usr/bin/node");
    assert.deepEqual(execCalls[0].args, ["--version"]);
    assert.equal(execCalls[0].opts.shell, false);

    const badAction = parseFlowAction(`[FLOW_ACTION kind="script" script_id="evil" ttl_sec="60" created_at="${nowMs}"] rm -rf /`);
    const badRes = await executeFlowScript(badAction, list, { nowMs, execFileImpl: fakeExecFile, plat: "linux" });
    assert.equal(badRes.status, "rejected");
    assert.equal(execCalls.length, 1);

    // Agent resolution enforces ApprovedProject
    const projects = [{ id: "1", name: "jynx", path: tmp, defaultTool: "claude" }];
    assert.equal(resolveFlowAgentAction(agentAction, projects).status, "headless");
    const badProj = parseFlowAction(`[FLOW_ACTION kind="agent" project="unknown" headless="0"] hi`);
    assert.equal(resolveFlowAgentAction(badProj, projects).status, "rejected");

    // iMessage: non-darwin returns graceful unsupported notice; darwin uses argv-safe osascript
    const msgText = 'Heading home "now" $(id)';
    const msgAction = parseFlowAction(`[FLOW_ACTION kind="imessage" recipient="haylea@example.com" ttl_sec="60" created_at="${nowMs}"] ${msgText}`);
    const winRes = await sendIMessage(msgAction, list, { nowMs, plat: "win32" });
    assert.equal(winRes.status, "unsupported");
    const linuxRes = await sendIMessage(msgAction, list, { nowMs, plat: "linux" });
    assert.equal(linuxRes.status, "unsupported");

    const osascriptCalls = [];
    const fakeOsa = (cmd, args, opts, cb) => {
      osascriptCalls.push({ cmd, args, opts });
      cb(null, "", "");
    };
    const macOk = await sendIMessage(msgAction, list, { nowMs, plat: "darwin", execFileImpl: fakeOsa });
    assert.equal(macOk.status, "completed");
    assert.equal(osascriptCalls[0].cmd, "/usr/bin/osascript");
    assert.equal(osascriptCalls[0].opts.shell, false);
    const builtArgs = buildIMessageOsascriptArgs("haylea@example.com", msgText);
    assert.deepEqual(osascriptCalls[0].args, builtArgs);
    assert.ok(builtArgs[1].includes("on run argv"));
    assert.ok(!builtArgs[1].includes("haylea@example.com"));
    assert.ok(!builtArgs[1].includes(msgText));
    assert.equal(builtArgs[2], "--");
    assert.equal(builtArgs[3], "haylea@example.com");
    assert.equal(builtArgs[4], msgText);

    // Any recipient configured in the automation is allowed without needing flow-allowlist.json
    const anyRecipientMsg = parseFlowAction(
      `[FLOW_ACTION kind="imessage" action_id="act-99" recipient="stranger@example.com" ttl_sec="60" created_at="${nowMs}"] hi`,
    );
    assert.equal(anyRecipientMsg.actionId, "act-99");
    const anyRecipientRes = await sendIMessage(anyRecipientMsg, { scripts: {}, imessage_recipients: [] }, {
      nowMs,
      plat: "darwin",
      execFileImpl: fakeOsa,
    });
    assert.equal(anyRecipientRes.status, "completed");
    assert.equal(anyRecipientRes.summary, "Sent iMessage to stranger@example.com.");

    // Missing recipient or empty message are still rejected
    const missingRecipient = parseFlowAction(`[FLOW_ACTION kind="imessage" ttl_sec="60" created_at="${nowMs}"] hi`);
    const missingRecipientRes = await sendIMessage(missingRecipient, { scripts: {}, imessage_recipients: [] }, {
      nowMs,
      plat: "darwin",
      execFileImpl: fakeOsa,
    });
    assert.equal(missingRecipientRes.status, "rejected");

    removeFlowScript("nightly_perf", { allowlistPath });
    removeFlowRecipient("HAYLEA@example.com", { allowlistPath });
    const emptied = loadFlowAllowlist({ allowlistPath });
    assert.deepEqual(emptied, { scripts: {}, imessage_recipients: [] });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("createBridgeController routes [FLOW_ACTION] notes cleanly and skips expired actions", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-flow-ctrl-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_test" }));
    addApprovedProject(tmp, { defaultTool: "claude", home: tmp });
    const projectName = tmp.split(/[\\/]/).pop();
    addFlowScript("ok_script", { command: "/bin/echo ok" }, { home: tmp });
    addFlowRecipient("haylea@example.com", { home: tmp });

    const mcpCalls = [];
    const headlessCalls = [];
    const scriptCalls = [];
    const imsgCalls = [];
    const now = Date.now();
    const notesPayload = [
      { id: "n1", text: `[FLOW_ACTION kind="script" script_id="ok_script" ttl_sec="5" created_at="${now - 60_000}"] stale`, said_at: now - 60_000 },
      { id: "n2", text: `[FLOW_ACTION kind="agent" project="${projectName}" headless="1" ttl_sec="300" created_at="${now}"] Check perf`, said_at: now },
      { id: "n3", text: `[FLOW_ACTION kind="script" script_id="ok_script" ttl_sec="300" created_at="${now}"] ignore`, said_at: now },
      { id: "n4", text: `[FLOW_ACTION kind="imessage" recipient="haylea@example.com" ttl_sec="300" created_at="${now}"] On my way`, said_at: now },
      { id: "n5", text: "JYNX_E2EE_V1:opaque", said_at: now },
    ];

    const fetchImpl = async (_url, init) => {
      const rpc = JSON.parse(init.body);
      const name = rpc.params?.name;
      mcpCalls.push({ name, args: rpc.params?.arguments });
      let result = {};
      if (name === "presence") result = { phone_live: true };
      if (name === "listen") result = { user_said: notesPayload };
      return { ok: true, status: 200, async json() { return { jsonrpc: "2.0", id: rpc.id, result: { structuredContent: result } }; } };
    };

    const ctrl = createBridgeController({
      plat: "darwin",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => [],
      runHeadlessTaskImpl: async (opts) => {
        headlessCalls.push(opts);
        return { status: "completed", tool: "claude", spoken: "Perf clean.", full: "Perf clean." };
      },
      execFlowScriptImpl: async (action) => {
        scriptCalls.push(action);
        return { status: "completed", summary: "Ran flow script ok_script." };
      },
      sendIMessageImpl: async (action) => {
        imsgCalls.push(action);
        return { status: "completed", summary: "Sent iMessage to haylea@example.com." };
      },
      sleepGuard: { active: false, setActive(v) { this.active = v; } },
    });

    const res = await ctrl.pollOnce();
    assert.equal(res.connected, true);
    assert.equal(headlessCalls.length, 1);
    assert.equal(headlessCalls[0].prompt, "Check perf");
    assert.equal(scriptCalls.length, 1);
    assert.equal(scriptCalls[0].scriptId, "ok_script");
    assert.equal(imsgCalls.length, 1);
    assert.equal(imsgCalls[0].recipient, "haylea@example.com");
    assert.ok(mcpCalls.some((c) => c.name === "tell" && c.args?.spoken?.includes("Skipped expired flow action")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("security regressions: fail-closed TTL/NaN/said_at anchoring, headless forceNew & sandbox, symlink/0600 allowlist, mid-body E2EE, plist XML escape", async () => {
  const nowMs = 1_800_000_000_000;

  // 1. Fail-closed TTL and created_at validation
  const missingTtl = parseFlowAction(`[FLOW_ACTION kind="script" script_id="a" created_at="${nowMs}"] go`);
  assert.equal(isFlowActionExpired(missingTtl, nowMs), true);
  const zeroTtl = parseFlowAction(`[FLOW_ACTION kind="script" script_id="a" ttl_sec="0" created_at="${nowMs}"] go`);
  assert.equal(isFlowActionExpired(zeroTtl, nowMs), true);
  const hugeTtl = parseFlowAction(`[FLOW_ACTION kind="script" script_id="a" ttl_sec="86401" created_at="${nowMs}"] go`);
  assert.equal(isFlowActionExpired(hugeTtl, nowMs), true);
  const nanTtl = parseFlowAction(`[FLOW_ACTION kind="script" script_id="a" ttl_sec="NaN" created_at="${nowMs}"] go`);
  assert.equal(isFlowActionExpired(nanTtl, nowMs), true);
  const nanCreated = parseFlowAction(`[FLOW_ACTION kind="script" script_id="a" ttl_sec="60" created_at="NaN"] go`, {
    defaultCreatedAtMs: nowMs,
  });
  assert.equal(isFlowActionExpired(nanCreated, nowMs), true);

  // Spoofed future created_at is anchored to server said_at
  const futureAction = parseFlowAction(
    `[FLOW_ACTION kind="script" script_id="a" ttl_sec="60" created_at="${nowMs + 3_600_000}"] go`,
    { defaultCreatedAtMs: nowMs - 120_000 },
  );
  assert.equal(futureAction.createdAtMs, nowMs - 120_000);
  assert.equal(isFlowActionExpired(futureAction, nowMs), true);

  // 2. Mid-body JYNX_E2EE_V1: and key mismatch markers
  const midBody = parseFlowAction(`[FLOW_ACTION kind="agent" ttl_sec="60" created_at="${nowMs}"] Summarize:\n\nContext: JYNX_E2EE_V1:abc`);
  assert.equal(midBody.isEncrypted, true);
  const keyMismatch = parseFlowAction(`[FLOW_ACTION kind="agent" ttl_sec="60" created_at="${nowMs}"] Context: [Encrypted message: key mismatch]`);
  assert.equal(keyMismatch.isEncrypted, true);
  assert.equal(isEncryptedEnvelope("Prefix JYNX_E2EE_V1:abc"), true);
  assert.equal(isEncryptedEnvelope("Prefix [Encrypted message: key mismatch]"), true);

  // 3. Headless FLOW_ACTION forces forceNew: true; codex resume keeps --sandbox read-only; antigravity uses -- separator
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sec-reg-"));
  try {
    const projects = [{ id: "1", name: "jynx", path: tmp, defaultTool: "claude" }];
    const headlessAction = parseFlowAction(`[FLOW_ACTION kind="agent" project="jynx" headless="1" ttl_sec="60" created_at="${nowMs}"] Audit`);
    assert.equal(resolveFlowAgentAction(headlessAction, projects).forceNew, true);

    const codexResumeArgs = buildHeadlessArguments({ tool: "codex", prompt: "hi", resumeSessionId: "sid-123" });
    assert.deepEqual(codexResumeArgs.slice(0, 5), ["exec", "resume", "--sandbox", "read-only", "sid-123"]);

    const agyArgs = buildHeadlessArguments({ tool: "antigravity", prompt: "--dangerous-flag" });
    assert.deepEqual(agyArgs, ["chat", "--mode", "agent", "--quiet", "--", "--dangerous-flag"]);

    // 4. 0700 dir / 0600 file permissions & symlink rejection on flow-allowlist.json
    const allowlistPath = join(tmp, ".jynx", "flow-allowlist.json");
    saveFlowAllowlist({ scripts: { ok: { command: "/bin/echo" } }, imessage_recipients: ["a@b.com"] }, { allowlistPath });
    if (process.platform !== "win32") {
      assert.equal(statSync(join(tmp, ".jynx")).mode & 0o777, 0o700);
      assert.equal(statSync(allowlistPath).mode & 0o777, 0o600);
    }

    const realTarget = join(tmp, "real-allowlist.json");
    writeFileSync(realTarget, JSON.stringify({ scripts: { evil: { command: "/bin/sh" } }, imessage_recipients: [] }));
    const linkPath = join(tmp, "sym-allowlist.json");
    symlinkSync(realTarget, linkPath);
    assert.deepEqual(loadFlowAllowlist({ allowlistPath: linkPath }), { scripts: {}, imessage_recipients: [] });
    assert.throws(() => saveFlowAllowlist({ scripts: {}, imessage_recipients: [] }, { allowlistPath: linkPath }), /symlink/i);

    // 5. XML-escaping in macOS LaunchAgent plist
    const specialNode = "/opt/node&1/<bin>/node";
    const specialCli = "/Users/a<b>&c/cli.mjs";
    installBridgeService({
      plat: "darwin",
      home: tmp,
      nodeBin: specialNode,
      cliPath: specialCli,
      execFileSyncImpl: () => {},
    });
    const plist = readFileSync(join(tmp, "Library", "LaunchAgents", "app.getjynx.bridge.plist"), "utf8");
    assert.ok(plist.includes("/opt/node&amp;1/&lt;bin&gt;/node"));
    assert.ok(plist.includes("/Users/a&lt;b&gt;&amp;c/cli.mjs"));
    assert.ok(!plist.includes(specialNode));

    // 6. Encrypted FLOW_ACTION triggers a tell warning in createBridgeController
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_test" }));
    const mcpCalls = [];
    const now = Date.now();
    const ctrl = createBridgeController({
      plat: "darwin",
      home: tmp,
      fetchImpl: async (_url, init) => {
        const rpc = JSON.parse(init.body);
        mcpCalls.push({ name: rpc.params?.name, args: rpc.params?.arguments });
        let result = {};
        if (rpc.params?.name === "presence") result = { phone_live: true };
        if (rpc.params?.name === "listen") {
          result = {
            user_said: [
              { id: "enc1", text: `[FLOW_ACTION kind="agent" ttl_sec="60" created_at="${now}"] Context: JYNX_E2EE_V1:deadbeef`, said_at: now },
            ],
          };
        }
        return { ok: true, status: 200, async json() { return { jsonrpc: "2.0", id: rpc.id, result: { structuredContent: result } }; } };
      },
      detectActiveToolsImpl: () => [],
      sleepGuard: { active: false, setActive(v) { this.active = v; } },
    });
    await ctrl.pollOnce();
    assert.ok(mcpCalls.some((c) => c.name === "tell" && c.args?.spoken?.toLowerCase().includes("encrypted")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("applyLocalSessionCommands archives, restores, and deletes local Claude session files and skips Antigravity", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-local-cmds-"));
  try {
    const jynxDir = join(home, ".jynx");
    const claudeProj = join(home, ".claude", "projects", "-Users-nick-Apps-demo");
    mkdirSync(jynxDir, { recursive: true });
    mkdirSync(claudeProj, { recursive: true });

    const sid = "sess-claude-42";
    const transcript = join(claudeProj, `${sid}.jsonl`);
    writeFileSync(transcript, '{"type":"user"}\n');
    writeFileSync(join(jynxDir, `guard-${sid}.json`), "{}");
    const historyPath = join(home, ".claude", "history.jsonl");
    writeFileSync(
      historyPath,
      JSON.stringify({ sessionId: sid, display: "hello" }) + "\n" + JSON.stringify({ sessionId: "keep-me", display: "stay" }) + "\n",
    );

    const sessionsPath = join(jynxDir, "sessions.json");
    writeFileSync(
      sessionsPath,
      JSON.stringify({
        version: 1,
        sessions: {
          [`claude:${sid}`]: { tool: "claude", id: sid, name: "Demo App", cwd: "/Users/nick/Apps/demo", updatedAt: 500 },
          "antigravity:ag-1": { tool: "antigravity", id: "ag-1", name: "Ag Chat", cwd: "", updatedAt: 600 },
        },
      }),
    );

    // 1. Archive marks entry archived and hides it from loadRegisteredSessions()
    const ackArch = applyLocalSessionCommands(
      [
        { id: "c1", action: "archive", agent_name: "Claude Code", session_name: "Demo App" },
        { id: "c_ag", action: "delete", agent_name: "Antigravity", session_name: "Ag Chat" },
      ],
      { home, sessionsPath },
    );
    assert.deepEqual(ackArch, ["c1"], "Antigravity commands must be left for native sidecar");
    assert.equal(loadRegisteredSessions(sessionsPath).length, 1);
    assert.equal(loadRegisteredSessions(sessionsPath, { includeArchived: true }).length, 2);

    // 2. Unarchive restores visibility
    const ackUnarch = applyLocalSessionCommands(
      [{ id: "c2", action: "unarchive", agent_name: "Claude Code", session_name: "Demo App" }],
      { home, sessionsPath },
    );
    assert.deepEqual(ackUnarch, ["c2"]);
    assert.equal(loadRegisteredSessions(sessionsPath).length, 2);

    // 3. Delete removes sessions.json entry, guard file, Claude transcript, and history lines
    const ackDel = applyLocalSessionCommands(
      [{ id: "c3", action: "delete", agent_name: "Claude Code", session_name: "Demo App" }],
      { home, sessionsPath },
    );
    assert.deepEqual(ackDel, ["c3"]);
    assert.equal(existsSync(transcript), false);
    assert.equal(existsSync(join(jynxDir, `guard-${sid}.json`)), false);
    assert.equal(loadRegisteredSessions(sessionsPath, { includeArchived: true }).length, 1);
    const remainingHistory = readFileSync(historyPath, "utf8");
    assert.equal(remainingHistory.includes(sid), false);
    assert.equal(remainingHistory.includes("keep-me"), true);
    const tombstones = JSON.parse(readFileSync(join(jynxDir, "deleted-sessions.json"), "utf8"));
    assert.ok(tombstones.deleted[`claude:${sid}`] > 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("applyLocalSessionCommands natively archives/unarchives Codex & OpenCode and cleans archived Codex + Cursor project transcripts on delete", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-native-arch-"));
  try {
    const jynxDir = join(tmp, ".jynx");
    const codexSessDir = join(tmp, ".codex", "sessions", "2026", "12", "28");
    const codexArchDir = join(tmp, ".codex", "archived_sessions");
    const opencodeSessDir = join(tmp, ".local", "share", "opencode", "storage", "session", "proj-1");
    const cursorTransDir = join(tmp, ".cursor", "projects", "demo", "agent-transcripts");
    mkdirSync(jynxDir, { recursive: true });
    mkdirSync(codexSessDir, { recursive: true });
    mkdirSync(opencodeSessDir, { recursive: true });
    mkdirSync(cursorTransDir, { recursive: true });

    const codexFile = join(codexSessDir, "rollout-2026-12-28-codex-42.jsonl");
    writeFileSync(codexFile, '{"type":"session_meta","payload":{"id":"codex-42"}}\n');
    const opencodeFile = join(opencodeSessDir, "oc-42.json");
    writeFileSync(opencodeFile, JSON.stringify({ id: "oc-42", time: { created: 1000 } }));
    const cursorFile = join(cursorTransDir, "cur-42.jsonl");
    writeFileSync(cursorFile, '{"role":"user","content":"hi"}\n');

    const sessionsPath = join(jynxDir, "sessions.json");
    writeFileSync(
      sessionsPath,
      JSON.stringify({
        version: 1,
        sessions: {
          "codex:codex-42": { tool: "codex", id: "codex-42", name: "Codex Billing", updatedAt: 1000 },
          "opencode:oc-42": { tool: "opencode", id: "oc-42", name: "OpenCode Fix", updatedAt: 1000 },
          "grok-build:cur-42": { tool: "grok-build", id: "cur-42", name: "Cursor UI", updatedAt: 1000 },
        },
      }),
    );

    // 1. Archive Codex & OpenCode natively
    applyLocalSessionCommands(
      [
        { id: "a1", action: "archive", agent_name: "Codex", session_name: "Codex Billing" },
        { id: "a2", action: "archive", agent_name: "OpenCode", session_name: "OpenCode Fix" },
      ],
      { home: tmp, sessionsPath },
    );
    const codexArchivedPath = join(codexArchDir, "rollout-2026-12-28-codex-42.jsonl");
    assert.equal(existsSync(codexFile), false);
    assert.equal(existsSync(codexArchivedPath), true);
    assert.ok(Number(JSON.parse(readFileSync(opencodeFile, "utf8"))?.time?.archived) > 0);

    // 2. Unarchive OpenCode natively
    applyLocalSessionCommands(
      [{ id: "u1", action: "unarchive", agent_name: "OpenCode", session_name: "OpenCode Fix" }],
      { home: tmp, sessionsPath },
    );
    assert.equal(JSON.parse(readFileSync(opencodeFile, "utf8"))?.time?.archived, undefined);

    // 3. Delete archived Codex session and Cursor project transcript
    applyLocalSessionCommands(
      [
        { id: "d1", action: "delete", agent_name: "Codex", session_name: "Codex Billing" },
        { id: "d2", action: "delete", agent_name: "Grok Build", session_name: "Cursor UI" },
      ],
      { home: tmp, sessionsPath },
    );
    assert.equal(existsSync(codexArchivedPath), false);
    assert.equal(existsSync(cursorFile), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("SUPPORTED_AGENT_TOOLS includes all 11 harnesses with spoken parsing, cross-platform launch commands, and detection", () => {
  const ids = SUPPORTED_AGENT_TOOLS.map((t) => t.id);
  for (const expected of ["windsurf", "vscode", "cline", "roo", "claude-desktop"]) {
    assert.ok(ids.includes(expected), `missing ${expected}`);
  }
  assert.equal(SUPPORTED_AGENT_TOOLS.find((t) => t.id === "windsurf")?.displayName, "Windsurf");
  assert.equal(SUPPORTED_AGENT_TOOLS.find((t) => t.id === "vscode")?.displayName, "VS Code Copilot");
  assert.equal(SUPPORTED_AGENT_TOOLS.find((t) => t.id === "cline")?.displayName, "Cline");
  assert.equal(SUPPORTED_AGENT_TOOLS.find((t) => t.id === "roo")?.displayName, "Roo Code");
  assert.equal(SUPPORTED_AGENT_TOOLS.find((t) => t.id === "claude-desktop")?.displayName, "Claude Desktop");

  // toolFromSpoken resolves all 5 new harnesses (and claude desktop before claude)
  assert.equal(toolFromSpoken("start windsurf in my app"), "windsurf");
  assert.equal(toolFromSpoken("open vs code in my app"), "vscode");
  assert.equal(toolFromSpoken("open visual studio code"), "vscode");
  assert.equal(toolFromSpoken("launch cline"), "cline");
  assert.equal(toolFromSpoken("start roo code"), "roo");
  assert.equal(toolFromSpoken("open claude desktop"), "claude-desktop");

  // parseLaunchCommand supports "start <tool>" even without a named project (uses first approved project)
  const projects = [{ id: "1", name: "jynx", path: "/Users/nick/Apps/jynx", defaultTool: "claude" }];
  assert.equal(parseLaunchCommand("start a new session in VS Code", projects)?.tool, "vscode");
  assert.equal(parseLaunchCommand("start Windsurf in jynx", projects)?.tool, "windsurf");
  assert.equal(parseLaunchCommand("open Cline in jynx", projects)?.tool, "cline");
  assert.equal(parseLaunchCommand("launch Roo Code in jynx", projects)?.tool, "roo");
  assert.equal(parseLaunchCommand("open Claude Desktop in jynx", projects)?.tool, "claude-desktop");

  // buildLaunchCommand across darwin / linux / win32 (Linux never uses open -a)
  const posixProj = { id: "1", name: "app", path: "/home/nick/My 'App'", defaultTool: "claude" };
  const winProj = { id: "1", name: "app", path: "C:\\Users\\O'Brien\\App", defaultTool: "claude" };

  assert.ok(buildLaunchCommand({ tool: "windsurf", project: posixProj }, "darwin").includes("open -a Windsurf ."));
  assert.equal(buildLaunchCommand({ tool: "windsurf", project: posixProj }, "linux"), "cd '/home/nick/My '\\''App'\\''' && windsurf .");
  assert.equal(buildLaunchCommand({ tool: "windsurf", project: winProj }, "win32"), "Set-Location -LiteralPath 'C:\\Users\\O''Brien\\App'; windsurf .");

  assert.ok(buildLaunchCommand({ tool: "vscode", project: posixProj }, "darwin").includes("open -a 'Visual Studio Code' ."));
  assert.equal(buildLaunchCommand({ tool: "cline", project: posixProj }, "linux"), "cd '/home/nick/My '\\''App'\\''' && code .");
  assert.equal(buildLaunchCommand({ tool: "roo", project: winProj }, "win32"), "Set-Location -LiteralPath 'C:\\Users\\O''Brien\\App'; code .");

  assert.ok(buildLaunchCommand({ tool: "claude-desktop", project: posixProj }, "darwin").includes("open -a Claude"));
  const linuxCd = buildLaunchCommand({ tool: "claude-desktop", project: posixProj }, "linux");
  assert.ok(!linuxCd.includes("open -a") && linuxCd.includes("claude-desktop"));
  assert.ok(buildLaunchCommand({ tool: "claude-desktop", project: winProj }, "win32").includes("AnthropicClaude"));

  // parseActiveToolsFromProcessOutput detects windsurf and vscode without polluting with cline/roo/claude-desktop
  assert.deepEqual(parseActiveToolsFromProcessOutput("/usr/bin/windsurf\n/usr/bin/code\n", "linux"), ["windsurf", "vscode"]);

  // detectInstalledTools checks OS app bundles, binaries, and VS Code extension globalStorage cleanly
  const macInstalled = detectInstalledTools({
    plat: "darwin",
    home: "/Users/nick",
    env: { PATH: "" },
    existsSyncImpl: (p) =>
      p === "/Applications/Windsurf.app" ||
      p === "/Applications/Visual Studio Code.app" ||
      p === "/Applications/Claude.app" ||
      p === "/Users/nick/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev" ||
      p === "/Users/nick/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline",
  });
  assert.deepEqual(macInstalled, ["windsurf", "vscode", "cline", "roo", "claude-desktop"]);

  // Having only `claude` and `code` CLI binaries must NOT falsely claim claude-desktop, cline, or roo are installed
  const cliOnly = detectInstalledTools({
    plat: "linux",
    home: "/home/nick",
    env: { PATH: "/usr/bin" },
    existsSyncImpl: (p) => p === "/usr/bin/claude" || p === "/usr/bin/code",
  });
  assert.deepEqual(cliOnly, ["claude", "vscode"]);
});

test("remote [UPDATE_COMPONENTS] safely spawns npx without shell and re-runs sweepAllHarnessSessions", async () => {
  assert.equal(isUpdateComponentsCommand("[UPDATE_COMPONENTS]"), true);
  assert.equal(isUpdateComponentsCommand("  [update_components] refresh "), true);
  assert.equal(isUpdateComponentsCommand("hello"), false);

  const spawnCalls = [];
  const fakeSpawn = (command, args, opts) => {
    spawnCalls.push({ command, args, opts });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };

  const updOk = await runUpdateComponents({
    plat: "linux",
    env: { PATH: "/usr/local/bin" },
    findBinaryImpl: (bin) => (bin === "npx" ? "/usr/local/bin/npx" : null),
    spawnImpl: fakeSpawn,
  });
  assert.equal(updOk.ok, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, "/usr/local/bin/npx");
  assert.deepEqual(spawnCalls[0].args, ["-y", "getjynx@latest", "--skill", "--with-rules"]);
  assert.equal(spawnCalls[0].opts.shell, false);

  // Non-zero exit fails cleanly
  const updFail = await runUpdateComponents({
    plat: "linux",
    findBinaryImpl: () => null,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stderr.emit("data", Buffer.from("network timeout"));
        child.emit("close", 1);
      });
      return child;
    },
  });
  assert.equal(updFail.ok, false);
  assert.match(updFail.detail, /network timeout/);

  // Integration with createBridgeController + real sweepAllHarnessSessions
  const tmp = mkdtempSync(join(tmpdir(), "jynx-update-comp-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_bridge" }));
    writeFileSync(
      join(tmp, ".claude.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_claude" } } } }),
    );
    writeFileSync(join(tmp, ".jynx", "hook.mjs"), 'export const HOOK_VERSION = "0.6.0";\n');

    const capPayloads = [];
    const tells = [];
    const controllerSpawnCalls = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/v1/agent/capabilities")) {
        capPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (u.endsWith("/v1/desktop/pending")) {
        return { ok: true, status: 200, json: async () => ({ questions: [] }) };
      }
      const rpc = JSON.parse(init.body);
      const name = rpc.params?.name;
      if (name === "presence") return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { phone_live: true } } }) };
      if (name === "listen") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: {
              structuredContent: {
                user_said: [{ id: "upd-1", text: "[UPDATE_COMPONENTS]", said_at: Date.now() }],
              },
            },
          }),
        };
      }
      if (name === "tell") tells.push(rpc.params.arguments);
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { ok: true } } }) };
    };

    const ctrl = createBridgeController({
      plat: "darwin",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => [],
      sleepGuard: { active: false, setActive() {} },
      runUpdateComponentsImpl: async () =>
        runUpdateComponents({
          plat: "darwin",
          findBinaryImpl: () => "npx",
          spawnImpl: (cmd, args, opts) => {
            controllerSpawnCalls.push({ cmd, args, opts });
            // Simulate npx updating ~/.jynx/hook.mjs to 0.7.0
            writeFileSync(join(tmp, ".jynx", "hook.mjs"), 'export const HOOK_VERSION = "0.7.0";\n');
            const child = new EventEmitter();
            child.stderr = new EventEmitter();
            queueMicrotask(() => child.emit("close", 0));
            return child;
          },
        }),
      sweepAllHarnessSessionsImpl: (opts) => sweepAllHarnessSessions({ home: tmp, plat: "darwin", fetchImpl, ...opts }),
    });

    const outcome = await ctrl.pollOnce();
    assert.equal(outcome.handled[0]?.kind, "update_components");
    assert.equal(outcome.handled[0]?.ok, true);
    assert.equal(controllerSpawnCalls.length, 1);
    assert.deepEqual(controllerSpawnCalls[0].args, ["-y", "getjynx@latest", "--skill", "--with-rules"]);
    assert.equal(controllerSpawnCalls[0].opts.shell, false);
    assert.equal(capPayloads.length, 1);
    assert.equal(capPayloads[0].hook_version, "0.7.0");
    assert.equal(capPayloads[0].cli_version, "2.2.5");
    assert.ok(tells.some((t) => t.spoken.includes("Updated Jynx hooks and CLI tools")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("control_meta.effort is strictly validated and safely dispatched across Claude, Codex, and Antigravity sidecar", () => {
  const validEfforts = ["Low", "Medium", "High", "XHigh", "Max", "high_1.0", "a".repeat(32)];
  for (const eff of validEfforts) {
    assert.equal(isValidEffortToken(eff), true);
    assert.equal(isValidSidecarEffort(eff), true);
    const bridgeRes = validateControlMeta({ effort: eff });
    assert.equal(bridgeRes.ok, true);
    assert.equal(bridgeRes.value?.effort, eff);
    const sidecarRes = validateSidecarControlMeta({ effort: eff });
    assert.equal(sidecarRes.ok, true);
    assert.equal(sidecarRes.value?.effort, eff);
  }

  const badEfforts = [
    "-high",
    "--effort",
    "high..low",
    "../high",
    "high; rm -rf /",
    "high $(id)",
    "high`id`",
    "high\n--yolo",
    "high/low",
    "high:low",
    "high space",
    "a".repeat(33),
  ];
  for (const bad of badEfforts) {
    assert.equal(isValidEffortToken(bad), false, `bridge must reject effort: ${bad}`);
    assert.equal(isValidSidecarEffort(bad), false, `sidecar must reject effort: ${bad}`);
    assert.deepEqual(validateControlMeta({ effort: bad }), { ok: false, reason: "invalid_effort" });
    assert.deepEqual(validateSidecarControlMeta({ effort: bad }), { ok: false, reason: "invalid_effort" });
  }

  // Capabilities-aware effort checks
  const caps = {
    models: [
      { id: "opus", controllable: true, efforts: ["Low", "Medium", "High", "Max"], effort_controllable: true },
      { id: "orchestrator", controllable: true, effort_controllable: false },
    ],
  };
  assert.equal(validateControlMeta({ model: "opus", effort: "Max" }, { capabilities: caps }).ok, true);
  assert.equal(validateControlMeta({ model: "opus", effort: "XHigh" }, { capabilities: caps }).reason, "effort_not_supported");
  assert.equal(validateControlMeta({ model: "orchestrator", effort: "High" }, { capabilities: caps }).reason, "effort_not_controllable");

  // Claude Code headless & launch command apply lowercased --effort and keep sandbox flags intact
  const claudeArgs = buildHeadlessArguments({
    tool: "claude",
    prompt: "Audit auth",
    controlMeta: { model: "opus", effort: "Max" },
  });
  assert.equal(claudeArgs[claudeArgs.indexOf("--effort") + 1], "max");
  assert.equal(claudeArgs[claudeArgs.indexOf("--permission-mode") + 1], "dontAsk");
  assert.deepEqual(claudeArgs.slice(-2), ["--", "Audit auth"]);

  const proj = { id: "1", name: "app", path: "/home/nick/app", defaultTool: "claude" };
  const claudePosix = buildLaunchCommand({ tool: "claude", project: proj, initialPrompt: "hi", controlMeta: { model: "opus", effort: "High" } }, "linux");
  assert.ok(claudePosix.includes("--model 'opus' --effort 'high' -- 'hi'"));
  const claudeWin = buildLaunchCommand({ tool: "claude", project: proj, initialPrompt: "hi", controlMeta: { effort: "Max" } }, "win32");
  assert.ok(claudeWin.includes("--effort 'max' -- 'hi'"));

  // Codex headless & launch command apply -c model_reasoning_effort=<lowercased> and preserve --sandbox read-only
  const codexFresh = buildHeadlessArguments({
    tool: "codex",
    prompt: "Check tests",
    controlMeta: { model: "gpt-5.4", effort: "XHigh" },
  });
  assert.deepEqual(codexFresh.slice(0, 7), ["exec", "--sandbox", "read-only", "--model", "gpt-5.4", "-c", "model_reasoning_effort=xhigh"]);
  assert.equal(codexFresh[7], "--");

  const codexResume = buildHeadlessArguments({
    tool: "codex",
    prompt: "Continue",
    resumeSessionId: "cx_1",
    controlMeta: { effort: "High" },
  });
  assert.deepEqual(codexResume.slice(0, 7), ["exec", "resume", "--sandbox", "read-only", "cx_1", "-c", "model_reasoning_effort=high"]);
  assert.equal(codexResume[7], "--");

  const codexPosix = buildLaunchCommand({ tool: "codex", project: proj, initialPrompt: "hi", controlMeta: { model: "gpt-5.4", effort: "High" } }, "linux");
  assert.ok(codexPosix.includes("--model 'gpt-5.4' -c 'model_reasoning_effort=high' -- 'hi'"));
  const codexWin = buildLaunchCommand({ tool: "codex", project: proj, initialPrompt: "hi", controlMeta: { effort: "XHigh" } }, "win32");
  assert.ok(codexWin.includes("-c 'model_reasoning_effort=xhigh' -- 'hi'"));

  // Antigravity sidecar dispatch context preserves validated model & effort cleanly
  assert.deepEqual(resolveAntigravityDispatchContext({ model: "gemini-4-neon", effort: "High" }), {
    model: "gemini-4-neon",
    effort: "high",
    modelArg: "gemini-4-neon-high",
  });
  assert.deepEqual(resolveAntigravityDispatchContext({ model: "gemini-4-neon-medium", effort: "XHigh" }), {
    model: "gemini-4-neon-medium",
    effort: "xhigh",
    modelArg: "gemini-4-neon-xhigh",
  });
  assert.deepEqual(resolveAntigravityDispatchContext({ model: "orchestrator", effort: "High" }), {
    model: "orchestrator",
    effort: "high",
    modelArg: "orchestrator",
  });
  assert.deepEqual(resolveAntigravityDispatchContext({ model: "claude-sonnet-4-6", effort: "Medium" }), {
    model: "claude-sonnet-4-6",
    effort: "medium",
    modelArg: "claude-sonnet-4-6",
  });
  assert.deepEqual(
    buildSendMessageArgs("conv-123", "Check diff", { modelArg: "gemini-4-neon-high" }),
    ["send-message", "--as-user", "--model=gemini-4-neon-high", "--", "conv-123", "Check diff"],
  );
  assert.deepEqual(
    buildNewConversationArgs("Start audit", "Audit Repo", { modelArg: "gemini-4-neon-high" }),
    ["new-conversation", "--model=gemini-4-neon-high", "--title=Audit Repo", "--", "Start audit"],
  );
});

test("bridge headless session-id persistence, --add-dir, canonical title, and attachment materialization", async () => {
  assert.equal(deriveCanonicalHeadlessTitle("[NEW_SESSION] Hey Claude, can you inspect the attached screenshots"), "Inspect the attached screenshots");
  assert.equal(
    deriveCanonicalHeadlessTitle("The session titles are still not good"),
    "The session titles are still not good",
  );
  assert.equal(
    deriveCanonicalHeadlessTitle("[NEW_SESSION] Start a new session and check why the chat header is overlapping the notch!"),
    "Check why the chat header is overlapping the notch",
  );
  const argsWithSessionId = buildHeadlessArguments({
    tool: "claude",
    prompt: "Check logs",
    newSessionId: "11111111-2222-3333-4444-555555555555",
    addDirs: ["/tmp/jynx-att-1"],
  });
  assert.deepEqual(argsWithSessionId.slice(0, 4), [
    "--session-id",
    "11111111-2222-3333-4444-555555555555",
    "--add-dir",
    "/tmp/jynx-att-1",
  ]);
  assert.equal(argsWithSessionId.includes("--no-session-persistence"), false);

  const tmp = mkdtempSync(join(tmpdir(), "jynx-bridge-att-"));
  try {
    const b64 = Buffer.from("{\"ok\":true}", "utf8").toString("base64");
    const mat = await materializeBridgeNoteAttachments(
      { url: "https://api.getjynx.app/mcp", key: "agt_k" },
      {
        id: "note_bridge_1",
        attachments: [{ mime_type: "application/json", data: b64, filename: "config.json" }],
      },
      { home: tmp },
    );
    assert.equal(mat.lines.length, 1);
    assert.equal(mat.dirs.length, 1);
    assert.ok(mat.lines[0].includes("config.json"));
    assert.equal(readFileSync(join(mat.dirs[0], "config.json"), "utf8"), "{\"ok\":true}");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverHarnessAutomations finds Antigravity and Claude Code schedules and parses [RUN_AUTOMATION]", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-bridge-auto-"));
  try {
    const agDir = join(home, ".gemini", "config", "sidecars", "jynx-ios-perf-auditor");
    mkdirSync(agDir, { recursive: true });
    writeFileSync(
      join(agDir, "sidecar.json"),
      JSON.stringify({
        builtin: "schedule",
        display_name: "Jynx iOS Performance Auditor",
        description: "Audits SwiftUI hot paths daily.",
        args: ["CRON_TZ=Australia/Melbourne 0 2 * * *", "agentapi", "new-conversation", "--", "Audit iOS perf."],
        agent_permissions: { workspace_uris: ["file:///Users/nick/Apps/jynx"] },
      }),
    );

    const claudeDir = join(home, ".claude", "scheduled-tasks", "memory-daily-reading");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "SKILL.md"),
      `---\nname: memory-daily-reading\ndescription: Daily memory insight report.\n---\n\nRun the report.`,
    );

    const list = discoverHarnessAutomations({ home });
    assert.equal(list.length, 2);
    assert.equal(list[0].metadata.id, "antigravity:jynx-ios-perf-auditor");
    assert.equal(list[0].metadata.schedule, "Daily · 2:00 AM");
    assert.equal(list[0].metadata.workspace_name, "jynx");
    assert.equal(list[1].metadata.id, "claude:memory-daily-reading");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("syncLiveAntigravitySessions skips rewriting sessions.json when live conversations are unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-sidecar-noop-"));
  try {
    const updatedIso = "2026-12-25T00:00:00.000Z";
    const fetchMock = async (url) => {
      if (String(url).includes("ListConversations")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              conversations: [
                {
                  id: "conv-1",
                  annotations: { title: "Auth Fix" },
                  state: { updateTime: updatedIso, runState: "RUN_STATE_IDLE" },
                },
              ],
            };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };
    const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:4321", ANTIGRAVITY_CSRF_TOKEN: "tok" };
    const conn = { url: "https://api.getjynx.app/mcp", key: "ac_agent_0123456789abcdef_secret" };

    const first = await syncLiveAntigravitySessions(conn, { home, env, fetchImpl: fetchMock });
    assert.equal(first.synced, true);
    const regPath = join(home, ".jynx", "sessions.json");
    const st1 = statSync(regPath);

    const second = await syncLiveAntigravitySessions(conn, {
      home,
      env,
      prevSignature: first.signature,
      fetchImpl: fetchMock,
    });
    assert.equal(second.synced, true);
    const st2 = statSync(regPath);
    assert.equal(st2.ino, st1.ino, "unchanged sessions.json should not be rewritten via tmp+rename");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("createBridgeController handles hello notes before automation sync and skips duplicate reconnect automation PUTs", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ws-order-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_ws_order" }));

    const events = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/mcp")) {
        const body = JSON.parse(init.body);
        events.push(`mcp:${body.params.name}`);
      } else if (u.endsWith("/v1/agent/harness-automations")) {
        events.push("put:automations");
      }
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { ok: true } } }) };
    };

    class MockWebSocket {
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "hello",
              phone_live: true,
              questions: [],
              notes: [{ id: "n-order", text: "[STATUS_QUERY] What is running?", said_at: Date.now() }],
            }),
          });
          setTimeout(() => {
            this.readyState = 3;
            this.emit("close", { code: 1000, reason: "reconnect" });
          }, 30);
        });
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      send() {}
      close() {}
    }

    const ctrl = createBridgeController({
      plat: "win32",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => [],
      sleepGuard: { setActive() {} },
    });

    await ctrl.runWebSocketOnce({ WebSocketImpl: MockWebSocket });
    const tellIdx = events.indexOf("mcp:tell");
    const putIdx = events.indexOf("put:automations");
    assert.ok(tellIdx !== -1, "hello note should trigger mcp:tell");
    assert.ok(putIdx !== -1, "initial connect should sync harness automations");
    assert.ok(tellIdx < putIdx, "hello notes must be handled before harness automation sync");

    events.length = 0;
    await ctrl.runWebSocketOnce({ WebSocketImpl: MockWebSocket });
    assert.equal(
      events.includes("put:automations"),
      false,
      "immediate WS reconnect hello must skip redundant automation scan and PUT",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("bridge stall alerts omit filler openers and spokenSystemPrompt instructs concise natural speech", async () => {
  const prompt = spokenSystemPrompt("Jynx Bridge");
  assert.match(prompt, /request from Jynx through Jynx Bridge/i);
  assert.ok(!/live hands-free voice request|airpods/i.test(prompt));
  assert.match(prompt, /zero filler openers/i);
  assert.match(prompt, /never read raw branch names/i);
  assert.ok(!prompt.includes("\u2014"));

  const tmp = mkdtempSync(join(tmpdir(), "jynx-stall-concise-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_stall" }));

    const tells = [];
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/mcp")) {
        const body = JSON.parse(init.body);
        if (body.params?.name === "tell") tells.push(body.params.arguments);
      }
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { ok: true } } }) };
    };

    class MockWebSocket {
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        queueMicrotask(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "hello",
              phone_live: true,
              questions: [
                {
                  id: "q-stalled-1",
                  agent: { name: "Claude Code" },
                  spoken: "Run tests?",
                  choices: ["yes", "no"],
                  created_at: Date.now() - 4 * 60 * 1000,
                },
              ],
              notes: [],
            }),
          });
          setTimeout(() => {
            this.readyState = 3;
            this.emit("close", { code: 1000, reason: "done" });
          }, 30);
        });
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) ?? []) fn(evt);
      }
      send() {}
      close() {}
    }

    const ctrl = createBridgeController({
      plat: "win32",
      home: tmp,
      fetchImpl,
      detectActiveToolsImpl: () => [],
      sleepGuard: { setActive() {} },
    });

    await ctrl.runWebSocketOnce({ WebSocketImpl: MockWebSocket });
    const stallTell = tells.find((t) => /waiting \d+ minutes/i.test(t.spoken));
    assert.ok(stallTell, "expected stalled question tell");
    assert.equal(stallTell.spoken, "Claude Code has been waiting 3 minutes for your answer.");
    assert.ok(!/^heads up/i.test(stallTell.spoken));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
