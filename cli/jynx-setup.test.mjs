import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  configureTool,
  DEFAULT_MCP_URL,
  detectTools,
  diagnoseSetup,
  formatDoctorReport,
  inspectToolConfig,
  installAntigravitySidecar,
  installSkill,
  installVoiceRules,
  maskSecret,
  normalizeTool,
  parseArgs,
  patchClaudeHooks,
  patchCodexToml,
  sendTestGreeting,
  SUPPORTED_TOOLS,
  writeJynxConfig,
} from "./jynx-setup.mjs";
import { buildVoicePrompt, extractConversationId, findConversationByTranscriptSession, findRegisteredSession, loadConnection, registerVoiceSession, shortTitle, shouldContinueConversation, wantsNewSession } from "./jynx-antigravity-sidecar.mjs";
import { deriveSessionName, extractJynxSessionAlias, upsertSessionRegistry } from "./jynx-antigravity-hook.mjs";

test("detectTools finds installed agent directories in a home directory", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-cli-"));
  try {
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".cursor"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".codeium", "windsurf"), { recursive: true });
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    assert.deepEqual(detectTools(home), ["claude", "grok-build", "codex", "windsurf", "opencode"]);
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
    assert.ok(skillRes.files.some((f) => f.endsWith("/.agents/skills/jynx-setup/SKILL.md")));
    assert.ok(skillRes.files.some((f) => f.endsWith("/.claude/skills/jynx-setup/SKILL.md")));
    assert.ok(skillRes.files.some((f) => f.endsWith("/.gemini/config/skills/jynx-setup/SKILL.md")));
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
    assert.equal(shortTitle("Look up news.com.au (or maybe: news dot com)"), "Voice: Look up news.com.au");
    assert.ok(buildVoicePrompt("Check news.com.au").includes("jynx.tell"));
    assert.equal(extractConversationId('{"conversation":{"id":"11111111-2222-3333-4444-555555555555"}}'), "11111111-2222-3333-4444-555555555555");
    assert.equal(shouldContinueConversation("also check Hacker News", { convId: "c1", at: 1000 }, 2000), true);
    assert.equal(shouldContinueConversation("start a new chat about billing", { convId: "c1", at: 1000 }, 2000), false);
    assert.equal(shouldContinueConversation("Check news.com.au", { convId: "c1", at: 1000 }, 2000), false);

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

    // 4. deriveSessionName prefers prompt/title over generic folder duplicates
    assert.equal(
      deriveSessionName({ cwd: "/Users/nick/Apps/jynx-server", lastUserInput: "Schedule Product Hunt launch for Dec 25" }, "Jynx server"),
      "Schedule Product Hunt launch for Dec",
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
