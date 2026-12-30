import assert from "node:assert/strict";
import { createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acquireFileLock,
  atomicWriteJsonSync,
  CLI_VERSION,
  detectInstalledHookVersion,
  discoverHarnessCapabilities,
  discoverLiveAntigravityModels,
  encryptBoundedForPhone,
  isAntigravitySubagentTranscript,
  opaqueProjectId,
  parseAntigravityModelAndEffort,
  readCliVersion,
  readCursorFile,
  readJsonlTailIncremental,
  redactAndWithholdSensitive,
  redactSecrets,
  resolveHarnessConnection,
  runHistorySyncSweep,
  sanitizeTurnText,
  syncHarnessHistory,
  truncateUtf8Bytes,
  updateSessionsRegistry,
  writeHarnessKey,
} from "./session-history-sync.mjs";

function decryptEnvelope(sealed, privateKey) {
  assert.ok(sealed.startsWith("JYNX_E2EE_V1:"));
  const env = JSON.parse(Buffer.from(sealed.slice("JYNX_E2EE_V1:".length), "base64").toString("utf8"));
  const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
  const ephPub = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(env.epk, "base64")]), format: "der", type: "spki" });
  const shared = diffieHellman({ privateKey, publicKey: ephPub });
  const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
  const ctAndTag = Buffer.from(env.ct, "base64");
  const decipher = createDecipheriv("aes-256-gcm", symKey, Buffer.from(env.nonce, "base64"));
  decipher.setAuthTag(ctAndTag.subarray(ctAndTag.length - 16));
  return Buffer.concat([decipher.update(ctAndTag.subarray(0, ctAndTag.length - 16)), decipher.final()]).toString("utf8");
}

test("atomicWriteJsonSync and acquireFileLock enforce permissions, symlinks, and stale lock reclaim", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-lock-"));
  try {
    const privDir = join(tmp, ".jynx");
    const target = join(privDir, "test.json");
    atomicWriteJsonSync(target, { ok: true }, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { ok: true });
    if (process.platform !== "win32") {
      assert.equal(statSync(privDir).mode & 0o777, 0o700);
      assert.equal(statSync(target).mode & 0o777, 0o600);
    }

    // Refuse symlinks
    const symTarget = join(tmp, "sym.json");
    symlinkSync(target, symTarget);
    assert.throws(() => atomicWriteJsonSync(symTarget, { bad: true }), /Refusing symlink/);

    // Exclusive O_CREAT|O_EXCL lock + nonce release check
    const lockPath = join(privDir, "sweep.lock");
    const lock1 = acquireFileLock(lockPath, { ttlMs: 40_000, waitMs: 0 });
    assert.ok(lock1);
    const lock2 = acquireFileLock(lockPath, { ttlMs: 40_000, waitMs: 0 });
    assert.equal(lock2, null);
    lock1.release();
    assert.equal(existsSync(lockPath), false);

    // Reclaim stale lock from dead PID / expired mtime
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, nonce: "dead", ts: Date.now() - 60_000 }));
    const oldDate = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldDate, oldDate);
    const lock3 = acquireFileLock(lockPath, { ttlMs: 40_000, waitMs: 0 });
    assert.ok(lock3);
    lock3.release();

    // Refuse symlinked lockfile
    symlinkSync(target, lockPath);
    assert.equal(acquireFileLock(lockPath, { ttlMs: 40_000, waitMs: 0 }), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("updateSessionsRegistry performs locked atomic updates cleanly", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-reg-"));
  try {
    updateSessionsRegistry(tmp, (doc) => {
      doc.sessions["claude:s1"] = { tool: "claude", id: "s1", name: "First", updatedAt: 100 };
      return doc;
    });
    updateSessionsRegistry(tmp, (doc) => {
      doc.sessions["codex:s2"] = { tool: "codex", id: "s2", name: "Second", updatedAt: 200 };
      return doc;
    });
    const final = JSON.parse(readFileSync(join(tmp, ".jynx", "sessions.json"), "utf8"));
    assert.equal(final.sessions["claude:s1"].name, "First");
    assert.equal(final.sessions["codex:s2"].name, "Second");
    assert.equal(existsSync(join(tmp, ".jynx", "sessions.lock")), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("readJsonlTailIncremental bounds tail reads, handles partial lines, skips >256KB lines, and is monotonic", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-tail-"));
  try {
    const file = join(tmp, "chat.jsonl");
    const bigOldLines = Array.from({ length: 1200 }, (_, i) =>
      JSON.stringify({ id: `old-${i}`, text: "x".repeat(600) }),
    ).join("\n");
    const oversizedLine = JSON.stringify({ id: "huge", text: "Z".repeat(270 * 1024) });
    const recentLines = Array.from({ length: 5 }, (_, i) =>
      JSON.stringify({ id: `new-${i}`, text: `msg-${i}` }),
    ).join("\n");

    writeFileSync(file, `${bigOldLines}\n${oversizedLine}\n${recentLines}\n{"id":"torn"`);

    const pass1 = readJsonlTailIncremental(file, null, { maxTailBytes: 16 * 1024, expandedTailBytes: 32 * 1024, minTurns: 3 });
    assert.equal(pass1.unchanged, false);
    assert.ok(pass1.records.some((r) => r.id === "new-0"));
    assert.ok(pass1.records.some((r) => r.id === "new-4"));
    assert.ok(!pass1.records.some((r) => r.id === "huge"), "oversized >256KB line must be skipped");
    assert.ok(!pass1.records.some((r) => r.id === "torn"), "incomplete line without newline must wait");

    // Unchanged stat check skips file
    const passUnchanged = readJsonlTailIncremental(file, pass1.cursor);
    assert.equal(passUnchanged.unchanged, true);

    // Completing the torn line advances byteOffset monotonically
    writeFileSync(file, `,"text":"completed"}\n`, { flag: "a" });
    const pass2 = readJsonlTailIncremental(file, pass1.cursor);
    assert.equal(pass2.unchanged, false);
    assert.equal(pass2.records.length, 1);
    assert.equal(pass2.records[0].id, "torn");
    assert.ok(pass2.cursor.byteOffset > pass1.cursor.byteOffset);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("always-on redactSecrets and sanitizeTurnText scrub secrets, sensitive paths, and Jynx wrappers", () => {
  const prevEnv = process.env.JYNX_REDACT_SECRETS;
  process.env.JYNX_REDACT_SECRETS = "0"; // Must be ignored in session-history-sync.mjs
  try {
    const sample = [
      '{"api_key": "super_secret_json_val"}',
      "ADMIN_KEY=admin_val_123456",
      "DATABASE_URL=postgres://db.internal:5432/prod",
      "whsec_1234567890abcdef1234",
      "hf_abcdefghijklmnopqrstuvwxyz",
      "npm_abcdefghijklmnopqrstuvwxyz",
      "pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA",
      "sbp_0123456789abcdef0123456789abcdef",
      "SG.abcdefghijklmnop.qrstuvwxyz123456",
      "ya29.a0AfH6SMBx1234567890abcdefghij",
      "Cookie: session=abc123; csrf=xyz",
      "x-api-key: key_987654321",
      "x-antigravity-csrf-token: csrf_token_secret",
      "-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----",
    ].join("\n");
    const scrubbed = redactSecrets(sample);
    for (const secret of [
      "super_secret_json_val",
      "admin_val_123456",
      "postgres://db.internal:5432/prod",
      "whsec_1234567890abcdef1234",
      "hf_abcdefghijklmnopqrstuvwxyz",
      "npm_abcdefghijklmnopqrstuvwxyz",
      "pypi-AgEIcHlwaS5vcmcCJDEyMzQ1Njc4OTA",
      "sbp_0123456789abcdef0123456789abcdef",
      "SG.abcdefghijklmnop.qrstuvwxyz123456",
      "ya29.a0AfH6SMBx1234567890abcdefghij",
      "session=abc123",
      "key_987654321",
      "csrf_token_secret",
      "BEGIN PGP PRIVATE KEY BLOCK",
    ]) {
      assert.ok(!scrubbed.includes(secret), `Secret leaked: ${secret}`);
    }

    const withPath = redactAndWithholdSensitive("Read /Users/nick/.ssh/id_rsa and /app/.env.local");
    assert.ok(!withPath.includes(".ssh/id_rsa"));
    assert.ok(!withPath.includes(".env.local"));
    assert.ok(withPath.includes("[REDACTED:SENSITIVE_PATH]"));

    const wrappedNew = sanitizeTurnText(
      'Request from Jynx:\n"Fix the auth tests"\n\nInstructions:\n1. Call `jynx.status`\n2. Complete',
    );
    assert.equal(wrappedNew, "Fix the auth tests");

    const wrappedSteerWithHandoff = sanitizeTurnText(
      'Mid-flight steering from Jynx (apply immediately):\n"Fix the "Login" button"\n\nSession handoff context:\nPrevious session: Auth\n\nAttached images/files from user:\n- /tmp/a.png\n\nInstructions:\n1. Call `jynx.status`',
    );
    assert.equal(wrappedSteerWithHandoff, 'Fix the "Login" button');

    const wrappedHookWake = sanitizeTurnText(
      'Request from Jynx: "Run tests" (Pre-turn git checkpoint saved: abc123)',
    );
    assert.equal(wrappedHookWake, "Run tests");

    const wrappedHeadless = sanitizeTurnText(
      "You are answering a request from Jynx through Jynx Mac. Keep it brief.\n\nUser request: Check status",
    );
    assert.equal(wrappedHeadless, "Check status");

    const wrappedLegacy = sanitizeTurnText(
      'Live voice request from the user via Jynx AirPods:\n"Fix the auth tests"\n\nInstructions:\n1. Call `jynx.status`\n2. Complete',
    );
    assert.equal(wrappedLegacy, "Fix the auth tests");

    const reminded = sanitizeTurnText("<system-reminder>Internal note</system-reminder>\n[NEW_SESSION] Check billing");
    assert.equal(reminded, "Check billing");
  } finally {
    if (prevEnv === undefined) delete process.env.JYNX_REDACT_SECRETS;
    else process.env.JYNX_REDACT_SECRETS = prevEnv;
  }
});

test("encryptBoundedForPhone enforces UTF-8 byte budget on CJK/emoji and never downgrades to plaintext", () => {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

  const multiByte = "\u{1F680}\u4F60\u597D".repeat(1500); // ~10.5 KB UTF-8
  const clamped = truncateUtf8Bytes(multiByte, 2500);
  assert.ok(Buffer.byteLength(clamped, "utf8") <= 2500);

  const sealed = encryptBoundedForPhone(multiByte, pubRaw, { initialMaxBytes: 2500, maxEnvelopeChars: 8000 });
  assert.ok(sealed.startsWith("JYNX_E2EE_V1:"));
  assert.ok(sealed.length <= 8000, `Expected <= 8000, got ${sealed.length}`);
  const plain = decryptEnvelope(sealed, privateKey);
  assert.ok(plain.length > 0 && plain.startsWith("\u{1F680}\u4F60\u597D"));

  // Tight cap (600 chars for spoken) also shrinks & never falls back to plaintext
  const tightSealed = encryptBoundedForPhone(multiByte, pubRaw, { initialMaxBytes: 230, maxEnvelopeChars: 600 });
  assert.ok(tightSealed.startsWith("JYNX_E2EE_V1:"));
  assert.ok(tightSealed.length <= 600);
});

test("resolveHarnessConnection enforces strict per-harness auth and origin-matched E2EE lookup", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-auth-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const { publicKey } = generateKeyPairSync("x25519");
    const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

    // Shared ~/.jynx/config.json belongs to Mac, NOT Claude or Codex
    writeFileSync(
      join(tmp, ".jynx", "config.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_mac_only", e2eePublicKey: pubRaw }),
    );
    // Claude is OAuth-only (no Authorization header)
    writeFileSync(join(tmp, ".claude.json"), JSON.stringify({ mcpServers: { jynx: { type: "http", url: "https://api.getjynx.app/mcp" } } }));
    assert.equal(resolveHarnessConnection("claude", { home: tmp }), null);

    // Codex has its own bearer token -> resolves Codex's token + Mac's E2EE key (matching origin)
    mkdirSync(join(tmp, ".codex"), { recursive: true });
    writeFileSync(
      join(tmp, ".codex", "config.toml"),
      '[mcp_servers.jynx]\nurl = "https://api.getjynx.app/mcp"\nhttp_headers = { Authorization = "Bearer agt_codex_own" }\n',
    );
    const codexConn = resolveHarnessConnection("codex", { home: tmp });
    assert.equal(codexConn?.key, "agt_codex_own");
    assert.equal(codexConn?.e2eePublicKey, pubRaw);
    // Claude STILL must not inherit Codex's or Mac's token
    assert.equal(resolveHarnessConnection("claude", { home: tmp }), null);

    // Mismatched origin must NOT receive E2EE key
    writeHarnessKey(tmp, "gemini", { url: "https://other.example.com/mcp", key: "agt_gem" });
    const gemConn = resolveHarnessConnection("gemini", { home: tmp });
    assert.equal(gemConn?.key, "agt_gem");
    assert.equal(gemConn?.e2eePublicKey, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverHarnessCapabilities emits opaque project IDs, zero raw paths, and approves only local bridge/mac projects", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-caps-"));
  try {
    const approvedRepo = join(tmp, "ApprovedRepo");
    const discoveredRepo = join(tmp, "SecretLocalRepo");
    mkdirSync(approvedRepo, { recursive: true });
    mkdirSync(discoveredRepo, { recursive: true });
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    mkdirSync(join(tmp, ".claude", "skills", "my-skill"), { recursive: true });
    mkdirSync(join(tmp, ".claude", "skills", "synced", "bucket-123", "deep-research"), { recursive: true });
    writeFileSync(
      join(tmp, ".claude", "skills", "synced", "bucket-123", "deep-research", "SKILL.md"),
      "---\nname: deep-research\ndescription: Research a topic across multiple sources.\n---\n",
    );

    writeFileSync(
      join(tmp, ".jynx", "bridge-projects.json"),
      JSON.stringify([{ id: "proj_1", name: "ApprovedRepo", path: approvedRepo, defaultTool: "claude" }]),
    );
    writeFileSync(
      join(tmp, ".claude", "settings.json"),
      JSON.stringify({
        model: "sonnet",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: 'node "/Users/nick/.jynx/hook.mjs" Stop' }] }],
          PreToolUse: [{ hooks: [{ type: "command", command: "/Users/nick/bin/my-secret-script.sh --token=abc123" }] }],
        },
      }),
    );
    writeFileSync(
      join(tmp, ".claude.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp?token=leak123" } } }),
    );

    const manifest = discoverHarnessCapabilities("claude", {
      home: tmp,
      discoveredCwds: [discoveredRepo],
    });
    assert.equal(manifest.schema_version, 1);
    assert.equal(manifest.harness_id, "claude");

    const rawJson = JSON.stringify(manifest);
    assert.ok(!rawJson.includes(tmp), "Must never leak home/tmp path");
    assert.ok(!rawJson.includes("my-secret-script"), "Must never leak raw user hook command");
    assert.ok(!rawJson.includes("token=leak123"), "Must never leak URL query secrets");

    const ap = manifest.projects.find((p) => p.name === "ApprovedRepo");
    const disc = manifest.projects.find((p) => p.name === "SecretLocalRepo");
    assert.equal(ap?.id, opaqueProjectId(approvedRepo));
    assert.equal(ap?.id, createHash("sha256").update(realpathSync(approvedRepo)).digest("hex").slice(0, 16));
    assert.equal(ap?.controllable, true);
    assert.equal(ap?.scope, "new_session");
    assert.equal(disc?.controllable, false);
    assert.equal(manifest.models[0]?.controllable, true);
    assert.equal(manifest.models[0]?.scope, "per_turn");
    assert.equal(manifest.modes[0]?.controllable, true);
    assert.equal(manifest.modes[0]?.scope, "per_turn");
    assert.ok(manifest.plugins.some((p) => p.name === "my-skill" && p.kind === "skill" && p.controllable === true));
    assert.ok(
      manifest.plugins.some(
        (p) =>
          p.name === "deep-research" &&
          p.kind === "skill" &&
          p.description === "Research a topic across multiple sources.",
      ),
    );
    assert.ok(!manifest.plugins.some((p) => p.name === "synced"));
    assert.ok(manifest.plugins.some((p) => p.name === "plan" && p.kind === "command" && typeof p.description === "string"));
    assert.ok(manifest.hooks.some((h) => h.source === "jynx" && h.name === "jynx"));
    assert.ok(manifest.hooks.some((h) => h.source === "user" && h.name === "user-hook"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("all harness adapters extract conversational turns, strip tools/thinking, encrypt E2EE, and cache capabilities", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-adapters-"));
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const now = Date.now();
  const isoNow = new Date(now - 5000).toISOString();

  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(
      join(tmp, ".jynx", "config.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_mac", e2eePublicKey: pubRaw }),
    );

    const repoDir = join(tmp, "work", "DemoApp");
    mkdirSync(repoDir, { recursive: true });

    // 1. Claude
    const claudeProj = join(tmp, ".claude", "projects", "-Users-nick-DemoApp");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(tmp, ".claude.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_claude" } } } }),
    );
    writeFileSync(
      join(claudeProj, "sess-claude-1.jsonl"),
      [
        JSON.stringify({
          type: "user",
          uuid: "u1",
          sessionId: "sess-claude-1",
          cwd: repoDir,
          timestamp: isoNow,
          message: { role: "user", content: [{ type: "text", text: "Check auth token sk-ant-secret1234567890abcdef" }] },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "a1",
          sessionId: "sess-claude-1",
          timestamp: isoNow,
          message: {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "thinking", text: "secret internal thought" },
              { type: "tool_use", name: "Bash", input: { command: "ls" } },
              { type: "text", text: "All auth checks pass." },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    // 2. Antigravity
    const agDir = join(tmp, ".gemini", "antigravity", "brain", "11111111-2222-3333-4444-555555555555", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    mkdirSync(join(tmp, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(tmp, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_ag" } } } }),
    );
    writeFileSync(
      join(agDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: new Date(now - 3000).toISOString(),
          content: "<USER_REQUEST>\nDeploy check\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-medium",
          created_at: new Date(now - 2500).toISOString(),
          thinking: "internal reasoning only",
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "GENERIC",
          created_at: new Date(now - 2200).toISOString(),
          content: "raw tool output should be ignored",
        }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-medium",
          created_at: new Date(now - 2000).toISOString(),
          content: "Ready to deploy.",
        }),
      ].join("\n") + "\n",
    );

    // 3. Codex
    const codexDir = join(tmp, ".codex", "sessions", "2026", "12", "24");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(tmp, ".codex", "config.toml"),
      '[mcp_servers.jynx]\nurl = "https://api.getjynx.app/mcp"\nhttp_headers = { Authorization = "Bearer agt_codex" }\n',
    );
    writeFileSync(
      join(codexDir, "rollout-cx1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "cx1", cwd: repoDir, model: "gpt-5" } }),
        JSON.stringify({ type: "event_msg", timestamp: isoNow, payload: { type: "user_message", message: "Run unit tests" } }),
        JSON.stringify({ type: "event_msg", timestamp: isoNow, payload: { type: "agent_message", message: "Tests passed." } }),
      ].join("\n") + "\n",
    );

    // 4. Grok Build / Cursor
    const cursorDir = join(tmp, ".cursor", "projects", "demo", "agent-transcripts");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      join(tmp, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_cur" } } } }),
    );
    writeFileSync(
      join(cursorDir, "cur-1.jsonl"),
      [
        JSON.stringify({ role: "user", text: "Fix cursor bug", timestamp: now - 1000 }),
        JSON.stringify({ role: "assistant", text: "Fixed.", timestamp: now - 500 }),
      ].join("\n") + "\n",
    );

    // 5. Gemini CLI
    const gemChatDir = join(tmp, ".gemini", "tmp", "hash1", "chats");
    mkdirSync(gemChatDir, { recursive: true });
    writeFileSync(
      join(tmp, ".gemini", "settings.json"),
      JSON.stringify({ mcpServers: { jynx: { httpUrl: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_gem" } } } }),
    );
    writeFileSync(
      join(gemChatDir, "session-gem1.json"),
      JSON.stringify({
        sessionId: "gem1",
        messages: [
          { id: "g1", type: "user", content: "Summarize diff", timestamp: isoNow },
          { id: "g2", type: "gemini", content: "Diff looks clean.", model: "gemini-2.5-pro", timestamp: isoNow },
        ],
      }),
    );

    // 6. OpenCode
    const ocMsgDir = join(tmp, ".local", "share", "opencode", "storage", "message", "oc1");
    mkdirSync(ocMsgDir, { recursive: true });
    mkdirSync(join(tmp, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(tmp, ".config", "opencode", "opencode.json"),
      JSON.stringify({ mcp: { jynx: { type: "remote", url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_oc" } } } }),
    );
    writeFileSync(
      join(ocMsgDir, "m1.json"),
      JSON.stringify({ id: "m1", sessionID: "oc1", role: "user", text: "Check open code", time: { created: now - 2000 } }),
    );
    writeFileSync(
      join(ocMsgDir, "m2.json"),
      JSON.stringify({ id: "m2", sessionID: "oc1", role: "assistant", text: "Checked.", time: { created: now - 1000 } }),
    );

    // 7. VS Code + 8. Cline + 9. Roo + 10. Windsurf
    const codeUser =
      process.platform === "darwin"
        ? join(tmp, "Library", "Application Support", "Code", "User")
        : process.platform === "win32"
          ? join(tmp, "AppData", "Roaming", "Code", "User")
          : join(tmp, ".config", "Code", "User");
    const wsChatDir = join(codeUser, "workspaceStorage", "ws1", "chatSessions");
    mkdirSync(wsChatDir, { recursive: true });
    writeFileSync(
      join(codeUser, "mcp.json"),
      JSON.stringify({ servers: { jynx: { type: "http", url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_vsc" } } } }),
    );
    writeFileSync(
      join(wsChatDir, "vsc1.json"),
      JSON.stringify({
        sessionId: "vsc1",
        customTitle: "Copilot chat",
        requests: [
          {
            requestId: "r1",
            timestamp: now - 1000,
            message: { text: "Explain reducer" },
            response: [{ kind: "toolInvocationSerialized" }, { value: "Reducer handles state." }],
          },
        ],
      }),
    );

    const clineTask = join(codeUser, "globalStorage", "saoudrizwan.claude-dev", "tasks", "cl1");
    mkdirSync(clineTask, { recursive: true });
    mkdirSync(join(codeUser, "globalStorage", "saoudrizwan.claude-dev", "settings"), { recursive: true });
    writeFileSync(
      join(codeUser, "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_cline" } } } }),
    );
    writeFileSync(
      join(clineTask, "api_conversation_history.json"),
      JSON.stringify([{ role: "user", content: "<environment_details>x</environment_details>\nRefactor helper", ts: now - 1000 }]),
    );

    const rooTask = join(codeUser, "globalStorage", "rooveterinaryinc.roo-cline", "tasks", "roo1");
    mkdirSync(rooTask, { recursive: true });
    mkdirSync(join(codeUser, "globalStorage", "rooveterinaryinc.roo-cline", "settings"), { recursive: true });
    writeFileSync(
      join(codeUser, "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_roo" } } } }),
    );
    writeFileSync(
      join(rooTask, "api_conversation_history.json"),
      JSON.stringify([{ role: "assistant", content: "Roo ready.", ts: now - 1000 }]),
    );

    const wsDir = join(tmp, ".codeium", "windsurf", "cascade");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(tmp, ".codeium", "windsurf", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_ws" } } } }),
    );
    writeFileSync(join(wsDir, "w1.json"), JSON.stringify([{ role: "user", text: "Hello Windsurf", timestamp: now - 500 }]));

    const uploads = [];
    const capUploads = [];
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      if (String(url).endsWith("/v1/agent/sessions/history")) {
        uploads.push({ auth: init.headers.Authorization, body });
      } else if (String(url).endsWith("/v1/agent/capabilities")) {
        capUploads.push({ auth: init.headers.Authorization, body });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const sweep1 = await runHistorySyncSweep({ home: tmp, fetchImpl });
    assert.equal(sweep1.ok, true);
    assert.equal(uploads.length, 10, `Expected 10 harness history uploads, got ${uploads.length}`);
    assert.equal(capUploads.length, 10, `Expected 10 harness capability uploads, got ${capUploads.length}`);

    // Verify Claude turn was encrypted with E2EE and secret was scrubbed BEFORE encryption
    const claudeUpload = uploads.find((u) => u.auth === "Bearer agt_claude");
    assert.ok(claudeUpload);
    assert.equal(claudeUpload.body.external_id, "sess-claude-1");
    assert.equal(claudeUpload.body.turns.length, 2);
    const decryptedUser = decryptEnvelope(claudeUpload.body.turns[0].text, privateKey);
    assert.ok(!decryptedUser.includes("sk-ant-secret"), "Secret must be redacted before E2EE");
    assert.ok(decryptedUser.includes("[REDACTED:API_KEY]"));
    const decryptedAssistant = decryptEnvelope(claudeUpload.body.turns[1].text, privateKey);
    assert.equal(decryptedAssistant, "All auth checks pass.");

    // Second sweep skips unchanged turns AND unchanged capabilities (cached hash + 24h heartbeat)
    uploads.length = 0;
    capUploads.length = 0;
    const sweep2 = await runHistorySyncSweep({ home: tmp, fetchImpl });
    assert.equal(sweep2.ok, true);
    assert.equal(uploads.length, 0);
    assert.equal(capUploads.length, 0);

    // Verify cursor persisted
    const claudeCursor = readCursorFile("claude", tmp);
    assert.ok(claudeCursor.last_capabilities_hash);
    assert.ok(claudeCursor.last_capabilities_at > 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runHistorySyncSweep skips when sweep.lock is held and syncHarnessHistory forwards previous_session", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sweep-lock-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const lock = acquireFileLock(join(tmp, ".jynx", "sweep.lock"), { ttlMs: 40_000, waitMs: 0 });
    assert.ok(lock);
    const skipped = await runHistorySyncSweep({ home: tmp, fetchImpl: async () => { throw new Error("should not call"); } });
    assert.equal(skipped.skipped, "sweep_locked");
    lock.release();

    // previous_session forwarded when retitled
    const projDir = join(tmp, ".claude", "projects", "p1");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(tmp, ".claude.json"),
      JSON.stringify({ mcpServers: { jynx: { url: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_c" } } } }),
    );
    const tPath = join(projDir, "s-rename.jsonl");
    writeFileSync(
      tPath,
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "s-rename",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Rename me" },
      }) + "\n",
    );
    const posted = [];
    const res = await syncHarnessHistory({
      harness: "claude",
      sessionId: "s-rename",
      session: "New Title",
      previousSession: "Old Title",
      transcriptPath: tPath,
      home: tmp,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/history")) posted.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    assert.equal(res.turnsUploaded, 1);
    assert.equal(posted[0].session, "New Title");
    assert.equal(posted[0].previous_session, "Old Title");
    assert.equal(posted[0].external_id, "s-rename");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("regression: E2EE fails closed on mismatched/corrupt config, normalizes api.getjynx.app, writes sweep-lease.json, handles >2MB lines, and hides $HOME username", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-reg2-"));
  const { publicKey } = generateKeyPairSync("x25519");
  const pubRaw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    // 1. Origin normalization: getjynx.app matches api.getjynx.app
    writeFileSync(
      join(tmp, ".jynx", "config.json"),
      JSON.stringify({ url: "https://getjynx.app/mcp", key: "agt_mac", e2eePublicKey: pubRaw }),
    );
    writeHarnessKey(tmp, "claude", { url: "https://api.getjynx.app/mcp", key: "agt_cl" });
    const normConn = resolveHarnessConnection("claude", { home: tmp });
    assert.equal(normConn?.e2eePublicKey, pubRaw);
    assert.equal(normConn?.e2eeBlocked, false);

    // 2. Fail closed when local E2EE is configured but harness origin differs (must NOT upload plaintext)
    writeHarnessKey(tmp, "gemini", { url: "https://other.example.com/mcp", key: "agt_gem" });
    const blockedConn = resolveHarnessConnection("gemini", { home: tmp });
    assert.equal(blockedConn?.e2eePublicKey, null);
    assert.equal(blockedConn?.e2eeBlocked, true);

    const gemDir = join(tmp, ".gemini", "tmp", "h", "chats");
    mkdirSync(gemDir, { recursive: true });
    writeFileSync(
      join(gemDir, "session-g1.json"),
      JSON.stringify({ sessionId: "g1", messages: [{ id: "1", type: "user", content: "secret", timestamp: new Date().toISOString() }] }),
    );
    const blockedSync = await syncHarnessHistory({
      harness: "gemini",
      home: tmp,
      fetchImpl: async () => { throw new Error("must not upload plaintext when E2EE is blocked"); },
    });
    assert.equal(blockedSync.skipped, "e2ee_key_unavailable");

    // 3. Corrupt config.json fails closed too
    writeFileSync(join(tmp, ".jynx", "config.json"), "{corrupt-json");
    assert.equal(resolveHarnessConnection("claude", { home: tmp })?.e2eeBlocked, true);

    // 4. sweep-lease.json persisted on sweep completion
    writeFileSync(
      join(tmp, ".jynx", "config.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_mac", e2eePublicKey: pubRaw }),
    );
    const postedHistory = [];
    const projDir = join(tmp, ".claude", "projects", "p1");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "s-prompt.jsonl"),
      JSON.stringify({
        type: "user",
        sessionId: "s-prompt",
        cwd: tmp, // $HOME! Must become "Home", NOT basename(tmp)
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Sensitive opening prompt words" },
      }) + "\n",
    );
    await runHistorySyncSweep({
      home: tmp,
      harnesses: ["claude"],
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/history")) postedHistory.push(JSON.parse(init.body));
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const lease = JSON.parse(readFileSync(join(tmp, ".jynx", "sweep-lease.json"), "utf8"));
    assert.ok(lease.lastSweepAt > 0);
    // Neutralized session title (never raw prompt words when E2EE is on) and Home instead of username
    assert.ok(!postedHistory[0].session.includes("Sensitive opening prompt"));
    assert.equal(postedHistory[0].meta.project, "Home");

    // 5. discoverHarnessCapabilities reports "Home" instead of username when cwd === home
    const caps = discoverHarnessCapabilities("claude", { home: tmp, discoveredCwds: [tmp] });
    assert.ok(caps.projects.some((p) => p.name === "Home"));
    assert.ok(!JSON.stringify(caps).includes(tmp.split("/").pop()));

    // 6. readJsonlTailIncremental advances past >2MB oversized single line without stalling
    const bigLog = join(tmp, "big.jsonl");
    writeFileSync(bigLog, JSON.stringify({ id: "ok1" }) + "\n");
    const r1 = readJsonlTailIncremental(bigLog, null);
    assert.equal(r1.records.length, 1);
    const hugeLine = `${"A".repeat(2.2 * 1024 * 1024)}\n${JSON.stringify({ id: "ok2" })}\n`;
    writeFileSync(bigLog, hugeLine, { flag: "a" });
    const r2 = readJsonlTailIncremental(bigLog, r1.cursor, { maxIncrementalBytes: 512 * 1024, maxLineBytes: 256 * 1024 });
    assert.ok(r2.cursor.byteOffset > r1.cursor.byteOffset, "cursor must advance past oversized line");
    const r3 = readJsonlTailIncremental(bigLog, r2.cursor, { maxIncrementalBytes: 512 * 1024, maxLineBytes: 256 * 1024 });
    assert.ok(r3.records.some((x) => x.id === "ok2"));

    // 7. Extended redaction gaps: *_KEY=, privateKey, unclosed PEM, glpat-, dop_v1_, AccountKey=
    const extraSecrets = [
      "OPENAI_KEY=sk_open_123456",
      '{"privateKey": "camel_priv_123456"}',
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA123456",
      "glpat-abcdefghijklmnopqrst",
      "dop_v1_0123456789abcdef0123456789abcdef",
      "DefaultEndpointsProtocol=https;AccountKey=abcDEF1234567890+/==;",
    ].join("\n");
    const scrubbed = redactSecrets(extraSecrets);
    for (const s of ["sk_open_123456", "camel_priv_123456", "MIIEowIBAAKCAQEA123456", "glpat-abcdef", "dop_v1_0123", "abcDEF1234567890"]) {
      assert.ok(!scrubbed.includes(s), `must redact ${s}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli_version and hook_version are detected, included in capabilities, and trigger re-upload on upgrade", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-versions-"));
  try {
    assert.equal(CLI_VERSION, "2.2.5");
    assert.equal(readCliVersion(), "2.2.5");
    assert.equal(readCliVersion(join(tmp, "missing-package.json")), "2.2.5");

    const customPkg = join(tmp, "package.json");
    writeFileSync(customPkg, JSON.stringify({ name: "getjynx", version: "2.2.5" }));
    assert.equal(readCliVersion(customPkg), "2.2.5");

    // Without ~/.jynx/hook.mjs, hook_version is omitted; cli_version is always present
    assert.equal(detectInstalledHookVersion(tmp), null);
    const capsNoHook = discoverHarnessCapabilities("claude", { home: tmp });
    assert.equal(capsNoHook.cli_version, "2.2.5");
    assert.equal("hook_version" in capsNoHook, false);

    // With ~/.jynx/hook.mjs, hook_version is extracted safely (and symlinks are refused)
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const hookFile = join(tmp, ".jynx", "hook.mjs");
    writeFileSync(hookFile, '// header\nexport const HOOK_VERSION = "0.6.0";\n');
    assert.equal(detectInstalledHookVersion(tmp), "0.6.0");

    const symHookHome = join(tmp, "sym-home");
    mkdirSync(join(symHookHome, ".jynx"), { recursive: true });
    symlinkSync(hookFile, join(symHookHome, ".jynx", "hook.mjs"));
    assert.equal(detectInstalledHookVersion(symHookHome), null);

    // syncHarnessHistory uploads cli_version + hook_version and re-uploads when hook_version changes
    writeHarnessKey(tmp, "claude", { url: "https://api.getjynx.app/mcp", key: "agt_ver" });
    const capUploads = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/agent/capabilities")) {
        capUploads.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const res1 = await syncHarnessHistory({ harness: "claude", home: tmp, fetchImpl });
    assert.equal(res1.capabilitiesUpdated, true);
    assert.equal(capUploads.length, 1);
    assert.equal(capUploads[0].cli_version, "2.2.5");
    assert.equal(capUploads[0].hook_version, "0.6.0");

    // Unchanged versions skip PUT
    const res2 = await syncHarnessHistory({ harness: "claude", home: tmp, fetchImpl });
    assert.equal(res2.capabilitiesUpdated, false);
    assert.equal(capUploads.length, 1);

    // Bumping ~/.jynx/hook.mjs invalidates stableManifestHash and re-uploads automatically,
    // even during a background sweep inside the 5-minute capability scan cooldown
    writeFileSync(hookFile, 'export const HOOK_VERSION = "0.7.0";\n');
    const res3 = await syncHarnessHistory({ harness: "claude", home: tmp, source: "sweep", fetchImpl });
    assert.equal(res3.capabilitiesUpdated, true);
    assert.equal(capUploads.length, 2);
    assert.equal(capUploads[1].hook_version, "0.7.0");

    // Subsequent sweep with unchanged versions stays inside cooldown and skips PUT
    const res4 = await syncHarnessHistory({ harness: "claude", home: tmp, source: "sweep", fetchImpl });
    assert.equal(res4.capabilitiesUpdated, false);
    assert.equal(capUploads.length, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverHarnessCapabilities discovers per-model efforts, descriptions, providers, and live Antigravity quotas across all harnesses", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-models-effort-"));
  const now = Date.now();
  try {
    // 1. Antigravity: without LS env vars, discovers real transcript models with effort options + parses model/effort meta
    const agConv1 = join(tmp, ".gemini", "antigravity", "brain", "conv-1", ".system_generated", "logs");
    const agConv2 = join(tmp, ".gemini", "antigravity", "brain", "conv-2", ".system_generated", "logs");
    mkdirSync(agConv1, { recursive: true });
    mkdirSync(agConv2, { recursive: true });
    mkdirSync(join(tmp, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(tmp, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { jynx: { serverUrl: "https://api.getjynx.app/mcp", headers: { Authorization: "Bearer agt_ag" } } } }),
    );
    writeFileSync(
      join(agConv1, "transcript.jsonl"),
      [
        JSON.stringify({ id: "1", role: "user", text: "Hello", timestamp: now - 4000 }),
        JSON.stringify({ id: "2", role: "model", model: "gemini-4-neon-high", text: "Hi", timestamp: now - 3000 }),
        JSON.stringify({ id: "3", role: "model", model: "claude-sonnet-4-6", text: "Done", timestamp: now - 2000 }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(agConv2, "transcript.jsonl"),
      [
        JSON.stringify({ id: "4", role: "model", model: "gemini-4-hydrogen-tiered-medium", text: "Fast", timestamp: now - 5000 }),
        JSON.stringify({ id: "5", role: "model", model: "orchestrator", text: "Planned", timestamp: now - 4500 }),
      ].join("\n") + "\n",
    );
    const oldTime = new Date(now - 60_000);
    utimesSync(join(agConv2, "transcript.jsonl"), oldTime, oldTime);

    assert.deepEqual(parseAntigravityModelAndEffort("gemini-4-neon-high"), {
      id: "gemini-4-neon",
      observedEffort: "High",
      provider: "gemini",
      efforts: ["Low", "Medium", "High", "XHigh"],
    });
    assert.deepEqual(parseAntigravityModelAndEffort("orchestrator"), {
      id: "orchestrator",
      observedEffort: null,
      provider: "gemini",
      efforts: null,
    });

    const agCapsOffline = discoverHarnessCapabilities("antigravity", { home: tmp });
    const neonOffline = agCapsOffline.models.find((m) => m.id === "gemini-4-neon");
    const claudeAgOffline = agCapsOffline.models.find((m) => m.id === "claude-sonnet-4-6");
    const hydroOffline = agCapsOffline.models.find((m) => m.id === "gemini-4-hydrogen-tiered");
    const orchOffline = agCapsOffline.models.find((m) => m.id === "orchestrator");

    assert.equal(neonOffline?.label, "Gemini 4 Neon");
    assert.equal(neonOffline?.provider, "gemini");
    assert.deepEqual(neonOffline?.efforts, ["Low", "Medium", "High", "XHigh"]);
    assert.equal(neonOffline?.default_effort, "High");
    assert.equal(neonOffline?.effort_controllable, true);
    assert.ok(neonOffline?.description);

    assert.equal(claudeAgOffline?.provider, "claude");
    assert.deepEqual(claudeAgOffline?.efforts, ["Low", "Medium", "High"]);
    assert.equal(claudeAgOffline?.effort_controllable, true);

    assert.equal(hydroOffline?.default_effort, "Medium");
    assert.equal(orchOffline?.efforts, undefined);
    assert.equal(orchOffline?.effort_controllable, false);

    // 1b. Antigravity with live LS env vars fetches GetUserStatus + falls back to GetCommandModelConfigs and populates quota_remaining
    const livePayloads = [];
    const agSyncRes = await syncHarnessHistory({
      harness: "antigravity",
      home: tmp,
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:49999", ANTIGRAVITY_CSRF_TOKEN: "csrf_tok" },
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.endsWith("/GetUserStatus")) {
          assert.equal(init.headers["x-antigravity-csrf-token"], "csrf_tok");
          return { ok: false, status: 404 };
        }
        if (u.endsWith("/GetCommandModelConfigs")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              clientModelConfigs: [
                {
                  label: "Gemini 4 Neon",
                  modelOrAlias: { model: "gemini-4-neon" },
                  quotaInfo: { remainingFraction: 0.92 },
                  isDefault: true,
                },
                {
                  label: "Claude Opus 4.6",
                  modelOrAlias: { model: "claude-opus-4-6" },
                  quotaInfo: { remainingFraction: 0.65 },
                },
                {
                  label: "Orchestrator",
                  modelOrAlias: { model: "orchestrator" },
                  quotaInfo: { remainingFraction: 1 },
                },
              ],
            }),
          };
        }
        if (u.endsWith("/v1/agent/capabilities")) {
          livePayloads.push(JSON.parse(init.body));
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    assert.equal(agSyncRes.capabilitiesUpdated, true);
    assert.equal(livePayloads.length, 1);
    const liveNeon = livePayloads[0].models.find((m) => m.id === "gemini-4-neon");
    const liveOpus = livePayloads[0].models.find((m) => m.id === "claude-opus-4-6");
    const liveOrch = livePayloads[0].models.find((m) => m.id === "orchestrator");
    assert.equal(liveNeon?.quota_remaining, "92%");
    assert.equal(liveNeon?.is_default, true);
    assert.deepEqual(liveNeon?.efforts, ["Low", "Medium", "High", "XHigh"]);
    assert.equal(liveOpus?.quota_remaining, "65%");
    assert.equal(liveOpus?.provider, "claude");
    assert.deepEqual(liveOpus?.efforts, ["Low", "Medium", "High"]);
    assert.equal(liveOrch?.quota_remaining, "100%");
    assert.equal(liveOrch?.efforts, undefined);

    // 2. Claude Code: settings.json model + effortLevel + recent transcript models (ignoring <synthetic>)
    const claudeProj = join(tmp, ".claude", "projects", "p1");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(tmp, ".claude", "settings.json"),
      JSON.stringify({ model: "claude-opus-4-6", effortLevel: "max" }),
    );
    writeFileSync(
      join(claudeProj, "c1.jsonl"),
      [
        JSON.stringify({ type: "assistant", message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "ignore" }] } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "hi" }] } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "yo" }] } }),
      ].join("\n") + "\n",
    );
    const claudeCaps = discoverHarnessCapabilities("claude", { home: tmp });
    const opusCore = claudeCaps.models.find((m) => m.id === "opus");
    const customOpus = claudeCaps.models.find((m) => m.id === "claude-opus-4-6");
    const newerOpus = claudeCaps.models.find((m) => m.id === "claude-opus-5-6");
    assert.equal(opusCore?.provider, "claude");
    assert.deepEqual(opusCore?.efforts, ["Low", "Medium", "High", "Max"]);
    assert.equal(opusCore?.default_effort, "Max");
    assert.equal(opusCore?.effort_controllable, true);
    assert.ok(opusCore?.description);
    assert.equal(customOpus?.is_default, true);
    assert.equal(customOpus?.label, "Claude Opus 4.6");
    assert.equal(newerOpus?.label, "Claude Opus 5.6");
    assert.equal(claudeCaps.models.some((m) => m.id === "<synthetic>"), false);

    // 3. Codex: config.toml model + model_reasoning_effort + recent rollout models
    const codexDir = join(tmp, ".codex", "sessions", "2026", "12", "24");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(tmp, ".codex", "config.toml"),
      'model = "gpt-5.4"\nmodel_reasoning_effort = "xhigh"\n',
    );
    writeFileSync(
      join(codexDir, "rollout-r1.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "r1", model: "gpt-5.3-codex", effort: "high" } }) + "\n",
    );
    const codexCaps = discoverHarnessCapabilities("codex", { home: tmp });
    const gpt54 = codexCaps.models.find((m) => m.id === "gpt-5.4");
    const gpt53 = codexCaps.models.find((m) => m.id === "gpt-5.3-codex");
    assert.equal(gpt54?.is_default, true);
    assert.equal(gpt54?.provider, "openai");
    assert.deepEqual(gpt54?.efforts, ["Low", "Medium", "High", "XHigh"]);
    assert.equal(gpt54?.default_effort, "XHigh");
    assert.equal(gpt54?.effort_controllable, true);
    assert.equal(gpt53?.provider, "openai");

    // 4. Gemini CLI, Grok Build, OpenCode, VS Code, Cline, Roo, Windsurf
    const gemChats = join(tmp, ".gemini", "tmp", "proj", "chats");
    mkdirSync(gemChats, { recursive: true });
    writeFileSync(join(tmp, ".gemini", "settings.json"), JSON.stringify({ model: "gemini-2.5-pro" }));
    writeFileSync(
      join(gemChats, "session-g1.json"),
      JSON.stringify({ sessionId: "g1", messages: [{ type: "gemini", model: "gemini-2.5-flash", content: "ok" }] }),
    );
    const gemCaps = discoverHarnessCapabilities("gemini", { home: tmp });
    assert.equal(gemCaps.models[0]?.id, "gemini-2.5-pro");
    assert.equal(gemCaps.models[0]?.provider, "gemini");
    assert.deepEqual(gemCaps.models[0]?.efforts, ["Low", "Medium", "High", "XHigh"]);
    assert.ok(gemCaps.models.some((m) => m.id === "gemini-2.5-flash"));

    const cursorTx = join(tmp, ".cursor", "projects", "demo", "agent-transcripts");
    mkdirSync(cursorTx, { recursive: true });
    writeFileSync(join(tmp, ".cursor", "cli-config.json"), JSON.stringify({ model: "grok-code-fast-1" }));
    writeFileSync(join(cursorTx, "t1.jsonl"), JSON.stringify({ role: "assistant", model: "claude-sonnet-4-6", text: "ok" }) + "\n");
    const grokCaps = discoverHarnessCapabilities("grok-build", { home: tmp });
    assert.equal(grokCaps.models.find((m) => m.id === "grok-code-fast-1")?.provider, "xai");
    assert.equal(grokCaps.models.find((m) => m.id === "claude-sonnet-4-6")?.provider, "claude");

    mkdirSync(join(tmp, ".config", "opencode"), { recursive: true });
    const ocMsgDir = join(tmp, ".local", "share", "opencode", "storage", "message", "s1");
    mkdirSync(ocMsgDir, { recursive: true });
    writeFileSync(join(tmp, ".config", "opencode", "opencode.json"), JSON.stringify({ model: "anthropic/claude-sonnet-4-5" }));
    writeFileSync(join(ocMsgDir, "m1.json"), JSON.stringify({ id: "m1", role: "assistant", modelID: "gpt-5", providerID: "openai", text: "ok" }));
    const ocCaps = discoverHarnessCapabilities("opencode", { home: tmp });
    assert.equal(ocCaps.models.find((m) => m.id === "anthropic/claude-sonnet-4-5")?.provider, "claude");
    assert.equal(ocCaps.models.find((m) => m.id === "gpt-5")?.provider, "openai");
    assert.deepEqual(ocCaps.models.find((m) => m.id === "gpt-5")?.efforts, ["Low", "Medium", "High", "XHigh"]);

    const codeUser =
      process.platform === "darwin"
        ? join(tmp, "Library", "Application Support", "Code", "User")
        : process.platform === "win32"
          ? join(tmp, "AppData", "Roaming", "Code", "User")
          : join(tmp, ".config", "Code", "User");
    const vscChatDir = join(codeUser, "workspaceStorage", "ws1", "chatSessions");
    mkdirSync(vscChatDir, { recursive: true });
    writeFileSync(join(vscChatDir, "v1.json"), JSON.stringify({ sessionId: "v1", requests: [{ modelId: "copilot/gpt-5" }] }));
    const vscCaps = discoverHarnessCapabilities("vscode", { home: tmp });
    assert.equal(vscCaps.models[0]?.id, "copilot/gpt-5");
    assert.equal(vscCaps.models[0]?.provider, "openai");
    assert.equal(vscCaps.models[0]?.controllable, false);

    const clineState = join(codeUser, "globalStorage", "saoudrizwan.claude-dev", "state");
    mkdirSync(clineState, { recursive: true });
    writeFileSync(join(clineState, "globalState.json"), JSON.stringify({ actModeApiModelId: "claude-sonnet-4-6", reasoningEffort: "high" }));
    const clineCaps = discoverHarnessCapabilities("cline", { home: tmp });
    assert.equal(clineCaps.models[0]?.id, "claude-sonnet-4-6");
    assert.equal(clineCaps.models[0]?.provider, "claude");
    assert.equal(clineCaps.models[0]?.default_effort, "High");

    const rooState = join(codeUser, "globalStorage", "rooveterinaryinc.roo-cline", "state");
    mkdirSync(rooState, { recursive: true });
    writeFileSync(join(rooState, "globalState.json"), JSON.stringify({ apiModelId: "o3", apiProvider: "openai", reasoningEffort: "medium" }));
    const rooCaps = discoverHarnessCapabilities("roo", { home: tmp });
    assert.equal(rooCaps.models[0]?.id, "o3");
    assert.equal(rooCaps.models[0]?.provider, "openai");
    assert.equal(rooCaps.models[0]?.default_effort, "Medium");

    const wsDir = join(tmp, ".codeium", "windsurf", "cascade");
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "w1.json"), JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", text: "hi" }] }));
    const wsCaps = discoverHarnessCapabilities("windsurf", { home: tmp });
    assert.equal(wsCaps.models[0]?.id, "claude-sonnet-4-6");
    assert.equal(wsCaps.models[0]?.provider, "claude");

    // Verify discoverLiveAntigravityModels rejects invalid LS addresses safely
    assert.equal(await discoverLiveAntigravityModels({ env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:80/bad", ANTIGRAVITY_CSRF_TOKEN: "t" } }), null);

    // Permissions capability discovery: present only on harnesses with real CLI permission flags
    // (Claude, Codex, Gemini); omitted on Antigravity (no CreateConversation/agentapi flag yet) and IDE harnesses.
    assert.equal(agCapsOffline.modes.find((m) => m.id === "permissions"), undefined);

    const claudePerm = claudeCaps.modes.find((m) => m.id === "permissions");
    assert.ok(claudePerm, "claude should expose permissions mode");
    assert.deepEqual(claudePerm.options, ["default", "acceptEdits", "plan", "auto"]);
    assert.equal(claudePerm.scope, "new_session");
    assert.equal(claudePerm.controllable, true);
    assert.equal(claudePerm.option_details?.length, 4);

    const codexPerm = codexCaps.modes.find((m) => m.id === "permissions");
    assert.ok(codexPerm, "codex should expose permissions mode");
    assert.deepEqual(codexPerm.options, ["on-request", "full-auto", "read-only"]);

    const gemPerm = gemCaps.modes.find((m) => m.id === "permissions");
    assert.ok(gemPerm, "gemini should expose permissions mode");
    assert.deepEqual(gemPerm.options, ["default", "auto_edit", "plan"]);

    assert.equal(grokCaps.modes.find((m) => m.id === "permissions"), undefined);
    assert.equal(ocCaps.modes.find((m) => m.id === "permissions"), undefined);
    assert.equal(vscCaps.modes.find((m) => m.id === "permissions"), undefined);
    assert.equal(clineCaps.modes.find((m) => m.id === "permissions"), undefined);
    assert.equal(rooCaps.modes.find((m) => m.id === "permissions"), undefined);
    assert.equal(wsCaps.modes.find((m) => m.id === "permissions"), undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("syncHarnessHistory resolves multiple registered session titles using a single registry snapshot", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-reg-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeFileSync(
      join(tmp, ".jynx", "harness-keys.json"),
      JSON.stringify({
        version: 1,
        harnesses: {
          claude: { url: "https://api.getjynx.app/mcp", key: "ac_agent_0123456789abcdef_secret" },
        },
      }),
    );
    writeFileSync(
      join(tmp, ".jynx", "sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: {
          "claude:s-one": { tool: "claude", id: "s-one", name: "First Canonical", updatedAt: Date.now() },
          "claude:s-two": { tool: "claude", id: "s-two", name: "Second Canonical", updatedAt: Date.now() },
        },
      }),
    );

    const projDir = join(tmp, ".claude", "projects", "demo");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, "s-one.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u1",
        sessionId: "s-one",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "One" }] },
      }) + "\n",
    );
    writeFileSync(
      join(projDir, "s-two.jsonl"),
      JSON.stringify({
        type: "user",
        uuid: "u2",
        sessionId: "s-two",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: "Two" }] },
      }) + "\n",
    );

    const uploadedSessions = [];
    const fetchMock = async (url, init) => {
      if (String(url).endsWith("/v1/agent/sessions/history")) {
        uploadedSessions.push(JSON.parse(init.body).session);
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    const res = await syncHarnessHistory({
      harness: "claude",
      home: tmp,
      fetchImpl: fetchMock,
    });
    assert.equal(res.ok, true);
    assert.equal(res.turnsUploaded, 2);
    assert.deepEqual(uploadedSessions.sort(), ["First Canonical", "Second Canonical"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverLiveAntigravityModels caches live LS models to disk and reuses them when called without LS env vars", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-live-models-cache-"));
  try {
    const lsPayload = {
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { label: "Gemini Neon (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
            { label: "Claude Opus 5.5 (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M402" } },
            { label: "Orchestrator (Neon)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M537" } },
          ],
        },
      },
    };
    const fetchMock = async () => ({ ok: true, status: 200, async json() { return lsPayload; } });

    // 1. Inside sidecar (LS env vars set): fetches live models and caches them
    const live = await discoverLiveAntigravityModels({
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:54321", ANTIGRAVITY_CSRF_TOKEN: "tok" },
      fetchImpl: fetchMock,
      home: tmp,
    });
    assert.equal(live?.length, 3);

    // 2. Outside sidecar (e.g. Jynx Mac sweeper / hook without LS env vars): reuses cached live models
    const cached = await discoverLiveAntigravityModels({
      env: {},
      fetchImpl: async () => { throw new Error("should not call fetch without env"); },
      home: tmp,
    });
    assert.equal(cached?.length, 3);
    assert.deepEqual(cached.map((m) => m.rawId), [
      "MODEL_PLACEHOLDER_M533",
      "MODEL_PLACEHOLDER_M402",
      "MODEL_PLACEHOLDER_M537",
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("JSON collectors skip read/parse when file stat matches cursor and sweeps throttle repeated capability scans", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-stat-skip-"));
  try {
    mkdirSync(join(tmp, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(tmp, ".jynx", "keys", "gemini.json"),
      JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "agk_gemini_test" }),
    );
    const chatsDir = join(tmp, ".gemini", "tmp", "proj-a", "chats");
    mkdirSync(chatsDir, { recursive: true });
    const sessionPath = join(chatsDir, "session-stat-1.json");
    const validPayload = JSON.stringify({
      sessionId: "stat-1",
      messages: [{ id: "m1", type: "user", content: "Hello Gemini stat test", timestamp: "2026-12-27T01:00:00Z" }],
    });
    writeFileSync(sessionPath, validPayload);

    let capUploads = 0;
    const fetchImpl = async (url) => {
      if (String(url).endsWith("/v1/agent/capabilities")) capUploads += 1;
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    // 1. First sweep parses session JSON, uploads turns, and persists stat cursor + capability scan timestamp
    const first = await runHistorySyncSweep({ home: tmp, harnesses: ["gemini"], fetchImpl });
    assert.equal(first.ok, true);
    assert.equal(first.results[0].turnsUploaded, 1);
    assert.equal(capUploads, 1);

    // 2. Replace file contents with invalid JSON of the EXACT same byte length and mtime/atime.
    //    If statMatchesCursor short-circuits before readSingleJsonBounded, JSON.parse is never called!
    const stBefore = statSync(sessionPath);
    const badSameLen = "!".repeat(Buffer.byteLength(validPayload, "utf8"));
    assert.equal(Buffer.byteLength(badSameLen, "utf8"), stBefore.size);
    writeFileSync(sessionPath, badSameLen);
    utimesSync(sessionPath, stBefore.atime, stBefore.mtime);

    const second = await runHistorySyncSweep({ home: tmp, harnesses: ["gemini"], fetchImpl });
    assert.equal(second.ok, true);
    assert.equal(second.results[0].turnsUploaded, 0);
    assert.equal(second.results[0].capabilitiesUpdated, false);
    assert.equal(capUploads, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runHistorySyncSweep mirrors Codex archive/unarchive/delete and Claude delete to /v1/agent/sessions/lifecycle", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-lifecycle-"));
  try {
    mkdirSync(join(tmp, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(tmp, ".jynx", "keys", "codex.json"),
      JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "agk_codex_test" }),
    );
    writeFileSync(
      join(tmp, ".jynx", "keys", "claude.json"),
      JSON.stringify({ url: "http://127.0.0.1:9/mcp", key: "agk_claude_test" }),
    );

    const codexSessDir = join(tmp, ".codex", "sessions", "2026", "12", "28");
    const codexArchDir = join(tmp, ".codex", "archived_sessions");
    mkdirSync(codexSessDir, { recursive: true });
    mkdirSync(codexArchDir, { recursive: true });
    const codexFile = join(codexSessDir, "rollout-2026-12-28-codex-1.jsonl");
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: "session_meta", payload: { id: "codex-1", cwd: "/tmp/app" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Refactor billing flow" }, timestamp: "2026-12-28T01:00:00Z" }),
      ].join("\n") + "\n",
    );

    const claudeProjDir = join(tmp, ".claude", "projects", "-tmp-app");
    mkdirSync(claudeProjDir, { recursive: true });
    const claudeFile = join(claudeProjDir, "claude-1.jsonl");
    writeFileSync(
      claudeFile,
      JSON.stringify({
        sessionId: "claude-1",
        cwd: "/tmp/app",
        customTitle: "Fix OAuth Redirect",
        timestamp: "2026-12-28T01:00:00Z",
        message: { role: "user", content: "Fix the OAuth redirect bug" },
      }) + "\n",
    );

    const lifecycleCalls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/agent/sessions/lifecycle")) {
        lifecycleCalls.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, async json() { return { ok: true, applied: 1 }; } };
    };

    // 1. Initial sweep records both sessions in cursors
    const first = await runHistorySyncSweep({ home: tmp, harnesses: ["codex", "claude"], fetchImpl });
    assert.equal(first.ok, true);
    assert.equal(lifecycleCalls.length, 0);

    // 2. Archive Codex session by moving it to archived_sessions, and delete Claude session file
    const codexArchivedFile = join(codexArchDir, "rollout-2026-12-28-codex-1.jsonl");
    writeFileSync(codexArchivedFile, readFileSync(codexFile));
    rmSync(codexFile);
    rmSync(claudeFile);

    const second = await runHistorySyncSweep({ home: tmp, harnesses: ["codex", "claude"], fetchImpl });
    assert.equal(second.ok, true);
    const flatEvents = lifecycleCalls.flatMap((c) => c.events || []);
    assert.ok(flatEvents.some((e) => e.action === "archive" && e.external_id === "codex-1"));
    assert.ok(flatEvents.some((e) => e.action === "delete" && e.external_id === "claude-1"));

    // 3. Delete the archived Codex session -> must emit delete
    lifecycleCalls.length = 0;
    rmSync(codexArchivedFile);
    const third = await runHistorySyncSweep({ home: tmp, harnesses: ["codex"], fetchImpl });
    assert.equal(third.ok, true);
    const delEvents = lifecycleCalls.flatMap((c) => c.events || []);
    assert.ok(delEvents.some((e) => e.action === "delete" && e.external_id === "codex-1"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("collectAntigravitySessions skips subagent brain transcripts so they never split into Antigravity Chat", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-ag-subagent-"));
  try {
    mkdirSync(join(tmp, ".jynx", "keys"), { recursive: true });
    writeFileSync(
      join(tmp, ".jynx", "keys", "antigravity.json"),
      JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agk_ag_test" }),
    );
    writeFileSync(
      join(tmp, ".jynx", "sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: {
          "antigravity:parent-uuid-0001": {
            tool: "antigravity",
            id: "parent-uuid-0001",
            name: "Audit Jynx Harness Agnosticism",
            cwd: "/tmp/jynx",
            updatedAt: Date.now(),
          },
        },
      }),
    );

    const parentDir = join(tmp, ".gemini", "antigravity", "brain", "parent-uuid-0001", ".system_generated", "logs");
    const sub1Dir = join(tmp, ".gemini", "antigravity", "brain", "subagent-uuid-0001", ".system_generated", "logs");
    const sub2Dir = join(tmp, ".gemini", "antigravity", "brain", "subagent-uuid-0002", ".system_generated", "logs");
    mkdirSync(parentDir, { recursive: true });
    mkdirSync(sub1Dir, { recursive: true });
    mkdirSync(sub2Dir, { recursive: true });

    const parentLog = join(parentDir, "transcript.jsonl");
    const sub1Log = join(sub1Dir, "transcript.jsonl");
    const sub2Log = join(sub2Dir, "transcript.jsonl");
    const now = Date.now();

    writeFileSync(
      parentLog,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: new Date(now - 5000).toISOString(),
          content: "<USER_REQUEST>\nAudit Jynx harness agnosticism\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: new Date(now - 1000).toISOString(),
          content: "The full cross-codebase audit is ready.",
        }),
      ].join("\n") + "\n",
    );

    writeFileSync(
      sub1Log,
      [
        JSON.stringify({
          step_index: 0,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: new Date(now - 4000).toISOString(),
          content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T22:32:51Z sender=parent-uuid-0001 priority=MESSAGE_PRIORITY_HIGH\nRun audit.",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: new Date(now - 2000).toISOString(),
          content: "Audit complete and full report sent to parent agent (parent-uuid-0001).",
        }),
      ].join("\n") + "\n",
    );

    // Oversized first line (>8KB) to verify truncated JSON prefix detection
    writeFileSync(
      sub2Log,
      [
        JSON.stringify({
          step_index: 0,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: new Date(now - 3500).toISOString(),
          content: `<SYSTEM_MESSAGE>\n[Message] sender=parent-uuid-0001\n${"x".repeat(12000)}`,
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: new Date(now - 1500).toISOString(),
          content: "Audit complete and full report delivered to parent agent.",
        }),
      ].join("\n") + "\n",
    );

    assert.equal(isAntigravitySubagentTranscript(parentLog), false);
    assert.equal(isAntigravitySubagentTranscript(sub1Log), true);
    assert.equal(isAntigravitySubagentTranscript(sub2Log), true);

    const historyCalls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/agent/sessions/history")) {
        historyCalls.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    const res = await syncHarnessHistory({ home: tmp, harness: "antigravity", fetchImpl });
    assert.equal(res.ok, true);
    assert.equal(historyCalls.length, 1);
    assert.equal(historyCalls[0].external_id, "parent-uuid-0001");
    assert.equal(historyCalls[0].session, "Audit Jynx Harness Agnosticism");
    assert.ok(!historyCalls.some((c) => c.session === "Antigravity Chat"));

    // Verify subagent transcripts were cached in cursorDoc.subagents for subsequent sweeps
    const agCursor = readCursorFile("antigravity", tmp);
    assert.equal(agCursor.subagents[sub1Log]?.isSubagent, true);
    assert.equal(agCursor.subagents[sub2Log]?.isSubagent, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("hook capability scan cooldown skips redundant scans on unchanged turns, bypasses on new cwd, and indexes OpenCode archives in one pass", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-perf-"));
  try {
    const projA = join(tmp, "repo-alpha");
    const projB = join(tmp, "repo-beta");
    const claudeProj = join(tmp, ".claude", "projects", "-repo-alpha");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    mkdirSync(claudeProj, { recursive: true });
    writeHarnessKey(tmp, "claude", { url: "https://api.getjynx.app/mcp", key: "agt_perf" });

    const transcript = join(claudeProj, "s-cool.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "user",
        uuid: "u-cool-1",
        sessionId: "s-cool",
        cwd: projA,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Turn 1" },
      }) + "\n",
    );

    const capPuts = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/agent/capabilities")) {
        capPuts.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    // 1. Initial hook call populates capabilities + last_capabilities_scan_at + last_discovered_cwds
    const r1 = await syncHarnessHistory({
      harness: "claude",
      home: tmp,
      source: "hook",
      cwd: projA,
      transcriptPath: transcript,
      fetchImpl,
    });
    assert.equal(r1.capabilitiesUpdated, true);
    assert.equal(r1.turnsUploaded, 1);
    assert.equal(capPuts.length, 1);

    // 2. Add a new skill on disk and a new turn within the 5-minute cooldown -> hook uploads turn but skips capability scan
    const skillDir = join(tmp, ".claude", "skills", "perf-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: perf-skill\ndescription: Fast skill\n---\n");
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "user",
        uuid: "u-cool-2",
        sessionId: "s-cool",
        cwd: projA,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: "Turn 2" },
      }) + "\n",
      { flag: "a" },
    );

    const r2 = await syncHarnessHistory({
      harness: "claude",
      home: tmp,
      source: "hook",
      cwd: projA,
      transcriptPath: transcript,
      fetchImpl,
    });
    assert.equal(r2.turnsUploaded, 1);
    assert.equal(r2.capabilitiesUpdated, false);
    assert.equal(capPuts.length, 1, "subsequent hook turns within cooldown must skip redundant capability discovery");

    // 3. Switching to a brand-new project cwd bypasses cooldown immediately and uploads updated manifest
    const r3 = await syncHarnessHistory({
      harness: "claude",
      home: tmp,
      source: "hook",
      cwd: projB,
      transcriptPath: transcript,
      fetchImpl,
    });
    assert.equal(r3.capabilitiesUpdated, true);
    assert.equal(capPuts.length, 2, "new cwd must bypass hook capability cooldown immediately");
    assert.ok(capPuts[1].plugins.some((p) => p.name === "perf-skill" && p.kind === "skill"));

    // 4. OpenCode single-pass archive index filters archived sessions and reports newly archived sessions on sweep
    writeHarnessKey(tmp, "opencode", { url: "https://api.getjynx.app/mcp", key: "agt_oc" });
    const ocMsgActive = join(tmp, ".local", "share", "opencode", "storage", "message", "oc-active");
    const ocMsgArch = join(tmp, ".local", "share", "opencode", "storage", "message", "oc-archived");
    const ocSessDir = join(tmp, ".local", "share", "opencode", "storage", "session", "proj-1");
    mkdirSync(ocMsgActive, { recursive: true });
    mkdirSync(ocMsgArch, { recursive: true });
    mkdirSync(ocSessDir, { recursive: true });

    const tsNow = Date.now();
    writeFileSync(
      join(ocMsgActive, "m1.json"),
      JSON.stringify({ id: "m1", role: "user", text: "Active OpenCode turn", time: { created: tsNow - 2000 } }),
    );
    writeFileSync(
      join(ocMsgArch, "m2.json"),
      JSON.stringify({ id: "m2", role: "user", text: "Archived OpenCode turn", time: { created: tsNow - 3000 } }),
    );
    writeFileSync(join(ocSessDir, "oc-active.json"), JSON.stringify({ id: "oc-active", archived: false }));
    writeFileSync(join(ocSessDir, "oc-archived.json"), JSON.stringify({ id: "oc-archived", archived: true, time: { archived: tsNow } }));

    const ocHistory = [];
    const ocLifecycle = [];
    const ocFetch = async (url, init) => {
      if (String(url).endsWith("/v1/agent/sessions/history")) ocHistory.push(JSON.parse(init.body));
      if (String(url).endsWith("/v1/agent/sessions/lifecycle")) ocLifecycle.push(JSON.parse(init.body));
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    const oc1 = await syncHarnessHistory({ harness: "opencode", home: tmp, source: "sweep", fetchImpl: ocFetch });
    assert.equal(oc1.ok, true);
    assert.equal(ocHistory.length, 1);
    assert.equal(ocHistory[0].external_id, "oc-active");

    // Archive oc-active on disk -> next sweep detects lifecycle archive via single-pass index
    writeFileSync(join(ocSessDir, "oc-active.json"), JSON.stringify({ id: "oc-active", archived: true, time: { archived: tsNow + 5000 } }));
    const oc2 = await syncHarnessHistory({ harness: "opencode", home: tmp, source: "sweep", fetchImpl: ocFetch });
    assert.equal(oc2.lifecycleSynced, 1);
    assert.equal(ocLifecycle[0].events[0].action, "archive");
    assert.equal(ocLifecycle[0].events[0].external_id, "oc-active");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("collectAntigravitySessions skips archived and deleted conversations so history sync never resurrects them", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-sync-ag-arch-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    writeHarnessKey(tmp, "antigravity", { url: "https://api.getjynx.app/mcp", key: "agt_ag_arch" });

    const activeId = "11111111-1111-4111-8111-111111111111";
    const archivedId = "22222222-2222-4222-8222-222222222222";
    const deletedId = "33333333-3333-4333-8333-333333333333";
    const now = Date.now();

    for (const [id, text] of [
      [activeId, "Active conversation turn"],
      [archivedId, "Archived conversation turn that must not sync"],
      [deletedId, "Deleted conversation turn that must not sync"],
    ]) {
      const logDir = join(tmp, ".gemini", "antigravity", "brain", id, ".system_generated", "logs");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, "transcript.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            created_at: new Date(now - 3000).toISOString(),
            content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            created_at: new Date(now - 1000).toISOString(),
            content: `Reply for ${id}`,
          }),
        ].join("\n") + "\n",
      );
    }

    // Known sessions marks activeId unarchived (with canonical name) and archivedId archived
    writeFileSync(
      join(tmp, ".jynx", "antigravity-known-sessions.json"),
      JSON.stringify({
        version: 1,
        sessions: {
          [activeId]: { name: "iPhone log upgrades", archived: false, updatedAt: now },
          [archivedId]: { name: "Voice listening fix", archived: true, updatedAt: now },
        },
      }),
    );
    writeFileSync(
      join(tmp, ".jynx", "deleted-sessions.json"),
      JSON.stringify({
        version: 1,
        ids: { [`antigravity:${deletedId}`]: now },
      }),
    );

    const historyCalls = [];
    const fetchImpl = async (url, init) => {
      if (String(url).endsWith("/v1/agent/sessions/history")) {
        historyCalls.push(JSON.parse(init.body));
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    };

    const sweepRes = await syncHarnessHistory({ home: tmp, harness: "antigravity", source: "sweep", fetchImpl });
    assert.equal(sweepRes.ok, true);
    assert.equal(historyCalls.length, 1);
    assert.equal(historyCalls[0].external_id, activeId);
    assert.equal(historyCalls[0].session, "iPhone log upgrades");

    // Even a targeted hook sync for an archived sessionId must be skipped
    const targetedRes = await syncHarnessHistory({
      home: tmp,
      harness: "antigravity",
      sessionId: archivedId,
      session: "Voice listening fix",
      source: "hook",
      fetchImpl,
    });
    assert.equal(targetedRes.ok, true);
    assert.equal(historyCalls.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
