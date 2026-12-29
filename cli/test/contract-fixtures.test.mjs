import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearDeletedSession,
  isSessionDeleted,
  parseDeletedSessionsDocument,
  readDeletedSessions,
  recordDeletedSession,
} from "../core/fs-atomic.mjs";
import {
  deletedSessionsPath,
  nameFilePath,
  resolvePrincipalKey,
  sanitizeSessionId,
  SENSITIVE_PATH,
  stopFilePath,
  vsCodeUserDir,
} from "../core/paths.mjs";
import {
  classifyFailure,
  decryptFromPhone,
  encryptBoundedForPhone,
  encryptForPhone,
  redactSecrets,
  validateControlMeta,
} from "../core/security.mjs";
import { GENERIC_MCP_ADAPTER, getHarnessAdapter } from "../harnesses/adapters.mjs";
import {
  applySttCorrections,
  canonicalHarnessId,
  detectActiveHarnessesFromProcesses,
  detectCompanion,
  getAllBackupModelChains,
  getCrossHarnessFailoverOrder,
  getHarnessDisplayName,
  inferHarnessFromAgentName,
  normalizeHarnessId,
  resolveDefaultHarness,
  resolveHarnessId,
  resolveSpokenHarness,
} from "../harnesses/registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_DIR = join(HERE, "..");
const SPEC_DIR = join(CLI_DIR, "..", "spec");

const fixtures = JSON.parse(readFileSync(join(SPEC_DIR, "contract-fixtures.json"), "utf8"));

test("cli/harnesses.json is byte-identical to spec/harnesses.json", () => {
  const specBytes = readFileSync(join(SPEC_DIR, "harnesses.json"));
  const cliBytes = readFileSync(join(CLI_DIR, "harnesses.json"));
  assert.equal(Buffer.compare(specBytes, cliBytes), 0, "cli/harnesses.json must be byte-identical to spec/harnesses.json");
});

test("spec/contract-fixtures.json: aliasNormalization", () => {
  for (const row of fixtures.aliasNormalization) {
    assert.equal(canonicalHarnessId(row.input), row.expectedCanonicalId, `canonicalHarnessId(${JSON.stringify(row.input)})`);
    assert.equal(resolveHarnessId(row.input), row.expectedResolvedId, `resolveHarnessId(${JSON.stringify(row.input)})`);
    assert.equal(getHarnessDisplayName(row.input), row.expectedDisplayName, `getHarnessDisplayName(${JSON.stringify(row.input)})`);
  }
  // normalizeHarnessId preserves unknown custom slugs by default and supports fallbackToGeneric
  assert.equal(normalizeHarnessId("cursor"), "grok-build");
  assert.equal(normalizeHarnessId("cursor-agent"), "grok-build");
  assert.equal(normalizeHarnessId("grok_build"), "grok-build");
  assert.equal(normalizeHarnessId("claude_code"), "claude");
  assert.equal(normalizeHarnessId("copilot"), "vscode");
  assert.equal(normalizeHarnessId("roo-code"), "roo");
  assert.equal(normalizeHarnessId("gemini-cli"), "gemini");
  assert.equal(normalizeHarnessId("agy"), "antigravity");
  assert.equal(normalizeHarnessId("custom-agent-xyz"), "custom-agent-xyz");
  assert.equal(normalizeHarnessId("custom-agent-xyz", { fallbackToGeneric: true }), "generic-mcp");
  assert.equal(normalizeHarnessId("generic-mcp"), "generic-mcp");
});

test("spec/contract-fixtures.json: sttCorrections and spokenResolution", () => {
  for (const row of fixtures.sttCorrections) {
    assert.equal(applySttCorrections(row.input), row.expected, `applySttCorrections(${JSON.stringify(row.input)})`);
  }
  for (const row of fixtures.spokenResolution) {
    assert.equal(resolveSpokenHarness(row.input), row.expectedId, `resolveSpokenHarness(${JSON.stringify(row.input)})`);
  }
  // inferHarnessFromAgentName handles all 11 harnesses and never misclassifies Claude Desktop as claude
  assert.equal(inferHarnessFromAgentName("Claude Desktop"), "claude-desktop");
  assert.equal(inferHarnessFromAgentName("Personal Claude Desktop"), "claude-desktop");
  assert.equal(inferHarnessFromAgentName("Claude Code"), "claude");
  assert.equal(inferHarnessFromAgentName("Grok Build"), "grok-build");
  assert.equal(inferHarnessFromAgentName("Cursor"), "grok-build");
  assert.equal(inferHarnessFromAgentName("VS Code Copilot"), "vscode");
  assert.equal(inferHarnessFromAgentName("Roo Code"), "roo");
  assert.equal(inferHarnessFromAgentName("Cline"), "cline");
  assert.equal(inferHarnessFromAgentName("Windsurf"), "windsurf");
  assert.equal(inferHarnessFromAgentName("OpenCode"), "opencode");
  assert.equal(inferHarnessFromAgentName("Gemini CLI"), "gemini");
  assert.equal(inferHarnessFromAgentName("Codex"), "codex");
  assert.equal(inferHarnessFromAgentName("Antigravity"), "antigravity");
});

test("spec/contract-fixtures.json: companionDetection", () => {
  for (const row of fixtures.companionDetection) {
    const actual = detectCompanion({
      name: row.name,
      agentId: row.agentId || "",
      harnessId: row.harnessId || "",
    });
    assert.equal(actual.isCompanion, row.expectedIsCompanion, `isCompanion for ${JSON.stringify(row)}`);
    assert.equal(actual.companionId, row.expectedCompanionId, `companionId for ${JSON.stringify(row)}`);
    assert.equal(actual.isMacOS, row.expectedIsMacOS, `isMacOS for ${JSON.stringify(row)}`);
  }
  // Spec-aligned edge cases: any non-empty harnessId (including generic-mcp/custom-mcp) is non-companion,
  // and single-word harness aliases must not falsely exclude companion names like "Gemini MacBook Pro".
  assert.deepEqual(detectCompanion({ name: "My Mac", harnessId: "generic-mcp" }), {
    isCompanion: false,
    companionId: null,
    isMacOS: false,
  });
  assert.deepEqual(detectCompanion({ name: "My Mac", harnessId: "custom-mcp" }), {
    isCompanion: false,
    companionId: null,
    isMacOS: false,
  });
  assert.deepEqual(detectCompanion({ name: "Gemini MacBook Pro" }), {
    isCompanion: true,
    companionId: "mac",
    isMacOS: true,
  });
  assert.deepEqual(detectCompanion({ name: "Personal Claude Desktop" }), {
    isCompanion: false,
    companionId: null,
    isMacOS: false,
  });
});

test("spec/contract-fixtures.json: deletedSessions v2 + legacy MacApp compatibility", () => {
  for (const row of fixtures.deletedSessions) {
    const parsed = parseDeletedSessionsDocument(row.document);
    assert.equal(parsed.version, 2, row.name);
    assert.deepEqual(parsed.deleted, row.expectedDeletedByKey, `${row.name}: deleted`);
    assert.deepEqual(parsed.legacyDeletedNames, row.expectedLegacyDeletedNames, `${row.name}: legacyDeletedNames`);
  }

  // Round-trip write v2 + read legacy MacApp ids/names
  const home = mkdtempSync(join(tmpdir(), "jynx-del-v2-"));
  try {
    const dir = join(home, ".jynx");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      deletedSessionsPath(dir),
      JSON.stringify({
        version: 1,
        ids: { "cursor:chat-1": Date.now() },
        names: { "claude:auth fix": Date.now() },
      }),
    );
    assert.equal(isSessionDeleted("grok-build", "chat-1", home), true);
    assert.equal(isSessionDeleted("cursor", "chat-1", home), true);

    const written = recordDeletedSession("codex", "rollout-99", home);
    assert.equal(written.version, 2);
    const onDisk = JSON.parse(readFileSync(deletedSessionsPath(dir), "utf8"));
    assert.equal(onDisk.version, 2);
    assert.ok(onDisk.deleted["grok-build:chat-1"] > 0);
    assert.ok(onDisk.deleted["codex:rollout-99"] > 0);
    assert.equal(readDeletedSessions(home).deleted["codex:rollout-99"], onDisk.deleted["codex:rollout-99"]);

    assert.equal(clearDeletedSession("codex", "rollout-99", home), true);
    assert.equal(isSessionDeleted("codex", "rollout-99", home), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("spec/contract-fixtures.json: idSanitizer", () => {
  for (const row of fixtures.idSanitizer) {
    assert.equal(sanitizeSessionId(row.input), row.expectedSanitized);
    assert.equal(stopFilePath(row.input, "/state"), join("/state", row.expectedStopFile));
    assert.equal(nameFilePath(row.input, "/state"), join("/state", row.expectedNameFile));
  }
});

test("spec/contract-fixtures.json: fallbackResolution", () => {
  for (const row of fixtures.fallbackResolution) {
    const actual = resolveDefaultHarness({
      explicitDefault: row.explicitDefault,
      activeHarnesses: row.activeHarnesses,
      installedHarnesses: row.installedHarnesses,
    });
    assert.equal(actual, row.expectedId, `fallbackResolution:${row.name}`);
  }
});

test("spec/contract-fixtures.json: processDetection", () => {
  for (const row of fixtures.processDetection) {
    const actual = detectActiveHarnessesFromProcesses(row.processLines, row.installedExtensions);
    assert.deepEqual(actual, row.expectedActive, `processDetection:${row.name}`);
  }
});

test("cli/core/paths.mjs dynamically protects ALL harness configDirs & sensitivePathSegments and resolves principal keys", () => {
  const sensitivePaths = [
    "/Users/me/.claude/settings.json",
    "/Users/me/.claude.json",
    "/Users/me/.codex/config.toml",
    "/Users/me/.cursor/mcp.json",
    "/Users/me/.gemini/settings.json",
    "/Users/me/.gemini/config/mcp_config.json",
    "/Users/me/.gemini/antigravity/settings.json",
    "/Users/me/.config/opencode/opencode.json",
    "/Users/me/.codeium/windsurf/mcp_config.json",
    "/Users/me/.codeium/token",
    "/Users/me/Library/Application Support/Code/User/mcp.json",
    "/Users/me/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    "/Users/me/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
    "/Users/me/Library/Application Support/Claude/claude_desktop_config.json",
    "/Users/me/.ssh/id_rsa",
    "/Users/me/app/.env.production",
    "C:\\Users\\me\\.codex\\config.toml",
  ];
  for (const p of sensitivePaths) {
    assert.equal(SENSITIVE_PATH.test(p), true, `SENSITIVE_PATH must match ${p}`);
  }
  for (const benign of ["/Users/me/app/src/index.ts", "/Users/me/app/src/cursor.ts", "/Users/me/app/gemini.md"]) {
    assert.equal(SENSITIVE_PATH.test(benign), false, `SENSITIVE_PATH must NOT match ${benign}`);
  }

  // vsCodeUserDir handles win32 APPDATA
  assert.equal(vsCodeUserDir("C:\\Users\\me", "win32", { APPDATA: "D:\\CustomRoaming" }), join("D:\\CustomRoaming", "Code", "User"));

  // resolvePrincipalKey checks keys/<harness>.json, keys/companion.json, config.json, harness-keys.json, and native MCP configs
  const home = mkdtempSync(join(tmpdir(), "jynx-pkey-"));
  try {
    mkdirSync(join(home, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(home, ".jynx", "keys", "codex.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_codex_key" }),
    );
    writeFileSync(
      join(home, ".jynx", "keys", "companion.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_companion_key" }),
    );
    assert.equal(resolvePrincipalKey("codex", { home })?.key, "agt_codex_key");
    assert.equal(resolvePrincipalKey("companion", { home })?.key, "agt_companion_key");
    assert.equal(resolvePrincipalKey("", { home, allowAnyHarnessFallback: true })?.key, "agt_companion_key");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("cli/core/security.mjs and cli/harnesses/adapters.mjs expose unified helpers and generic-mcp adapter", () => {
  const generic = getHarnessAdapter("unknown-mcp-client");
  assert.equal(generic.id, "generic-mcp");
  assert.equal(generic, GENERIC_MCP_ADAPTER);
  assert.equal(generic.isRemoteMcpOnly, true);

  const chains = getAllBackupModelChains();
  assert.ok(Array.isArray(chains.claude) && chains.claude.length > 0);
  assert.ok(Array.isArray(chains["grok-build"]) && chains["grok-build"].length > 0);
  assert.ok(getCrossHarnessFailoverOrder().includes("antigravity"));

  assert.equal(validateControlMeta({ mode_values: { dangerously_skip_permissions: true } }).ok, false);
  assert.equal(classifyFailure("HTTP 429 rate_limit_error").category, "rate_limit");
  assert.equal(redactSecrets("Bearer abcdefghijklmnopqrstuvwxyz123456"), "Bearer [REDACTED:BEARER_TOKEN]");
  assert.equal(existsSync(join(CLI_DIR, "harnesses.json")), true);
});
