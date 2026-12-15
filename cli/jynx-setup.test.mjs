import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configureTool, DEFAULT_MCP_URL, detectTools, installAntigravitySidecar, installSkill, installVoiceRules, normalizeTool, patchClaudeHooks, patchCodexToml, SUPPORTED_TOOLS, writeJynxConfig } from "./jynx-setup.mjs";
import { buildVoicePrompt, extractConversationId, findRegisteredSession, loadConnection, registerVoiceSession, shortTitle, shouldContinueConversation, wantsNewSession } from "./jynx-antigravity-sidecar.mjs";
import { deriveSessionName, upsertSessionRegistry } from "./jynx-antigravity-hook.mjs";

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
