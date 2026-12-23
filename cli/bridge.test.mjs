import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addApprovedProject,
  buildHeadlessArguments,
  buildLaunchCommand,
  buildSafeSpawnSpec,
  cleanSpokenOutput,
  createBridgeController,
  defaultCompanionLabel,
  defaultDevicePhrase,
  encodePowerShellCommand,
  findRegisteredSession,
  formatStatusReply,
  installBridgeService,
  isBridgeServiceInstalled,
  isStatusQuery,
  isVoiceTask,
  launchInTerminal,
  loadApprovedProjects,
  looksLikeLaunchCommand,
  parseActiveToolsFromProcessOutput,
  parseLaunchCommand,
  parsePendingQuestions,
  parseVoiceTask,
  removeApprovedProject,
  resolveWindowsCmdShim,
  StallAlertTracker,
} from "./bridge.mjs";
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
  assert.deepEqual(codexArgs.slice(0, 3), ["exec", "resume", "cx_9"]);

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
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      mcpCalls.push(body.params);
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
