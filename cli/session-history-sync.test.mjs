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
  discoverHarnessCapabilities,
  encryptBoundedForPhone,
  opaqueProjectId,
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

    const wrapped = sanitizeTurnText(
      'Live voice request from the user via Jynx AirPods:\n"Fix the auth tests"\n\nInstructions:\n1. Call `jynx.status`\n2. Complete',
    );
    assert.equal(wrapped, "Fix the auth tests");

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
    assert.ok(manifest.plugins.some((p) => p.name === "my-skill" && p.kind === "skill"));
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
        JSON.stringify({ id: "ag1", role: "user", text: "Deploy check", timestamp: now - 3000 }),
        JSON.stringify({ id: "ag2", role: "model", parts: [{ thought: true, text: "thinking" }, { text: "Ready to deploy." }], timestamp: now - 2000 }),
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
