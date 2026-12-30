import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  configureTool,
  DEFAULT_MCP_URL,
  defaultPairAgentName,
  deleteProfile,
  detectTools,
  diagnoseSetup,
  encodeQrMatrix,
  formatCheckpointList,
  formatDoctorReport,
  formatProfileList,
  inspectToolConfig,
  installAntigravitySidecar,
  installSkill,
  installSyncRuntime,
  installVoiceRules,
  listCheckpoints,
  listProfiles,
  maskSecret,
  normalizeProfileName,
  normalizeTool,
  pairWithCode,
  pairWithQr,
  parseArgs,
  provisionWithSetupToken,
  patchClaudeHooks,
  patchCodexToml,
  patchCursorHooks,
  patchGeminiHooks,
  renderQrUnicode,
  restoreTurnCheckpoint,
  saveProfile,
  sendTestGreeting,
  SUPPORTED_TOOLS,
  useProfile,
  writeJynxConfig,
} from "./jynx-setup.mjs";
import { buildAgentSocketUrl, buildNewConversationArgs, buildVoicePrompt, createAntigravityConversation, deriveCanonicalSessionTitle, extractConversationId, findConversationByTranscriptSession, findRegisteredSession, findRegisteredSessionById, handleAntigravitySessionCommands, hasScriptChangedOnDisk, loadConnection, registerVoiceSession, resolveActiveProjectTarget, shortTitle, shouldContinueConversation, syncLiveAntigravitySessions, validateSidecarControlMeta, wantsNewSession } from "./jynx-antigravity-sidecar.mjs";
import { deriveSessionName, extractJynxSessionAlias, friendlySessionName as hookFriendlySessionName, shouldPingPresenceName, syncLiveAntigravitySessions as hookSyncLiveAntigravitySessions, upsertSessionRegistry } from "./jynx-antigravity-hook.mjs";

test("detectTools finds installed agent directories in a home directory", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-cli-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    assert.deepEqual(detectTools(home), ["claude", "codex", "grok-build", "opencode", "windsurf"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("normalizeTool maps cursor and grok aliases to grok-build", () => {
  assert.equal(normalizeTool("cursor"), "grok-build");
  assert.equal(normalizeTool("grok"), "grok-build");
  assert.equal(normalizeTool("Claude-Code"), "claude");
});

test("patchCodexToml supports both zero-key OAuth and bearer-key modes", () => {
  const initial = 'model = "gpt-5"\n';
  const oauth = patchCodexToml(initial, { url: DEFAULT_MCP_URL, key: "" });
  assert.ok(oauth.includes("[mcp_servers.jynx]"));
  assert.ok(!oauth.includes("http_headers"));

  const added = patchCodexToml(oauth, { url: DEFAULT_MCP_URL, key: "agt_123" });
  assert.equal(added.match(/\[mcp_servers\.jynx\]/g)?.length, 1);
  assert.ok(added.includes("Bearer agt_123"));

  const removed = patchCodexToml(added, { url: "", key: "", uninstall: true });
  assert.equal(removed.trim(), 'model = "gpt-5"');
});

test("configureTool configures all supported tools in OAuth mode and bearer mode, then uninstalls cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-cli-all-"));
  const fakeHook = join(home, "source-hook.mjs");
  writeFileSync(fakeHook, "// hook\n");
  try {
    // 1. Default zero-key OAuth 2.1 mode
    for (const tool of SUPPORTED_TOOLS) {
      const res = configureTool(tool, { home, hookSource: fakeHook });
      assert.equal(res.action, "configured");
      assert.equal(res.auth, "oauth");
      for (const file of res.files) assert.ok(existsSync(file), `${tool}: ${file}`);
    }
    const grokDoc = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    assert.equal(grokDoc.mcpServers.jynx.url, DEFAULT_MCP_URL);
    assert.equal(grokDoc.mcpServers.jynx.headers, undefined);

    const windsurfDoc = JSON.parse(readFileSync(join(home, ".codeium", "windsurf", "mcp_config.json"), "utf8"));
    assert.equal(windsurfDoc.mcpServers.jynx.serverUrl, DEFAULT_MCP_URL);

    // 2. Bearer-key mode + alias "cursor"
    const opts = { url: DEFAULT_MCP_URL, key: "agt_testkey", home, hookSource: fakeHook };
    for (const tool of [...SUPPORTED_TOOLS, "cursor"]) {
      const res = configureTool(tool, opts);
      assert.equal(res.action, "configured");
      assert.equal(res.auth, "bearer");
    }
    assert.equal(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.jynx.headers.Authorization, "Bearer agt_testkey");
    assert.equal(JSON.parse(readFileSync(join(home, ".gemini", "settings.json"), "utf8")).mcpServers.jynx.httpUrl, opts.url);
    assert.equal(JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers.jynx.serverUrl, opts.url);
    assert.equal(JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")).mcp.jynx.type, "remote");
    assert.ok(readFileSync(join(home, ".codex", "config.toml"), "utf8").includes("Bearer agt_testkey"));

    // Preserve unrelated Claude hooks during install & uninstall
    const claudeSettings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    claudeSettings.hooks.Stop.push({ hooks: [{ type: "command", command: "echo keep-me" }] });
    const removedHooks = patchClaudeHooks(claudeSettings, join(home, ".jynx", "hook.mjs"), true);
    assert.equal(removedHooks.hooks.Stop.length, 1);
    assert.equal(removedHooks.hooks.Stop[0].hooks[0].command, "echo keep-me");

    // Refreshing Antigravity without --key preserves an existing bearer key instead of downgrading to OAuth
    const refreshed = configureTool("antigravity", { home });
    assert.equal(refreshed.action, "configured");
    assert.equal(refreshed.auth, "bearer");
    assert.equal(
      JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers.jynx.headers.Authorization,
      "Bearer agt_testkey",
    );

    // Explicit force: true allows switching an existing bearer key to OAuth
    const forcedOauth = configureTool("antigravity", { home, force: true });
    assert.equal(forcedOauth.action, "configured");
    assert.equal(forcedOauth.auth, "oauth");
    assert.equal(
      JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")).mcpServers.jynx.headers,
      undefined,
    );

    for (const tool of SUPPORTED_TOOLS) {
      configureTool(tool, { ...opts, uninstall: true });
    }
    assert.equal(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.jynx, undefined);
    assert.equal(JSON.parse(readFileSync(join(home, ".codeium", "windsurf", "mcp_config.json"), "utf8")).mcpServers.jynx, undefined);
    assert.equal(JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")).mcp.jynx, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installSkill and installVoiceRules install and uninstall cleanly without touching other rules", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-cli-skill-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".claude", "CLAUDE.md"), "# Existing Rule\nKeep this.\n");

    const skillRes = installSkill({ home });
    const normFiles = skillRes.files.map((f) => f.replace(/\\/g, "/"));
    assert.ok(normFiles.some((f) => f.endsWith("/.agents/skills/jynx-setup/SKILL.md")));
    assert.ok(normFiles.some((f) => f.endsWith("/.claude/skills/jynx-setup/SKILL.md")));
    assert.ok(normFiles.some((f) => f.endsWith("/.gemini/config/skills/jynx-setup/SKILL.md")));
    for (const file of skillRes.files) assert.ok(existsSync(file), file);

    const ruleRes = installVoiceRules({ home });
    assert.equal(ruleRes.files.length, 4);
    const claudeMd = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8");
    assert.ok(claudeMd.includes("# Existing Rule"));
    assert.ok(claudeMd.includes("<!-- BEGIN JYNX VOICE RULE -->"));
    assert.ok(existsSync(join(home, ".gemini", "config", "AGENTS.md")));
    assert.ok(existsSync(join(home, ".cursor", "rules", "jynx.mdc")));

    // Idempotent second run
    installVoiceRules({ home });
    const claudeMd2 = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8");
    assert.equal(claudeMd2.match(/BEGIN JYNX VOICE RULE/g)?.length, 1);

    // Uninstall preserves existing rules
    installSkill({ home, uninstall: true });
    installVoiceRules({ home, uninstall: true });
    assert.equal(existsSync(join(home, ".claude", "skills", "jynx-setup", "SKILL.md")), false);
    assert.equal(existsSync(join(home, ".cursor", "rules", "jynx.mdc")), false);
    assert.equal(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8").trim(), "# Existing Rule\nKeep this.");

    // writeJynxConfig writes ~/.jynx/config.json even on a fresh machine with no agents yet
    const cfgPath = writeJynxConfig({ url: DEFAULT_MCP_URL, key: "agt_magic123", home });
    assert.ok(cfgPath && existsSync(cfgPath));
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, "utf8")), { url: DEFAULT_MCP_URL, key: "agt_magic123" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installAntigravitySidecar configures and uninstalls cleanly while preserving existing config", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-ag-sidecar-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { existing: { enabled: true, projectId: "keep-id" } } }, null, 2),
    );
    writeFileSync(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: DEFAULT_MCP_URL, headers: { Authorization: "Bearer agt_ag123" } } } }),
    );

    const res = installAntigravitySidecar({ home, nodeBin: "/usr/local/bin/node" });
    assert.equal(res.action, "configured");
    assert.ok(existsSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "listener.mjs")));
    assert.ok(existsSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "hook.mjs")));
    const hooksDoc = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.equal(hooksDoc["jynx-session-tracker"].enabled, true);
    assert.equal(hooksDoc["jynx-session-tracker"].SessionStart.length, 1);
    assert.equal(hooksDoc["jynx-session-tracker"].Stop.length, 1);

    // Universal session registry + fuzzy session lookup
    assert.equal(deriveSessionName({ cwd: "/Users/nick/Apps/jynx-server" }), "Jynx server");
    upsertSessionRegistry({ tool: "antigravity", id: "conv-watch-1", name: "Kinso Watch TestFlight fix", cwd: "/Users/nick/Apps/Kinso", home });
    registerVoiceSession({ id: "conv-news-2", name: "Voice: Check news.com.au", home });
    assert.equal(findRegisteredSession("Kinso Watch TestFlight fix", home)?.id, "conv-watch-1");
    assert.equal(findRegisteredSession("watch", home)?.id, "conv-watch-1");
    assert.equal(findRegisteredSession("news", home)?.id, "conv-news-2");
    assert.equal(wantsNewSession("[NEW_SESSION] Look up weather"), true);
    assert.equal(wantsNewSession("Check the unit tests"), false);
    const manifest = JSON.parse(readFileSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "sidecar.json"), "utf8"));
    assert.equal(manifest.command, "/usr/local/bin/node");
    assert.equal(manifest.restart_policy, "always");

    const cfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "config.json"), "utf8"));
    assert.equal(cfg.sidecars.existing.projectId, "keep-id");
    assert.equal(cfg.sidecars["jynx-voice-listener"].enabled, true);
    const firstProjectId = cfg.sidecars["jynx-voice-listener"].projectId;
    assert.ok(firstProjectId);

    // Idempotent second run preserves projectId
    installAntigravitySidecar({ home, nodeBin: "/usr/local/bin/node" });
    const cfg2 = JSON.parse(readFileSync(join(home, ".gemini", "config", "config.json"), "utf8"));
    assert.equal(cfg2.sidecars["jynx-voice-listener"].projectId, firstProjectId);

    // Sidecar helpers read Antigravity's own MCP key, build clean prompts, and detect follow-ups
    assert.deepEqual(loadConnection(home), { url: DEFAULT_MCP_URL, key: "agt_ag123" });
    assert.equal(
      buildAgentSocketUrl("https://api.getjynx.app/mcp", { session: "Voice", allSessions: true, clientId: "c1" }),
      "wss://api.getjynx.app/v1/agent/socket?session=Voice&all_sessions=1&client=c1",
    );
    assert.equal(
      buildAgentSocketUrl("http://127.0.0.1:8799/mcp", { session: "Voice", allSessions: true }),
      "ws://127.0.0.1:8799/v1/agent/socket?session=Voice&all_sessions=1",
    );
    assert.equal(shortTitle("Look up news.com.au (or maybe: news dot com)"), "Voice: Look up news.com.au");
    // New voice sessions omit --title so Antigravity's own agent generates a smart summary title,
    // and prompt the agent to choose a crisp 2-4 word topic name for Jynx tool calls.
    const newPrompt = buildVoicePrompt("can you tell me how much it would cost to have one user for one month");
    assert.ok(newPrompt.startsWith("Request from Jynx:\n"));
    assert.ok(!/airpods/i.test(newPrompt));
    assert.ok(!/live voice request/i.test(newPrompt));
    assert.ok(newPrompt.includes("jynx.tell"));
    assert.ok(newPrompt.includes("2 to 4 word topic title"));
    assert.ok(!newPrompt.includes('session: "can you tell'));
    const steerPrompt = buildVoicePrompt("pause and check tests first", "Monthly User Cost", null, [], { priority: "steer" });
    assert.ok(steerPrompt.startsWith("Mid-flight steering from Jynx (apply immediately):\n"));
    assert.ok(!/airpods/i.test(steerPrompt));
    assert.deepEqual(buildNewConversationArgs(newPrompt), ["new-conversation", "--", newPrompt]);
    // Continuing an existing named session keeps its chosen session name
    assert.ok(buildVoicePrompt("what about Pro tier", "Monthly User Cost").includes('session: "Monthly User Cost"'));
    // Placeholder "Voice Chat" upgrades cleanly once a real name arrives
    registerVoiceSession({ id: "conv-agent-title", name: "", home });
    assert.equal(findRegisteredSessionById("conv-agent-title", home)?.name, "Voice Chat");
    registerVoiceSession({ id: "conv-agent-title", name: "Monthly User Cost", home });
    assert.equal(findRegisteredSessionById("conv-agent-title", home)?.name, "Monthly User Cost");
    assert.equal(extractConversationId('{"conversation":{"id":"11111111-2222-3333-4444-555555555555"}}'), "11111111-2222-3333-4444-555555555555");
    assert.equal(shouldContinueConversation("also check Hacker News", { convId: "c1", at: 1000 }, 2000), true);
    assert.equal(shouldContinueConversation("build it", { convId: "c1", at: 1000 }, 2000), true);
    assert.equal(shouldContinueConversation("should we do that", { convId: "c1", at: 1000 }, 10 * 60 * 1000), true);
    assert.equal(shouldContinueConversation("Merge it and publish", { convId: "c1", at: 1000 }, 16 * 60 * 1000), false);
    assert.equal(shouldContinueConversation("start a new chat about billing", { convId: "c1", at: 1000 }, 2000), false);
    assert.equal(shouldContinueConversation("[NEW_SESSION] Check news.com.au", { convId: "c1", at: 1000 }, 2000), false);
    assert.equal(shouldContinueConversation("start fresh", { convId: "c1", at: 1000 }, 2000), false);

    // Uninstall removes sidecar dir, hook entry, and config entry while keeping unrelated sidecars
    installAntigravitySidecar({ home, uninstall: true });
    assert.equal(existsSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener")), false);
    const hooksAfter = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.equal(hooksAfter["jynx-session-tracker"], undefined);
    const cfg3 = JSON.parse(readFileSync(join(home, ".gemini", "config", "config.json"), "utf8"));
    assert.equal(cfg3.sidecars["jynx-voice-listener"], undefined);
    assert.equal(cfg3.sidecars.existing.projectId, "keep-id");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cline and roo detection, configuration, voice rules, and uninstall work cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-cline-roo-"));
  const vsUser =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Code", "User")
      : process.platform === "win32"
        ? join(home, "AppData", "Roaming", "Code", "User")
        : join(home, ".config", "Code", "User");
  try {
    mkdirSync(join(vsUser, "globalStorage", "saoudrizwan.claude-dev"), { recursive: true });
    mkdirSync(join(vsUser, "globalStorage", "rooveterinaryinc.roo-cline"), { recursive: true });
    mkdirSync(join(home, "Documents", "Cline"), { recursive: true });
    mkdirSync(join(home, ".roo"), { recursive: true });

    assert.equal(normalizeTool("roo-code"), "roo");
    assert.equal(normalizeTool("cline-vscode"), "cline");
    const detected = detectTools(home);
    assert.ok(detected.includes("cline"));
    assert.ok(detected.includes("roo"));

    const clineRes = configureTool("cline", { home, key: "agt_cline_secret_1234" });
    assert.equal(clineRes.action, "configured");
    const clineDoc = JSON.parse(readFileSync(clineRes.files[0], "utf8"));
    assert.equal(clineDoc.mcpServers.jynx.type, "streamableHttp");
    assert.equal(clineDoc.mcpServers.jynx.url, DEFAULT_MCP_URL);
    assert.equal(clineDoc.mcpServers.jynx.headers.Authorization, "Bearer agt_cline_secret_1234");
    assert.equal(clineDoc.mcpServers.jynx.disabled, false);

    const rooRes = configureTool("roo", { home });
    assert.equal(rooRes.action, "configured");
    assert.equal(rooRes.auth, "oauth");
    const rooDoc = JSON.parse(readFileSync(rooRes.files[0], "utf8"));
    assert.equal(rooDoc.mcpServers.jynx.type, "streamableHttp");
    assert.equal(rooDoc.mcpServers.jynx.headers, undefined);

    const ruleRes = installVoiceRules({ home });
    assert.ok(ruleRes.files.some((f) => f.endsWith("Documents/Cline/Rules/jynx.md") || f.endsWith("Documents\\Cline\\Rules\\jynx.md")));
    assert.ok(ruleRes.files.some((f) => f.endsWith("/.roo/rules/jynx.md") || f.endsWith("\\.roo\\rules\\jynx.md")));

    configureTool("cline", { home, uninstall: true });
    configureTool("roo", { home, uninstall: true });
    assert.equal(JSON.parse(readFileSync(clineRes.files[0], "utf8")).mcpServers.jynx, undefined);
    assert.equal(JSON.parse(readFileSync(rooRes.files[0], "utf8")).mcpServers.jynx, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("preserveExisting skips tools with existing bearer keys while allowing new or OAuth upgrades", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-preserve-"));
  try {
    configureTool("grok-build", { home, key: "agt_existing_keep_9999" });
    configureTool("windsurf", { home }); // OAuth

    const skippedBearer = configureTool("grok-build", { home, key: "agt_new_override_1111", preserveExisting: true });
    assert.equal(skippedBearer.action, "skipped");
    assert.equal(skippedBearer.auth, "bearer");
    assert.equal(
      JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.jynx.headers.Authorization,
      "Bearer agt_existing_keep_9999",
    );

    const skippedOauth = configureTool("windsurf", { home, preserveExisting: true });
    assert.equal(skippedOauth.action, "skipped");
    assert.equal(skippedOauth.auth, "oauth");

    const upgradedOauth = configureTool("windsurf", { home, key: "agt_upgrade_2222", preserveExisting: true });
    assert.equal(upgradedOauth.action, "configured");
    assert.equal(upgradedOauth.auth, "bearer");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("diagnoseSetup audits tools, hooks, masked secrets, and live MCP ping", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-doctor-"));
  const fakeHook = join(home, "source-hook.mjs");
  writeFileSync(fakeHook, "// hook\n");
  try {
    assert.equal(maskSecret("agt_1234567890abcdef"), "agt_...cdef");
    assert.equal(maskSecret("short"), "***");

    const parsed = parseArgs(["doctor", "--ping", "--json", "--preserve-existing"]);
    assert.equal(parsed.command, "doctor");
    assert.equal(parsed.ping, true);
    assert.equal(parsed.json, true);
    assert.equal(parsed.preserveExisting, true);

    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    configureTool("claude", { home, key: "agt_claude_secret_7788", hookSource: fakeHook });
    configureTool("codex", { home, key: "agt_codex_secret_4455", hookSource: fakeHook });
    installSkill({ home });
    installVoiceRules({ home });

    const fakeMacApp = join(home, "Jynx Mac.app");
    mkdirSync(fakeMacApp, { recursive: true });

    const claudeInspected = inspectToolConfig("claude", home);
    assert.equal(claudeInspected.configured, true);
    assert.equal(claudeInspected.auth, "bearer");
    assert.equal(claudeInspected.keyHint, "agt_...7788");

    const codexInspected = inspectToolConfig("codex", home);
    assert.equal(codexInspected.configured, true);
    assert.equal(codexInspected.auth, "bearer");
    assert.equal(codexInspected.keyHint, "agt_...4455");

    const report = await diagnoseSetup({
      home,
      ping: true,
      macAppPath: fakeMacApp,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { structuredContent: { phone_connected: true, phone_live: true } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    assert.equal(report.config.hasKey, true);
    assert.equal(report.hooks.claude, true);
    assert.equal(report.hooks.codex, true);
    assert.ok(report.skills.length >= 2);
    assert.ok(report.voiceRules.length >= 2);
    assert.equal(report.macApp.installed, true);
    assert.equal(report.ping.ok, true);
    assert.equal(report.ping.phoneConnected, true);
    assert.equal(report.ping.phoneLive, true);
    assert.ok(report.recommendations.some((r) => r.includes("grok-build")));

    const text = formatDoctorReport(report);
    assert.ok(text.includes("Jynx Doctor"));
    assert.ok(!text.includes("agt_claude_secret_7788"));
    assert.ok(!text.includes("agt_codex_secret_4455"));
    assert.ok(!text.includes("\u2014"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("session alias tracking, transcript fallback, and distinct title derivation prevent blank voice chats", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-alias-"));
  try {
    // 1. Extracts custom session alias from call_mcp_tool and direct mcp__jynx__* calls; ignores non-Jynx & Voice
    assert.equal(
      extractJynxSessionAlias({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "jynx", ToolName: "tell", Arguments: { session: "producthunt-mcp", spoken: "hi" } } },
      }),
      "producthunt-mcp",
    );
    assert.equal(
      extractJynxSessionAlias({
        toolCall: { name: "mcp__jynx__status", args: { session: "PR Review", doing: "checking" } },
      }),
      "PR Review",
    );
    assert.equal(
      extractJynxSessionAlias({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "sentry", ToolName: "search", Arguments: { session: "ignored" } } },
      }),
      null,
    );
    assert.equal(
      extractJynxSessionAlias({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "jynx", ToolName: "listen", Arguments: { session: "Voice" } } },
      }),
      null,
    );

    // 2. Alias match in sessions.json finds exact conversation even when its registered name is generic ("Jynx server")
    const convA = "86b6b563-afe1-496c-9476-edeca7cc0cb6";
    upsertSessionRegistry({ tool: "antigravity", id: convA, name: "Jynx server", cwd: "/Users/nick/Apps/jynx-server", alias: "producthunt-mcp", home });
    const foundByAlias = findRegisteredSession("producthunt-mcp", home);
    assert.equal(foundByAlias?.id, convA);

    // 3. Transcript fallback locates exact conversation UUID when an agent used a session name before hook recorded it
    const convB = "11111111-2222-3333-4444-555555555555";
    const logDir = join(home, ".gemini", "antigravity", "brain", convB, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, "transcript.jsonl"),
      JSON.stringify({ tool_calls: [{ name: "call_mcp_tool", args: { ServerName: "jynx", Arguments: { session: "stripe-billing-audit" } } }] }) + "\n",
    );
    const foundByTranscript = findConversationByTranscriptSession("stripe-billing-audit", home);
    assert.equal(foundByTranscript?.id, convB);
    assert.equal(findConversationByTranscriptSession("nonexistent-session", home), null);

    // 4. deriveSessionName prefers prompt/title over generic folder duplicates and strips Jynx wrappers
    assert.equal(
      deriveSessionName({ cwd: "/Users/nick/Apps/jynx-server", lastUserInput: "Schedule Product Hunt launch for Dec 25" }, "Jynx server"),
      "Schedule Product Hunt launch for Dec 25",
    );
    assert.equal(
      deriveSessionName(
        {
          cwd: "/Users/nick/Apps/jynx-server",
          lastUserInput: 'Request from Jynx:\n"Double check the optional item"\n\nInstructions:\n1. Call jynx.status',
        },
        "Jynx server",
      ),
      "Double check the optional item",
    );
    assert.equal(
      deriveSessionName(
        {
          cwd: "/Users/nick/Apps/jynx-server",
          lastUserInput: 'Live voice request from the user via Jynx AirPods:\n"Check crash logs"\n\nInstructions:\n1. Call jynx.status',
        },
        "Jynx server",
      ),
      "Check crash logs",
    );
    assert.equal(
      deriveSessionName({ cwd: "/Users/nick/Apps/jynx-server", title: "Daily CEO Briefing Generation" }, "Jynx server"),
      "Daily CEO Briefing Generation",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("sendTestGreeting sends presence + spoken tell via ~/.jynx/config.json or client fallback", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-test-hello-"));
  try {
    // Missing key returns a clear error without calling fetch
    const missing = await sendTestGreeting({ home, fetchImpl: async () => { throw new Error("should not call"); } });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /No bearer key found/);

    // Works via ~/.jynx/config.json and sends presence + tell
    writeJynxConfig({ url: "https://api.getjynx.app/mcp", key: "jynx_test_secret_1234", home });
    const calls = [];
    const mockFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, auth: init.headers.Authorization, tool: body.params.name, args: body.params.arguments });
      if (body.params.name === "presence") {
        return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { phone_connected: true, phone_live: true } } }) };
      }
      return { ok: true, status: 200, json: async () => ({ result: { structuredContent: { id: "msg_hello_1" } } }) };
    };

    const res = await sendTestGreeting({ home, message: "Hello Nick!", fetchImpl: mockFetch });
    assert.equal(res.ok, true);
    assert.equal(res.phoneConnected, true);
    assert.equal(res.phoneLive, true);
    assert.equal(res.spoken, "Hello Nick!");
    assert.equal(res.messageId, "msg_hello_1");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].tool, "presence");
    assert.equal(calls[1].tool, "tell");
    assert.equal(calls[1].args.spoken, "Hello Nick!");
    assert.equal(calls[1].auth, "Bearer jynx_test_secret_1234");

    // CLI argument parsing for `test`
    const parsed = parseArgs(["test", "Hi from CLI", "--json"]);
    assert.equal(parsed.command, "test");
    assert.equal(parsed.message, "Hi from CLI");
    assert.equal(parsed.json, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("multi-profile save, list, use, delete, and doctor visibility preserve distinct per-agent keys", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-profiles-"));
  const fakeHook = join(home, "src-hook.mjs");
  writeFileSync(fakeHook, "// hook\n");
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });

    // Configure Work setup with distinct per-agent keys + E2EE key
    const workSharedKey = "agt_work_shared_1111";
    const workClaudeKey = "agt_work_claude_2222";
    const workCodexKey = "agt_work_codex_3333";
    writeJynxConfig({ url: DEFAULT_MCP_URL, key: workSharedKey, e2eePublicKey: "WORK_PUBKEY_BASE64", home });
    configureTool("claude", { home, key: workClaudeKey, hookSource: fakeHook });
    configureTool("codex", { home, key: workCodexKey, hookSource: fakeHook });
    configureTool("opencode", { home, key: "" }); // OAuth mode
    // Restore shared work key + E2EE in ~/.jynx/config.json before snapshotting
    writeJynxConfig({ url: DEFAULT_MCP_URL, key: workSharedKey, e2eePublicKey: "WORK_PUBKEY_BASE64", home });

    const savedWork = saveProfile("Work", { home });
    assert.equal(savedWork.name, "work");
    assert.equal(savedWork.active, "work");
    assert.equal(savedWork.hasE2ee, true);
    assert.equal(savedWork.toolCount, 3);
    assert.equal(savedWork.keyHint, maskSecret(workSharedKey));

    // Configure Personal setup with different keys
    const personalSharedKey = "agt_pers_shared_9999";
    const personalClaudeKey = "agt_pers_claude_8888";
    const personalCodexKey = "agt_pers_codex_7777";
    configureTool("claude", { home, key: personalClaudeKey, hookSource: fakeHook });
    configureTool("codex", { home, key: personalCodexKey, hookSource: fakeHook });
    writeJynxConfig({ url: DEFAULT_MCP_URL, key: personalSharedKey, home });
    // Clear E2EE for personal profile
    writeFileSync(join(home, ".jynx", "config.json"), JSON.stringify({ url: DEFAULT_MCP_URL, key: personalSharedKey }));

    const savedPersonal = saveProfile("personal", { home });
    assert.equal(savedPersonal.name, "personal");
    assert.equal(savedPersonal.hasE2ee, false);

    // List profiles masks every secret
    const listed = listProfiles({ home });
    assert.equal(listed.active, "personal");
    assert.equal(listed.profiles.length, 2);
    const formatted = formatProfileList(listed);
    assert.match(formatted, /\* personal/);
    assert.match(formatted, /  work/);
    for (const rawSecret of [workSharedKey, workClaudeKey, workCodexKey, personalSharedKey, personalClaudeKey, personalCodexKey]) {
      assert.ok(!formatted.includes(rawSecret), `must not leak secret ${rawSecret}`);
    }

    // Dry-run switch to work does not mutate files
    const dryRes = useProfile("work", { home, dryRun: true, hookSource: fakeHook });
    assert.equal(dryRes.dryRun, true);
    assert.equal(inspectToolConfig("claude", home).keyHint, maskSecret(personalClaudeKey));

    // Switch back to work and verify every tool & ~/.jynx/config.json restored cleanly
    const usedWork = useProfile("work", { home, hookSource: fakeHook });
    assert.equal(usedWork.active, "work");
    assert.equal(usedWork.applied.length, 3);
    assert.equal(inspectToolConfig("claude", home).keyHint, maskSecret(workClaudeKey));
    assert.equal(inspectToolConfig("codex", home).keyHint, maskSecret(workCodexKey));
    assert.equal(inspectToolConfig("opencode", home).auth, "oauth");
    const restoredCfg = JSON.parse(readFileSync(join(home, ".jynx", "config.json"), "utf8"));
    assert.equal(restoredCfg.key, workSharedKey);
    assert.equal(restoredCfg.e2eePublicKey, "WORK_PUBKEY_BASE64");

    // Doctor surfaces active profile
    const report = await diagnoseSetup({ home, macAppPath: join(home, "NoMac.app") });
    assert.equal(report.profiles.active, "work");
    assert.equal(report.profiles.count, 2);
    assert.match(formatDoctorReport(report), /Profiles: active=work \(2 saved: personal, work\)/);

    // Delete personal profile and reject invalid profile names
    const delRes = deleteProfile("personal", { home });
    assert.equal(delRes.deleted, true);
    assert.deepEqual(delRes.remaining, ["work"]);
    assert.throws(() => normalizeProfileName("bad name!"), /Invalid profile name/);
    assert.throws(() => useProfile("missing", { home }), /Unknown profile/);

    // CLI argument parsing
    assert.deepEqual(
      { command: parseArgs(["profiles"]).command, action: parseArgs(["profiles"]).profileAction },
      { command: "profile", action: "list" },
    );
    const saveArgs = parseArgs(["profile", "save", "work", "--dry-run", "--json"]);
    assert.equal(saveArgs.command, "profile");
    assert.equal(saveArgs.profileAction, "save");
    assert.equal(saveArgs.profileName, "work");
    assert.equal(saveArgs.dryRun, true);
    assert.equal(saveArgs.json, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("QR encoder generates valid finder/timing/dark modules and compact Unicode terminal art", () => {
  const url = "https://api.getjynx.app/pair/ps_0123456789abcdef";
  const m = encodeQrMatrix(url);
  // 48 bytes fits Version 3 (29x29)
  assert.equal(m.length, 29);
  assert.equal(m[0].length, 29);
  // Top-left 7x7 finder outer border and 3x3 core
  assert.equal(m[0][0], 1);
  assert.equal(m[0][6], 1);
  assert.equal(m[1][1], 0);
  assert.equal(m[3][3], 1);
  // Top-right and bottom-left finders
  assert.equal(m[0][28], 1);
  assert.equal(m[28][0], 1);
  // Fixed dark module at (4*version + 9, 8) = (21, 8)
  assert.equal(m[21][8], 1);
  // Timing pattern alternates on row 6
  assert.equal(m[6][8], 1);
  assert.equal(m[6][9], 0);

  const ascii = renderQrUnicode(url);
  const lines = ascii.split("\n");
  assert.ok(lines.length >= 16 && lines.length <= 20);
  assert.match(ascii, /[\u2588\u2580\u2584 ]/);
  assert.throws(() => encodeQrMatrix("x".repeat(120)), /QR payload too long/);
});

test("defaultPairAgentName uses real harness display names instead of raw hostnames", () => {
  assert.equal(defaultPairAgentName(["antigravity"], "nicks-mbp.lan"), "Antigravity");
  assert.equal(defaultPairAgentName(["claude"], "nicks-mbp.lan"), "Claude Code");
  assert.equal(defaultPairAgentName(["cursor"], "nicks-mbp.lan"), "Grok Build");
  assert.equal(defaultPairAgentName(["claude", "antigravity"], "nicks-mbp.lan"), "Antigravity");
  assert.equal(defaultPairAgentName([], "nicks-mbp.lan"), "nicks-mbp");
  assert.equal(defaultPairAgentName([], "MacBook.local"), "MacBook");
});

test("pairWithCode and pairWithQr exchange pairing sessions cleanly and parse pair CLI flags", async () => {
  const calls = [];
  const fakeAgentKey = "agt_" + "0123456789abcdef_" + "a1b2c3d4".repeat(4);

  // 1. Direct 8-letter code redemption
  const codeRes = await pairWithCode({
    code: "ab cd-2345",
    url: "https://api.getjynx.app/mcp",
    name: "Nick MacBook",
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, agent_token: fakeAgentKey, mcp_url: "https://api.getjynx.app/mcp", agent_name: "Nick MacBook" }),
      };
    },
  });
  assert.equal(codeRes.ok, true);
  assert.equal(codeRes.agentToken, fakeAgentKey);
  assert.equal(calls[0].url, "https://api.getjynx.app/v1/pair/redeem");
  assert.equal(calls[0].body.code, "ABCD2345");

  // Rejects invalid code length locally without calling network
  const badCode = await pairWithCode({ code: "123", fetchImpl: async () => { throw new Error("should not call"); } });
  assert.equal(badCode.ok, false);
  assert.match(badCode.error, /8-letter/);

  // 2. QR pairing session -> pending -> approved
  let pollCount = 0;
  let seenSession = null;
  const qrRes = await pairWithQr({
    url: "https://api.getjynx.app/mcp",
    name: "Studio Mac",
    pollIntervalMs: 1,
    sleepImpl: async () => {},
    onSession: (s) => {
      seenSession = s;
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/v1/pair/sessions") && init.method === "POST") {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            session_id: "ps_0123456789abcdef",
            poll_token: "pt_secret_poll_tok",
            approve_url: "https://api.getjynx.app/pair/ps_0123456789abcdef",
            expires_at: Date.now() + 60_000,
            label: "Studio Mac",
          }),
        };
      }
      assert.equal(init.headers.Authorization, "Bearer pt_secret_poll_tok");
      pollCount++;
      if (pollCount === 1) {
        return { ok: true, status: 200, json: async () => ({ status: "pending", expires_at: Date.now() + 60_000 }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: "approved",
          agent_token: fakeAgentKey,
          mcp_url: "https://api.getjynx.app/mcp",
          agent_name: "Studio Mac",
        }),
      };
    },
  });
  assert.equal(qrRes.ok, true);
  assert.equal(qrRes.agentToken, fakeAgentKey);
  assert.equal(pollCount, 2);
  assert.equal(seenSession?.approveUrl, "https://api.getjynx.app/pair/ps_0123456789abcdef");
  assert.ok(seenSession?.qr.includes("\u2588"));

  // 3. CLI arg parsing for `pair`
  const parsed = parseArgs(["pair", "ABCD2345", "--name", "Work Mac", "--no-test", "--json"]);
  assert.equal(parsed.command, "pair");
  assert.equal(parsed.pairCode, "ABCD2345");
  assert.equal(parsed.name, "Work Mac");
  assert.equal(parsed.noTest, true);
  assert.equal(parsed.json, true);
});

test("Antigravity hook and sidecar skip raw prompt presence pings and prune archived conversations", async () => {
  // 1. Raw prompt fragments must never trigger fallback presence pings
  assert.equal(shouldPingPresenceName({ lastUserInput: "review this PR and fix anything you find" }, null), false);
  assert.equal(shouldPingPresenceName({ cwd: "/Users/nick/Apps/jynx" }, null), false);
  assert.equal(shouldPingPresenceName({ title: "Cloud Agents Mode" }, null), true);
  assert.equal(shouldPingPresenceName({ lastUserInput: "follow up" }, { name: "Cloud Agents Mode", agentNamed: true }), true);

  const home = mkdtempSync(join(tmpdir(), "jynx-ag-archive-"));
  try {
    const activeId = "4c214720-42d1-4c16-86f3-ee0fbdc4fc38";
    const archivedId = "e65eedd8-e035-46a5-9862-aa519e1c9d8d";

    // Seed both an active and an archived conversation in sessions.json + transcripts
    upsertSessionRegistry({ tool: "antigravity", id: activeId, name: "Cloud Agents Mode", alias: "Cloud Agents Mode", home });
    upsertSessionRegistry({ tool: "antigravity", id: archivedId, name: "Snooze PR review", alias: "Review this PR and fix anything", home });
    const regPath = join(home, ".jynx", "sessions.json");
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    doc.sessions[`antigravity:${activeId}`].agentNamed = true;
    doc.sessions[`antigravity:${archivedId}`].agentNamed = true;
    writeFileSync(regPath, JSON.stringify(doc, null, 2));

    const archivedLogDir = join(home, ".gemini", "antigravity", "brain", archivedId, ".system_generated", "logs");
    mkdirSync(archivedLogDir, { recursive: true });
    writeFileSync(join(archivedLogDir, "transcript.jsonl"), JSON.stringify({ tool: "jynx.tell", session: "Snooze PR review" }) + "\n");

    // 2. allowedIds blocks archived conversations in both registry and transcript lookups
    const allowedIds = new Set([activeId]);
    assert.equal(findRegisteredSession("Review this PR and fix anything", home)?.id, archivedId);
    assert.equal(findRegisteredSession("Review this PR and fix anything", home, { allowedIds }), null);
    assert.equal(findConversationByTranscriptSession("Snooze PR review", home, { allowedIds }), null);
    assert.equal(findRegisteredSession("Cloud Agents Mode", home, { allowedIds })?.id, activeId);

    // 3. syncLiveAntigravitySessions prunes archived conversations locally and PUTs only active ones to server
    let syncedPayload = null;
    const fakeFetch = async (url, opts) => {
      if (String(url).includes("ListConversations")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            conversations: [
              {
                id: activeId,
                metadata: { rootConversationId: activeId, createTime: "2026-12-20T09:00:00Z" },
                annotations: { title: "Jynx", archived: false },
                state: { updateTime: "2026-12-20T09:54:00Z", runState: "RUN_STATE_IDLE" },
              },
              {
                id: archivedId,
                metadata: { rootConversationId: archivedId, createTime: "2026-12-20T05:08:00Z" },
                annotations: { title: "PR Review and Bug Fix", archived: true },
                state: { updateTime: "2026-12-20T05:16:00Z", runState: "RUN_STATE_IDLE" },
              },
            ],
          }),
        };
      }
      if (String(url).endsWith("/v1/agent/sessions") && opts?.method === "PUT") {
        syncedPayload = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const res = await syncLiveAntigravitySessions(
      { url: "https://api.getjynx.app/mcp", key: "ac_agent_test" },
      {
        home,
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:55555", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        force: true,
        fetchImpl: fakeFetch,
      },
    );
    assert.equal(res.synced, true);
    assert.equal(res.live.length, 1);
    const after = JSON.parse(readFileSync(regPath, "utf8"));
    assert.ok(after.sessions[`antigravity:${activeId}`]);
    assert.equal(after.sessions[`antigravity:${activeId}`].name, "Cloud Agents Mode");
    assert.equal(after.sessions[`antigravity:${archivedId}`], undefined);
    assert.deepEqual(
      syncedPayload?.sessions?.map((s) => s.name),
      ["Cloud Agents Mode"],
    );
    assert.deepEqual(
      syncedPayload?.archived_sessions?.map((s) => s.name),
      ["Snooze PR review"],
    );

    // 4. Deleting the archived conversation in Antigravity sends deleted_sessions to Jynx server
    syncedPayload = null;
    const fakeFetchAfterDelete = async (url, opts) => {
      if (String(url).includes("ListConversations")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            conversations: [
              {
                id: activeId,
                metadata: { rootConversationId: activeId, createTime: "2026-12-20T09:00:00Z" },
                annotations: { title: "Jynx", archived: false },
                state: { updateTime: "2026-12-20T09:54:00Z", runState: "RUN_STATE_IDLE" },
              },
            ],
          }),
        };
      }
      if (String(url).endsWith("/v1/agent/sessions") && opts?.method === "PUT") {
        syncedPayload = JSON.parse(opts.body);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const resDel = await syncLiveAntigravitySessions(
      { url: "https://api.getjynx.app/mcp", key: "ac_agent_test" },
      {
        home,
        env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:55555", ANTIGRAVITY_CSRF_TOKEN: "tok" },
        prevSignature: res.signature,
        fetchImpl: fakeFetchAfterDelete,
      },
    );
    assert.equal(resDel.synced, true);
    assert.deepEqual(
      syncedPayload?.deleted_sessions?.map((s) => s.external_id),
      [archivedId],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("deriveCanonicalSessionTitle, resolveActiveProjectTarget, and createAntigravityConversation prevent duplicate sessions and inherit workspace projectId", async () => {
  assert.equal(
    deriveCanonicalSessionTitle("[NEW_SESSION] When sliding my thumb to open the side drawer it's extremely jittery"),
    "When sliding my thumb to open the side drawer it's extremely jittery",
  );
  assert.equal(
    deriveCanonicalSessionTitle("Hey Antigravity, can you please fix the side drawer jitter"),
    "Fix the side drawer jitter",
  );
  // Titles up to 120 chars stay intact and never chop mid-word.
  assert.equal(
    deriveCanonicalSessionTitle("Jynx Article Summarization Automations"),
    "Jynx Article Summarization Automations",
  );
  assert.equal(
    deriveCanonicalSessionTitle("Swipe to Delete Queued Messages"),
    "Swipe to Delete Queued Messages",
  );
  assert.equal(
    deriveCanonicalSessionTitle("Supercalifragilistic Comprehensive Authentication Architecture"),
    "Supercalifragilistic Comprehensive Authentication Architecture",
  );
  assert.deepEqual(
    buildNewConversationArgs("hello", "Side Drawer Jitter"),
    ["new-conversation", "--title=Side Drawer Jitter", "--", "hello"],
  );

  const home = mkdtempSync(join(tmpdir(), "jynx-proj-resolve-"));
  try {
    mkdirSync(join(home, ".jynx"), { recursive: true });
    const ideConvId = "5b8b52d0-53d5-4b08-8cbd-a5109f81dc87";
    const playgroundConvId = "16892d68-72f0-4686-8aae-8dc828de873e";
    writeFileSync(
      join(home, ".jynx", "sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: {
          [`antigravity:${playgroundConvId}`]: {
            tool: "antigravity",
            id: playgroundConvId,
            name: "Feedback On Today Tab",
            cwd: `/Users/nick/.gemini/antigravity/brain/${playgroundConvId}/scratch`,
            updatedAt: 2000,
          },
          [`antigravity:${ideConvId}`]: {
            tool: "antigravity",
            id: ideConvId,
            name: "Jynx Session Fix",
            cwd: "/Users/nick/Apps/jynx-server",
            updatedAt: 1500,
          },
        },
      }),
    );

    // Even though playground chat is newer, resolveActiveProjectTarget must pick the workspace-backed project.
    const liveConvs = [
      {
        id: playgroundConvId,
        projectId: "proj-playground",
        environmentId: "",
        summary: "Request from Jynx:",
        updatedAt: 2000,
      },
      {
        id: ideConvId,
        projectId: "proj-jynx-workspace",
        environmentId: "env-local",
        summary: "Look at the logs",
        updatedAt: 1500,
      },
    ];
    const resolved = await resolveActiveProjectTarget(liveConvs, { home, env: {} });
    assert.deepEqual(resolved, { projectId: "proj-jynx-workspace", environmentId: "env-local" });

    // Also skip Jynx-spawned chats when there is no sessions.json registry entry (both new and legacy summaries).
    const resolvedNoRegNew = await resolveActiveProjectTarget(liveConvs, { home: join(home, "empty-home"), env: {} });
    assert.deepEqual(resolvedNoRegNew, { projectId: "proj-jynx-workspace", environmentId: "env-local" });
    const resolvedNoRegLegacy = await resolveActiveProjectTarget(
      [
        { ...liveConvs[0], summary: "Live voice request from the user via Jynx AirPods:" },
        liveConvs[1],
      ],
      { home: join(home, "empty-home"), env: {} },
    );
    assert.deepEqual(resolvedNoRegLegacy, { projectId: "proj-jynx-workspace", environmentId: "env-local" });

    // createAntigravityConversation sends projectId + canonical title to ConversationService.
    let capturedBody = null;
    const fakeFetch = async (url, opts) => {
      assert.ok(String(url).endsWith("/product.v1.ConversationService/CreateConversation"));
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          conversation: {
            id: "new-conv-123",
            metadata: { projectId: "proj-jynx-workspace", rootConversationId: "new-conv-123" },
            annotations: { title: "Side Drawer Jitter" },
          },
        }),
      };
    };
    const created = await createAntigravityConversation({
      prompt: "Fix side drawer",
      title: "Side Drawer Jitter",
      projectId: "proj-jynx-workspace",
      environmentId: "env-local",
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:63917", ANTIGRAVITY_CSRF_TOKEN: "tok" },
      fetchImpl: fakeFetch,
    });
    assert.deepEqual(capturedBody, {
      prompt: [{ text: "Fix side drawer" }],
      projectId: "proj-jynx-workspace",
      environmentId: "env-local",
      title: "Side Drawer Jitter",
    });
    assert.deepEqual(created, {
      convId: "new-conv-123",
      title: "Side Drawer Jitter",
      projectId: "proj-jynx-workspace",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseArgs parses undo and checkpoints commands with flags", () => {
  const undoArgs = parseArgs(["undo", "my-app", "--dry-run", "--force", "--json"]);
  assert.equal(undoArgs.command, "undo");
  assert.equal(undoArgs.undoTarget, "my-app");
  assert.equal(undoArgs.dryRun, true);
  assert.equal(undoArgs.force, true);
  assert.equal(undoArgs.json, true);

  const listArgs = parseArgs(["undo", "list"]);
  assert.equal(listArgs.command, "undo");
  assert.equal(listArgs.list, true);

  const cpArgs = parseArgs(["checkpoints"]);
  assert.equal(cpArgs.command, "undo");
  assert.equal(cpArgs.list, true);
});

test("listCheckpoints and restoreTurnCheckpoint restore dirty pre-turn snapshots and preserve pre-existing untracked files", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-undo-cli-"));
  const repo = join(home, "my-repo");
  const cpDir = join(home, ".jynx", "checkpoints");
  mkdirSync(repo, { recursive: true });
  mkdirSync(cpDir, { recursive: true });

  try {
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@getjynx.app"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Jynx Test"], { cwd: repo });
    writeFileSync(join(repo, "index.js"), "export const v = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repo });
    const headSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

    // Dirty tracked file + pre-existing untracked file before turn started
    writeFileSync(join(repo, "index.js"), "export const v = 2;\n");
    writeFileSync(join(repo, "keep.txt"), "preexisting\n");
    const stashSha = execFileSync("git", ["-C", repo, "stash", "create"], { encoding: "utf8" }).trim();
    assert.ok(stashSha);

    const cpEntry = {
      version: 1,
      key: "cp1",
      sessionId: "sess-1",
      session: "My Repo",
      repoRoot: repo,
      cwd: repo,
      headSha,
      stashSha,
      untrackedFiles: ["keep.txt"],
      createdAt: 1700000000000,
    };
    writeFileSync(join(cpDir, "cp1.json"), JSON.stringify(cpEntry));
    writeFileSync(join(cpDir, "index.json"), JSON.stringify([{ key: "cp1", session: "My Repo", repoRoot: repo, createdAt: 1700000000000 }]));

    const listed = listCheckpoints({ home });
    assert.equal(listed.length, 1);
    assert.ok(formatCheckpointList(listed).includes("My Repo"));

    // Simulate agent editing tracked file + creating + staging a new file during the turn
    writeFileSync(join(repo, "index.js"), "export const v = 999;\n");
    writeFileSync(join(repo, "agent-junk.js"), "bad code\n");
    execFileSync("git", ["-C", repo, "add", "agent-junk.js"]);

    const dry = restoreTurnCheckpoint("My Repo", { home, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.ok(dry.restoredFiles.includes("index.js"));
    assert.ok(dry.removedUntrackedFiles.includes("agent-junk.js"));
    assert.equal(existsSync(join(repo, "agent-junk.js")), true);

    const restored = restoreTurnCheckpoint("My Repo", { home });
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(join(repo, "index.js"), "utf8"), "export const v = 2;\n");
    assert.equal(existsSync(join(repo, "agent-junk.js")), false);
    assert.equal(existsSync(join(repo, "keep.txt")), true, "pre-existing untracked files must be preserved");
    assert.equal(listCheckpoints({ home }).length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("patchCursorHooks and patchGeminiHooks wire PreToolUse and UserPromptSubmit parity cleanly", () => {
  const hookPath = "/Users/me/.jynx/hook.mjs";
  const cursor = patchCursorHooks({}, hookPath);
  assert.ok(cursor.hooks.stop.some((e) => e.command.includes("Stop")));
  assert.ok(cursor.hooks.beforeShellExecution.some((e) => e.command.includes("PreToolUse")));
  assert.ok(cursor.hooks.beforeSubmitPrompt.some((e) => e.command.includes("UserPromptSubmit")));
  const cursorRemoved = patchCursorHooks(cursor, hookPath, true);
  assert.equal(cursorRemoved.hooks, undefined);

  const gemini = patchGeminiHooks({}, hookPath);
  assert.ok(gemini.hooks.Notification.some((e) => e.hooks[0].command.includes("Notification")));
  assert.ok(gemini.hooks.BeforeAgent.some((e) => e.hooks[0].command.includes("UserPromptSubmit")));
  assert.ok(gemini.hooks.BeforeTool.some((e) => e.hooks[0].command.includes("PreToolUse")));
  assert.ok(gemini.hooks.BeforeTool.some((e) => e.matcher === "ask_user" && e.hooks[0].command.includes("AskQuestion") && e.hooks[0].timeout === 105));
  assert.ok(gemini.hooks.AfterAgent.some((e) => e.hooks[0].command.includes("Stop")));
  const geminiRemoved = patchGeminiHooks(gemini, hookPath, true);
  assert.equal(geminiRemoved.hooks, undefined);

  const claude = patchClaudeHooks({}, hookPath);
  assert.ok(
    claude.hooks.PreToolUse.some(
      (e) => e.matcher === "AskUserQuestion" && e.hooks[0].command.includes("AskQuestion") && e.hooks[0].timeout === 105,
    ),
  );
  const claudeRemoved = patchClaudeHooks(claude, hookPath, true);
  assert.equal(claudeRemoved.hooks, undefined);
});

test("installAntigravitySidecar wires PreInvocation and PreToolUse guard-hook parity", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-ag-guard-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    installAntigravitySidecar({ home });
    const hooksPath = join(home, ".gemini", "config", "hooks.json");
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
    const tracker = hooks["jynx-session-tracker"];
    assert.ok(tracker.PreInvocation?.[0]?.command.includes("AntigravityPreInvocation"));
    assert.ok(
      tracker.PreToolUse?.some(
        (e) =>
          e.matcher.includes("edit_file") &&
          e.hooks?.[0]?.command.includes("AntigravityPreTool") &&
          e.hooks?.[0]?.timeout === 105,
      ),
    );
    assert.ok(
      tracker.PreToolUse?.some(
        (e) =>
          e.matcher.includes("run_command") &&
          e.hooks?.[0]?.command.includes("AntigravityPreTool") &&
          e.hooks?.[0]?.timeout === 5,
      ),
    );
    assert.ok(
      tracker.PreToolUse?.some(
        (e) => e.matcher === "ask_question" && e.hooks?.[0]?.command.includes("AntigravityAskQuestion") && e.hooks?.[0]?.timeout === 105,
      ),
    );
    assert.ok(existsSync(join(home, ".gemini", "config", "sidecars", "jynx-voice-listener", "guard-hook.mjs")));
    assert.ok(existsSync(join(home, ".jynx", "session-history-sync.mjs")));
    assert.ok(existsSync(join(home, ".jynx", "node-path")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("installSyncRuntime, harness-keys profile isolation, doctor mixed-auth warnings, and Antigravity OAuth/external_id safety", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-sync-setup-"));
  const fakeHook = join(home, "hook.mjs");
  writeFileSync(fakeHook, "// hook\n");
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });

    // 1. installSyncRuntime writes session-history-sync.mjs and node-path, and uninstalls cleanly
    const syncRes = installSyncRuntime({ home, nodeBin: "/usr/local/bin/node" });
    assert.equal(syncRes.action, "installed");
    assert.equal(readFileSync(join(home, ".jynx", "node-path"), "utf8").trim(), "/usr/local/bin/node");
    assert.equal(existsSync(join(home, ".jynx", "session-history-sync.mjs")), true);

    // 2. Profile save/use isolates harness-keys.json
    writeJynxConfig({ url: DEFAULT_MCP_URL, key: "agt_work_mac", home });
    configureTool("claude", { url: DEFAULT_MCP_URL, key: "agt_work_claude", home, hookSource: fakeHook });
    saveProfile("work", { home });

    writeJynxConfig({ url: DEFAULT_MCP_URL, key: "agt_pers_mac", home });
    configureTool("claude", { url: DEFAULT_MCP_URL, key: "", home, force: true, hookSource: fakeHook }); // OAuth in personal
    saveProfile("personal", { home });

    // Switching to personal must NOT leave work's claude bearer key in harness-keys.json
    let hk = JSON.parse(readFileSync(join(home, ".jynx", "harness-keys.json"), "utf8"));
    assert.equal(hk.harnesses.claude, undefined);

    // Doctor warns on mixed OAuth native config + ~/.jynx/config.json split-agent hooks
    const doc = await diagnoseSetup({ home, macAppPath: join(home, "None.app") });
    assert.equal(doc.sessionSync.installed, true);
    assert.ok(doc.mixedAuthWarnings.some((w) => w.includes("claude")));
    assert.match(formatDoctorReport(doc), /Mixed Auth Warnings:/);

    // Switching back to work restores harness-keys.json
    useProfile("work", { home, hookSource: fakeHook });
    hk = JSON.parse(readFileSync(join(home, ".jynx", "harness-keys.json"), "utf8"));
    assert.equal(hk.harnesses.claude.key, "agt_work_claude");

    // 3. Shared Mac key passed to configureTool must NOT duplicate into harness-keys.json
    configureTool("codex", { url: DEFAULT_MCP_URL, key: "agt_work_mac", home, hookSource: fakeHook });
    hk = JSON.parse(readFileSync(join(home, ".jynx", "harness-keys.json"), "utf8"));
    assert.equal(hk.harnesses.codex, undefined);

    // 4. Antigravity sidecar loadConnection must NOT fall back to Mac's config.json when mcp_config.json is missing, corrupt, or OAuth
    assert.equal(loadConnection(home), null);
    writeFileSync(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: DEFAULT_MCP_URL } } }),
    );
    assert.equal(loadConnection(home), null);
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), "{corrupt");
    assert.equal(loadConnection(home), null);

    // 5. Antigravity hook & sidecar pass external_id on PUT /v1/agent/sessions
    writeFileSync(
      join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: DEFAULT_MCP_URL, headers: { Authorization: "Bearer agt_ag_test" } } } }),
    );
    const putPayloads = [];
    const fakeFetch = async (url, init) => {
      const u = String(url);
      if (u.includes("ListConversations")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            conversations: [
              { id: "conv-ext-1", annotations: { title: "Fix Sync" }, state: { runState: "RUN_STATE_RUNNING", updateTime: new Date().toISOString() } },
            ],
          }),
        };
      }
      if (u.endsWith("/v1/agent/sessions")) {
        putPayloads.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    await syncLiveAntigravitySessions({ url: DEFAULT_MCP_URL, key: "agt_ag_test" }, { home, env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999", ANTIGRAVITY_CSRF_TOKEN: "tok" }, fetchImpl: fakeFetch });
    assert.equal(putPayloads[0]?.sessions?.[0]?.external_id, "conv-ext-1");

    // validateSidecarControlMeta rejects unapproved project_id, unsafe mode keys, and flag injection
    assert.equal(validateSidecarControlMeta({ project_id: "not-approved" }, { home }).ok, false);
    assert.equal(validateSidecarControlMeta({ command: "--bad" }, { home }).ok, false);
    assert.equal(validateSidecarControlMeta({ mode_values: { sandbox_mode: "danger-full-access" } }, { home }).ok, false);

    // installSyncRuntime uninstall cleans up
    installSyncRuntime({ home, uninstall: true });
    assert.equal(existsSync(join(home, ".jynx", "session-history-sync.mjs")), false);
    assert.equal(existsSync(join(home, ".jynx", "node-path")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("handleAntigravitySessionCommands archives, restores, and deletes conversations natively via ConversationService and ACKs", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-ag-cmds-"));
  try {
    mkdirSync(join(home, ".jynx"), { recursive: true });
    const convDelId = "11111111-1111-4111-8111-111111111111";
    const convArchId = "22222222-2222-4222-8222-222222222222";
    const regPath = join(home, ".jynx", "sessions.json");
    writeFileSync(
      regPath,
      JSON.stringify({
        version: 1,
        sessions: {
          [`antigravity:${convDelId}`]: { tool: "antigravity", id: convDelId, name: "Stale Chat", updatedAt: 1000 },
          [`antigravity:${convArchId}`]: { tool: "antigravity", id: convArchId, name: "Archived Chat", updatedAt: 2000 },
        },
      }),
    );

    const calls = [];
    let archivedState = false;
    let deleted = false;
    const fakeFetch = async (url, opts) => {
      const u = String(url);
      const body = opts?.body ? JSON.parse(opts.body) : {};
      calls.push({ url: u, method: opts?.method || "GET", body });
      if (u.endsWith("/ListConversations")) {
        const convs = [];
        if (!deleted) {
          convs.push({
            id: convDelId,
            metadata: { rootConversationId: convDelId },
            annotations: { title: "Stale Chat", archived: false },
            state: { updateTime: "2026-12-24T00:00:00Z" },
          });
        }
        if (body.includeArchived || !archivedState) {
          convs.push({
            id: convArchId,
            metadata: { rootConversationId: convArchId },
            annotations: { title: "Archived Chat", archived: archivedState },
            state: { updateTime: "2026-12-24T00:00:01Z" },
          });
        }
        return { ok: true, status: 200, json: async () => ({ conversations: convs }) };
      }
      if (u.endsWith("/GetConversation")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: body.conversationId, annotations: { title: "Archived Chat", starred: true } }),
        };
      }
      if (u.endsWith("/UpdateConversation")) {
        archivedState = body.annotations?.archived === true;
        return { ok: true, status: 200, json: async () => ({}) };
      }
      if (u.endsWith("/DeleteConversation")) {
        deleted = true;
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const conn = { url: "https://api.getjynx.app/mcp", key: "agt_sidecar" };
    const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:54321", ANTIGRAVITY_CSRF_TOKEN: "csrf_tok" };

    // 1. Archive preserves existing annotations (starred: true), removes from active sessions.json, and ACKs
    const archRes = await handleAntigravitySessionCommands(
      conn,
      [{ id: "cmd_arch", action: "archive", session_name: "Archived Chat" }],
      { home, env, fetchImpl: fakeFetch },
    );
    assert.deepEqual(archRes.ackedIds, ["cmd_arch"]);
    const updateCall = calls.find((c) => c.url.endsWith("/UpdateConversation"));
    assert.deepEqual(updateCall.body.annotations, { title: "Archived Chat", starred: true, archived: true });
    assert.equal(archivedState, true);

    // 2. Unarchive sets archived: false
    const unarchRes = await handleAntigravitySessionCommands(
      conn,
      [{ id: "cmd_unarch", action: "unarchive", session_name: "Archived Chat" }],
      { home, env, fetchImpl: fakeFetch },
    );
    assert.deepEqual(unarchRes.ackedIds, ["cmd_unarch"]);
    assert.equal(archivedState, false);

    // 3. Delete calls DeleteConversation, removes from sessions.json, and ACKs
    const delRes = await handleAntigravitySessionCommands(
      conn,
      [{ id: "cmd_del", action: "delete", session_name: "Stale Chat" }],
      { home, env, fetchImpl: fakeFetch },
    );
    assert.deepEqual(delRes.ackedIds, ["cmd_del"]);
    assert.equal(deleted, true);
    const afterReg = JSON.parse(readFileSync(regPath, "utf8"));
    assert.equal(afterReg.sessions[`antigravity:${convDelId}`], undefined);
    assert.ok(calls.some((c) => c.url.endsWith("/v1/agent/session-commands/ack") && c.body.ids.includes("cmd_del")));

    // 4. Unreachable ConversationService leaves commands un-acked
    const offlineRes = await handleAntigravitySessionCommands(
      conn,
      [{ id: "cmd_off", action: "delete", session_name: "Archived Chat" }],
      { home, env: {}, fetchImpl: fakeFetch },
    );
    assert.deepEqual(offlineRes.ackedIds, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("registerVoiceSession agentNamed and buildVoicePrompt attachment context prevent session split", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-ag-lock-"));
  try {
    const convId = "conv-lock-1";
    registerVoiceSession({ id: convId, name: "Fix Session Bug", agentNamed: true, home, now: 1000 });
    registerVoiceSession({ id: convId, name: "Scratch", home, now: 2000 });
    const reg = JSON.parse(readFileSync(join(home, ".jynx", "sessions.json"), "utf8"));
    assert.equal(reg.sessions[`antigravity:${convId}`].name, "Fix Session Bug");
    assert.equal(reg.sessions[`antigravity:${convId}`].agentNamed, true);

    const prompt = buildVoicePrompt("[NEW_SESSION] Check these", "Fix Session Bug", null, [
      "- /tmp/a/img1.png (image/png, 1024 bytes)",
      "- /tmp/a/spec.pdf (application/pdf, 2048 bytes)",
    ]);
    assert.ok(prompt.includes('Pass `session: "Fix Session Bug"`'));
    assert.ok(prompt.includes("/tmp/a/img1.png"));
    assert.ok(prompt.includes("/tmp/a/spec.pdf"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("provisionWithSetupToken writes per-harness and companion key files and non-secret config.json", async () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-provision-"));
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });

    let calledBody = null;
    const fetchMock = async (url, init) => {
      assert.ok(String(url).endsWith("/v1/pair/provision"));
      calledBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            mcp_url: "https://api.getjynx.app/mcp",
            e2ee_public_key: "pub_e2ee_abc",
            agents: {
              antigravity: { id: "agt_1", name: "Antigravity", harness_id: "antigravity", key: "ac_agent_ag_key" },
              claude: { id: "agt_2", name: "Claude Code", harness_id: "claude", key: "ac_agent_claude_key" },
            },
            companion: { id: "agt_3", name: "Mac", key: "ac_agent_mac_key" },
            skipped: [],
          };
        },
      };
    };

    const res = await provisionWithSetupToken({
      token: "jynx_setup_0123456789abcdef_" + "a".repeat(64),
      home,
      plat: "darwin",
      fetchImpl: fetchMock,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calledBody.harnesses.sort(), ["antigravity", "claude"]);
    assert.equal(calledBody.companion, "mac");

    // Non-secret config.json (no bearer key)
    const sharedCfg = JSON.parse(readFileSync(join(home, ".jynx", "config.json"), "utf8"));
    assert.equal(sharedCfg.url, "https://api.getjynx.app/mcp");
    assert.equal(sharedCfg.e2eePublicKey, "pub_e2ee_abc");
    assert.equal(sharedCfg.key, undefined);

    // Separate per-principal 0600 key files
    assert.equal(JSON.parse(readFileSync(join(home, ".jynx", "keys", "antigravity.json"), "utf8")).key, "ac_agent_ag_key");
    assert.equal(JSON.parse(readFileSync(join(home, ".jynx", "keys", "claude.json"), "utf8")).key, "ac_agent_claude_key");
    assert.equal(JSON.parse(readFileSync(join(home, ".jynx", "keys", "companion.json"), "utf8")).key, "ac_agent_mac_key");

    // Re-running without --force preserves already-paired keys without making another provision call
    const second = await provisionWithSetupToken({
      token: "jynx_setup_0123456789abcdef_" + "b".repeat(64),
      home,
      plat: "darwin",
      fetchImpl: async () => { throw new Error("should not call server when all keys exist"); },
    });
    assert.equal(second.ok, true);
    assert.equal(second.alreadyConfigured, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("hasScriptChangedOnDisk detects updated sidecar script mtime for auto-reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "jynx-sidecar-mtime-"));
  try {
    const file = join(dir, "listener.mjs");
    writeFileSync(file, "// v1\n");
    const initialMtime = statSync(file).mtimeMs;
    assert.equal(hasScriptChangedOnDisk(file, initialMtime), false);
    const futureSec = Math.floor(Date.now() / 1000) + 10;
    utimesSync(file, futureSec, futureSec);
    assert.equal(hasScriptChangedOnDisk(file, initialMtime), true);
    assert.equal(hasScriptChangedOnDisk(join(dir, "missing.mjs"), initialMtime), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity hook and sidecar preserve camelCase brand names and remember archived agent-chosen titles", async () => {
  assert.equal(hookFriendlySessionName("iPhone log upgrades"), "iPhone log upgrades");
  assert.equal(hookFriendlySessionName("iOS audio fix"), "iOS audio fix");
  assert.equal(hookFriendlySessionName("voice listening fix"), "Voice listening fix");
  assert.equal(deriveCanonicalSessionTitle("iPhone log upgrades"), "iPhone log upgrades");

  const home = mkdtempSync(join(tmpdir(), "jynx-ag-hook-known-"));
  const prevFetch = globalThis.fetch;
  try {
    mkdirSync(join(home, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(home, ".jynx", "keys", "antigravity.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "ac_agent_hook_test" }),
    );
    const convId = "afc0860c-a23c-40a1-a00c-011bb1f54ed3";
    upsertSessionRegistry({
      tool: "antigravity",
      id: convId,
      name: "Share to Jynx",
      agentNamed: true,
      home,
    });

    const syncedBodies = [];
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("ListConversations")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            conversations: [
              {
                id: convId,
                metadata: { rootConversationId: convId, createTime: "2026-12-30T07:00:00Z" },
                annotations: {
                  title: "I should be able to share to Jynx from things like my photos app",
                  archived: true,
                },
                state: { updateTime: "2026-12-30T07:21:00Z", runState: "RUN_STATE_IDLE" },
              },
            ],
          }),
        };
      }
      if (String(url).endsWith("/v1/agent/sessions") && init?.method === "PUT") {
        syncedBodies.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    };

    const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:55556", ANTIGRAVITY_CSRF_TOKEN: "tok" };
    // First hook sync removes convId from sessions.json and persists "Share to Jynx" in antigravity-known-sessions.json
    const first = await hookSyncLiveAntigravitySessions({ home, env });
    assert.equal(first, true);
    assert.deepEqual(
      syncedBodies[0].archived_sessions.map((s) => s.name),
      ["Share to Jynx"],
    );

    // Second hook sync after convId is gone from sessions.json must STILL report "Share to Jynx" (not raw title)
    const second = await hookSyncLiveAntigravitySessions({ home, env });
    assert.equal(second, true);
    assert.deepEqual(
      syncedBodies[1].archived_sessions.map((s) => s.name),
      ["Share to Jynx"],
    );

    const known = JSON.parse(readFileSync(join(home, ".jynx", "antigravity-known-sessions.json"), "utf8"));
    assert.equal(known.sessions[convId].name, "Share to Jynx");
    assert.equal(known.sessions[convId].archived, true);
  } finally {
    globalThis.fetch = prevFetch;
    rmSync(home, { recursive: true, force: true });
  }
});
