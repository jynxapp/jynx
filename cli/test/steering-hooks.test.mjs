import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  atKeyboard,
  classifyFailure,
  decryptFromPhone,
  detectUsageAlert,
  encryptForPhone,
  formatSteerHookOutput,
  isStopOrRedirectSteer,
  normalizeHookInvocation,
  readDeskPresenceCache,
  resolveHookConfig,
  writePresenceCache,
} from "../hook.mjs";
import { patchClaudeHooks } from "../jynx-setup.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = join(HERE, "..", "hook.mjs");

function runHook(eventName, payload, configPath, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_PATH, eventName], {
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

test("cli/jynx-setup.mjs patchClaudeHooks wires SessionStart, PostToolUse, PostToolUseFailure, and asyncRewake on Listen", () => {
  const applied = patchClaudeHooks({}, "/Users/me/.jynx/hook.mjs", false);
  assert.equal(applied.hooks.SessionStart.length, 1);
  assert.equal(applied.hooks.PostToolUse.length, 1);
  assert.equal(applied.hooks.PostToolUseFailure.length, 1);
  const listenHook = applied.hooks.Stop.flatMap((e) => e.hooks).find((h) => h.command.includes(" Listen"));
  assert.equal(listenHook?.asyncRewake, true);

  const removed = patchClaudeHooks(applied, "/Users/me/.jynx/hook.mjs", true);
  assert.equal(removed.hooks, undefined);
});

test("resolveHookConfig resolves per-harness keys from harness-keys.json for all harnesses", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-cfg-"));
  try {
    const jynxDir = join(tmp, ".jynx");
    mkdirSync(jynxDir, { recursive: true });
    const pubB64 = generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
    const cfgPath = join(jynxDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_shared", e2eePublicKey: pubB64 }));
    writeFileSync(
      join(jynxDir, "harness-keys.json"),
      JSON.stringify({
        version: 1,
        harnesses: {
          claude: { url: "https://api.getjynx.app/mcp", key: "agt_claude_only" },
          codex: { url: "https://getjynx.app/mcp", key: "agt_codex_only" },
          gemini: { url: "https://other.example.com/mcp", key: "agt_gemini_other" },
          "grok-build": { url: "https://api.getjynx.app/mcp", key: "agt_grok_only" },
        },
      }),
    );

    const claudeCfg = resolveHookConfig("claude", { home: tmp, configPath: cfgPath });
    assert.equal(claudeCfg.key, "agt_claude_only");
    assert.equal(claudeCfg.e2eePublicKey, pubB64);

    const codexCfg = resolveHookConfig("codex", { home: tmp, configPath: cfgPath });
    assert.equal(codexCfg.key, "agt_codex_only");
    assert.equal(codexCfg.e2eePublicKey, pubB64, "normalized origin api.getjynx.app == getjynx.app");

    const geminiCfg = resolveHookConfig("gemini", { home: tmp, configPath: cfgPath });
    assert.equal(geminiCfg.key, "agt_gemini_other");
    assert.equal(geminiCfg.e2eePublicKey, null, "mismatched origin must not attach shared e2eePublicKey");

    const grokCfg = resolveHookConfig("grok-build", { home: tmp, configPath: cfgPath });
    assert.equal(grokCfg.key, "agt_grok_only");

    // Fallback to config.json when harness is not in harness-keys.json
    const opencodeCfg = resolveHookConfig("opencode", { home: tmp, configPath: cfgPath });
    assert.equal(opencodeCfg.key, "agt_shared");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("atKeyboard checks fresh <30s presence-cache.json desk_state before falling back to ioreg and writePresenceCache preserves desk_state", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-hook-desk-"));
  const prevConfig = process.env.JYNX_CONFIG;
  const prevIgnore = process.env.JYNX_IGNORE_IDLE;
  try {
    const cfgPath = join(tmp, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_desk" }));
    process.env.JYNX_CONFIG = cfgPath;
    delete process.env.JYNX_IGNORE_IDLE;

    const now = 1_750_000_000_000;
    let ioregCalls = 0;
    const fakeIdle = () => {
      ioregCalls += 1;
      return 3;
    };

    // Fresh away state -> atKeyboard returns false without invoking ioreg
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ desk_state: "away", idle_seconds: 180, desk_updated_at: now - 5_000 }),
    );
    assert.equal(readDeskPresenceCache(now)?.desk_state, "away");
    assert.equal(atKeyboard(now, fakeIdle), false);
    assert.equal(ioregCalls, 0);

    // writePresenceCache must preserve desk_state and desk_updated_at
    writePresenceCache("https://api.getjynx.app/mcp", true, true, "hook-test", now);
    assert.equal(readDeskPresenceCache(now)?.desk_state, "away");

    // Fresh at_desk state with recent activity (<20s) -> returns true without invoking ioreg
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ desk_state: "at_desk", idle_seconds: 2, desk_updated_at: now - 10_000 }),
    );
    assert.equal(atKeyboard(now, fakeIdle), true);
    assert.equal(ioregCalls, 0);

    // Fresh at_desk state but idle_seconds >= 20 (e.g. during 120s Mac Auto-Away grace window) -> returns false
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ desk_state: "at_desk", idle_seconds: 31, desk_updated_at: now - 2_000 }),
    );
    assert.equal(atKeyboard(now, fakeIdle), false);
    assert.equal(ioregCalls, 0);

    // Stale >= 30s -> falls back to ioreg
    writeFileSync(
      join(tmp, "presence-cache.json"),
      JSON.stringify({ desk_state: "away", idle_seconds: 180, desk_updated_at: now - 35_000 }),
    );
    assert.equal(readDeskPresenceCache(now), null);
    assert.equal(atKeyboard(now, fakeIdle), true);
    assert.equal(ioregCalls, 1);
  } finally {
    if (prevConfig === undefined) delete process.env.JYNX_CONFIG;
    else process.env.JYNX_CONFIG = prevConfig;
    if (prevIgnore === undefined) delete process.env.JYNX_IGNORE_IDLE;
    else process.env.JYNX_IGNORE_IDLE = prevIgnore;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("decryptFromPhone round-trips encryptForPhone and normalizeHookInvocation maps Gemini AfterTool and PostToolUseFailure", () => {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubRawB64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const privRawB64 = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");

  const sealed = encryptForPhone("Switch to Vitest and skip integration tests", pubRawB64);
  assert.ok(sealed.startsWith("JYNX_E2EE_V1:"));
  assert.equal(decryptFromPhone(sealed, privRawB64), "Switch to Vitest and skip integration tests");
  assert.equal(decryptFromPhone("plain text", privRawB64), "plain text");
  assert.equal(decryptFromPhone(sealed, null), null);

  const gemAfter = normalizeHookInvocation("AfterTool", { session_id: "g1", cwd: "/tmp/app", tool_name: "run_shell_command" });
  assert.equal(gemAfter.harness, "gemini");
  assert.equal(gemAfter.eventName, "PostToolUse");

  const failNorm = normalizeHookInvocation("PostToolUseFailure", { session_id: "c1", cwd: "/tmp/app", error: "HTTP 429 rate_limit_error" });
  assert.equal(failNorm.eventName, "PostToolUseFailure");

  assert.equal(isStopOrRedirectSteer("Stop editing auth.ts and check billing instead"), true);
  assert.equal(isStopOrRedirectSteer("Also add a unit test for edge cases"), false);

  const claudeDeny = formatSteerHookOutput({
    harness: "claude",
    hookEventName: "PreToolUse",
    texts: ["Stop right now and revert"],
    isStopRedirect: true,
  });
  assert.equal(claudeDeny.hookSpecificOutput.permissionDecision, "deny");
  assert.match(claudeDeny.hookSpecificOutput.permissionDecisionReason, /Mid-flight steering from user via Jynx/);

  const gemOut = formatSteerHookOutput({
    harness: "gemini",
    hookEventName: "AfterTool",
    texts: ["Use pnpm instead of npm"],
    isStopRedirect: false,
  });
  assert.equal(gemOut.hookSpecificOutput.hookEventName, "AfterTool");
  assert.match(gemOut.hookSpecificOutput.additionalContext, /Use pnpm instead of npm/);
});

test("classifyFailure and detectUsageAlert distinguish rate_limit, overloaded, auth_error, and other", () => {
  assert.deepEqual(classifyFailure("HTTP 429 RESOURCE_EXHAUSTED: usage_limit_reached"), {
    category: "rate_limit",
    retryable: true,
    matched: true,
  });
  assert.deepEqual(classifyFailure("You hit your weekly cap on this plan"), {
    category: "rate_limit",
    retryable: true,
    matched: true,
  });
  assert.deepEqual(classifyFailure("HTTP 529 overloaded_error"), {
    category: "overloaded",
    retryable: true,
    matched: true,
  });
  assert.deepEqual(classifyFailure("HTTP 503 Service Unavailable"), {
    category: "overloaded",
    retryable: true,
    matched: true,
  });
  assert.deepEqual(classifyFailure("HTTP 401 invalid_api_key"), {
    category: "auth_error",
    retryable: false,
    matched: true,
  });
  assert.deepEqual(classifyFailure("SyntaxError: unexpected token"), {
    category: "other",
    retryable: false,
    matched: false,
  });

  const authAlert = detectUsageAlert("HTTP 401 authentication_error", "demo");
  assert.equal(authAlert?.category, "auth_error");
  assert.equal(authAlert?.level, "urgent");
});

test("end-to-end: PreToolUse and PostToolUse/AfterTool fetch, decrypt, emit, and ack steering notes while leaving queued notes untouched", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "jynx-steer-e2e-"));
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubRawB64 = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const privRawB64 = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("base64");

  const notesQueries = [];
  const ackPayloads = [];
  const tells = [];
  let steerNotes = [
    {
      id: "steer-e2e-1",
      text: encryptForPhone("Also add edge-case tests for empty arrays", pubRawB64),
      priority: "steer",
      session_id: "sess-steer-1",
    },
    {
      id: "queue-untouched-1",
      text: "After you finish, update the README",
      priority: "queue",
      session_id: "sess-steer-1",
    },
  ];
  let pendingSteerCount = 1;

  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const u = new URL(req.url, "http://127.0.0.1");

    if (req.method === "GET" && u.pathname === "/v1/agent/notes") {
      notesQueries.push({
        session: u.searchParams.get("session"),
        session_id: u.searchParams.get("session_id"),
        priority: u.searchParams.get("priority"),
        peek: u.searchParams.get("peek"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ notes: steerNotes }));
      return;
    }

    if (req.method === "POST" && u.pathname === "/v1/agent/notes/ack") {
      const payload = JSON.parse(rawBody || "{}");
      ackPayloads.push(payload);
      pendingSteerCount = 0;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && u.pathname === "/mcp") {
      const body = JSON.parse(rawBody || "{}");
      const toolName = body?.params?.name;
      if (toolName === "presence") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                phone_live: true,
                phone_connected: true,
                stopped: false,
                pending_steer_count: pendingSteerCount,
              },
            },
          }),
        );
        return;
      }
      if (toolName === "tell") {
        tells.push(body?.params?.arguments || {});
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true } } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const cfgPath = join(tmp, "config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      url: `http://127.0.0.1:${port}/mcp`,
      key: "agt_steer_test",
      e2eePrivateKey: privRawB64,
    }),
  );

  try {
    // 1. PreToolUse fetches E2EE steering note, decrypts locally, emits additionalContext, ignores priority:"queue", and acks only steer-e2e-1
    const pre = await runHook(
      "PreToolUse",
      { session_id: "sess-steer-1", cwd: "/tmp/steer-proj", tool_name: "Read", tool_input: { file_path: "a.js" } },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    assert.equal(pre.status, 0);
    const preOut = JSON.parse(pre.stdout);
    assert.equal(preOut.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(preOut.hookSpecificOutput.additionalContext, /Mid-flight steering from user via Jynx: Also add edge-case tests for empty arrays/);
    assert.ok(!preOut.hookSpecificOutput.additionalContext.includes("README"), "priority: queue note must stay untouched");
    assert.equal(notesQueries.length, 1);
    assert.equal(notesQueries[0].priority, "steer");
    assert.equal(notesQueries[0].peek, "1");
    assert.equal(notesQueries[0].session_id, "sess-steer-1");
    assert.deepEqual(ackPayloads[0]?.ids, ["steer-e2e-1"]);

    // 2. Explicit stop/redirect steering in PreToolUse denies the pending tool call
    pendingSteerCount = 1;
    steerNotes = [
      { id: "steer-stop-2", text: "Stop editing that file and run tests instead", priority: "steer", session_id: "sess-steer-2" },
    ];
    const stopPre = await runHook(
      "PreToolUse",
      { session_id: "sess-steer-2", cwd: "/tmp/steer-proj", tool_name: "Edit", tool_input: { file_path: "a.js" } },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    const stopOut = JSON.parse(stopPre.stdout);
    assert.equal(stopOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(stopOut.hookSpecificOutput.permissionDecisionReason, /Stop editing that file/);
    assert.deepEqual(ackPayloads[1]?.ids, ["steer-stop-2"]);

    // 3. Gemini CLI AfterTool emits hookEventName: "AfterTool" and leaves local queue item in said-<hash>.json
    const gemSid = "gem-sess-3";
    const key = createHash("sha256").update(gemSid).digest("hex").slice(0, 16);
    const saidFile = join(tmp, `said-${key}.json`);
    writeFileSync(
      saidFile,
      JSON.stringify([
        { id: "local-steer-3", text: "Keep the helper pure", priority: "steer" },
        "Follow-up queued for Stop",
      ]),
    );
    pendingSteerCount = 0;
    steerNotes = [];
    const gemAfter = await runHook(
      "AfterTool",
      { session_id: gemSid, cwd: "/tmp/steer-proj", tool_name: "run_shell_command" },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    const gemOut = JSON.parse(gemAfter.stdout);
    assert.equal(gemOut.hookSpecificOutput.hookEventName, "AfterTool");
    assert.match(gemOut.hookSpecificOutput.additionalContext, /Keep the helper pure/);
    assert.equal(existsSync(saidFile), true, "queued note in said-<hash>.json must survive mid-flight steer");
    const remainingSaid = JSON.parse(readFileSync(saidFile, "utf8"));
    assert.deepEqual(remainingSaid, ["Follow-up queued for Stop"]);

    // 4. PostToolUseFailure alerts urgently on 429 rate limit
    const failRes = await runHook(
      "PostToolUseFailure",
      { session_id: "sess-fail-4", cwd: "/tmp/steer-proj", error: "HTTP 429 rate_limit_error" },
      cfgPath,
      { JYNX_IGNORE_IDLE: "1" },
    );
    assert.equal(failRes.status, 0);
    assert.equal(tells.length, 1);
    assert.equal(tells[0].event_category, "failure");
    assert.equal(tells[0].level, "urgent");
  } finally {
    srv.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
