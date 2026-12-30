import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  addApprovedProject,
  buildSanitizedHandoffPrompt,
  classifyHeadlessFailure,
  CONTROL_META_KEYS as BRIDGE_CONTROL_META_KEYS,
  createBridgeController,
  createDeskPresenceState,
  createSessionTaskQueue,
  isStopCommand,
  nextBackupModelForTool,
  readSystemIdleSeconds,
  runHeadlessWithFailover,
  validateControlMeta,
} from "../bridge.mjs";
import {
  applyPreemptiveQuotaFailover,
  CONTROL_META_KEYS as SIDECAR_CONTROL_META_KEYS,
  createConversationQueue,
  fetchAntigravityModelQuotas,
  listenOverWebSocket,
  resolveNoteQueueKey,
  selectPreemptiveBackupModel,
  validateSidecarControlMeta,
} from "../jynx-antigravity-sidecar.mjs";
import { parseArgs, patchClaudeHooks, patchGeminiHooks } from "../jynx-setup.mjs";

test("patchClaudeHooks and patchGeminiHooks wire SessionStart, PostToolUse, PostToolUseFailure, asyncRewake on Listen, and Gemini AfterTool", () => {
  const hookPath = "/Users/me/.jynx/hook.mjs";
  const claude = patchClaudeHooks({}, hookPath);
  assert.ok(claude.hooks.SessionStart.some((e) => e.hooks[0].command.includes("SessionStart")));
  assert.ok(claude.hooks.PostToolUse.some((e) => e.hooks[0].command.includes("PostToolUse")));
  assert.ok(claude.hooks.PostToolUseFailure.some((e) => e.hooks[0].command.includes("PostToolUseFailure")));
  const listen = claude.hooks.Stop.flatMap((e) => e.hooks).find((h) => h.command.includes("Listen"));
  assert.equal(listen?.asyncRewake, true);

  const gemini = patchGeminiHooks({}, hookPath);
  assert.ok(gemini.hooks.AfterTool.some((e) => e.hooks[0].command.includes("AfterTool")));

  // Clean uninstall
  assert.equal(patchClaudeHooks(claude, hookPath, true).hooks, undefined);
  assert.equal(patchGeminiHooks(gemini, hookPath, true).hooks, undefined);

  // parseArgs wires `stats` subcommand + flags
  const statsArgs = parseArgs(["stats", "--days", "7", "--json", "--refresh"]);
  assert.equal(statsArgs.command, "stats");
  assert.equal(statsArgs.days, 7);
  assert.equal(statsArgs.json, true);
  assert.equal(statsArgs.refresh, true);
});

test("CONTROL_META_KEYS stays strict in both bridge.mjs and jynx-antigravity-sidecar.mjs", () => {
  const expected = ["model", "effort", "mode_values", "project_id", "plugin", "command"];
  assert.deepEqual([...BRIDGE_CONTROL_META_KEYS].sort(), [...expected].sort());
  assert.deepEqual([...SIDECAR_CONTROL_META_KEYS].sort(), [...expected].sort());

  for (const forbidden of [{ priority: "steer" }, { session_id: "sid-1" }, { handoff_id: "h-1" }]) {
    assert.deepEqual(validateControlMeta(forbidden), { ok: false, reason: "unknown_control_meta_key" });
    assert.deepEqual(validateSidecarControlMeta(forbidden), { ok: false, reason: "unknown_control_meta_key" });
  }
});

test("Antigravity sidecar per-conversation FIFO queue keeps Conv B steering unblocked while Conv A is slow", async () => {
  const q = createConversationQueue();
  const events = [];
  let releaseConvA;
  const gateA = new Promise((r) => (releaseConvA = r));

  // Conv A turn 1 blocks on gateA; Conv A turn 2 must wait behind turn 1
  const pA1 = q.enqueue("id:conv-a", async () => {
    events.push("A1:start");
    await gateA;
    events.push("A1:end");
  });
  const pA2 = q.enqueue("id:conv-a", async () => {
    events.push("A2:start");
    events.push("A2:end");
  });

  // Conv B steering arrives while Conv A is still blocked and must complete immediately!
  const pB1 = q.enqueue("id:conv-b", async () => {
    events.push("B1:start");
    events.push("B1:end");
  });

  await pB1;
  assert.deepEqual(events, ["A1:start", "B1:start", "B1:end"]);

  releaseConvA();
  await Promise.all([pA1, pA2]);
  assert.deepEqual(events, ["A1:start", "B1:start", "B1:end", "A1:end", "A2:start", "A2:end"]);
  assert.equal(q.size(), 0);

  // Verify resolveNoteQueueKey reads top-level session_id first
  assert.equal(resolveNoteQueueKey({ session_id: "abc-123", session: "Foo", text: "hi" }), "id:abc-123");

  // Verify listenOverWebSocket dispatches distinct sessions concurrently via per-conv queue
  class FakeWS {
    constructor() {
      this.readyState = 1;
      this.listeners = new Map();
      setTimeout(() => {
        this.emit("open", {});
        this.emit("message", { data: JSON.stringify({ type: "hello", phone_live: true, phone_connected: true }) });
        this.emit("message", {
          data: JSON.stringify({
            type: "notes",
            notes: [
              { id: "nA", session_id: "conv-A", text: "Slow task A", priority: "queue" },
              { id: "nB", session_id: "conv-B", text: "Steer B now", priority: "steer" },
            ],
          }),
        });
      }, 5);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, evt) {
      for (const fn of this.listeners.get(type) || []) fn(evt);
    }
    send() {}
    close() {
      this.emit("close", { code: 1000 });
    }
  }

  let wsInstance = null;
  let releaseWsA;
  const wsGateA = new Promise((r) => (releaseWsA = r));
  const wsOrder = [];
  const tmpHome = mkdtempSync(join(tmpdir(), "jynx-sidecar-ws-"));
  try {
    const wsPromise = listenOverWebSocket(
      { url: "https://api.getjynx.app/mcp", key: "agt_sidecar" },
      {
        clientId: "test-1",
        home: tmpHome,
        WebSocketImpl: class extends FakeWS {
          constructor(u, opts) {
            super(u, opts);
            wsInstance = this;
          }
        },
        onNotes: async (notes) => {
          const n = notes[0];
          wsOrder.push(`${n.id}:start`);
          if (n.id === "nA") await wsGateA;
          wsOrder.push(`${n.id}:end`);
          if (n.id === "nB") {
            releaseWsA();
            setTimeout(() => wsInstance?.close(), 10);
          }
        },
      },
    );
    await wsPromise;
    assert.deepEqual(wsOrder, ["nA:start", "nB:start", "nB:end", "nA:end"]);
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Antigravity sidecar reads live quotaInfo.remainingFraction and pre-emptively switches backup model at 0%", async () => {
  const lsResponse = {
    userStatus: {
      cascadeModelConfigData: {
        defaultOverrideModelConfig: { modelOrAlias: { model: "claude-opus-4-6" } },
        clientModelConfigs: [
          {
            label: "Claude Opus 4.6",
            modelOrAlias: { model: "claude-opus-4-6" },
            quotaInfo: { remainingFraction: 0 },
          },
          {
            label: "Gemini 2.5 Pro",
            modelOrAlias: { model: "gemini-2.5-pro" },
            quotaInfo: { remainingFraction: 0.85 },
          },
          {
            label: "Claude Sonnet 4.6",
            modelOrAlias: { model: "claude-sonnet-4-6" },
            quotaInfo: { remainingFraction: 0.4 },
          },
        ],
      },
    },
  };

  const fetchImpl = async (url) => {
    assert.match(String(url), /127\.0\.0\.1:43210\/exa\.language_server_pb\.LanguageServerService\/GetUserStatus/);
    return { ok: true, status: 200, json: async () => lsResponse };
  };

  const models = await fetchAntigravityModelQuotas({
    env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:43210", ANTIGRAVITY_CSRF_TOKEN: "csrf_tok" },
    fetchImpl,
  });
  assert.equal(models.length, 3);
  assert.equal(models[0].remainingFraction, 0);

  // Automatic highest-remaining selection when no preferred backup is set
  const autoDecision = selectPreemptiveBackupModel({ requestedModel: "claude-opus-4-6", models });
  assert.equal(autoDecision.switched, true);
  assert.equal(autoDecision.fromModel, "claude-opus-4-6");
  assert.equal(autoDecision.toModel, "gemini-2.5-pro");

  // Honors preferred backup model list when healthy
  const prefDecision = selectPreemptiveBackupModel({
    requestedModel: "claude-opus-4-6",
    models,
    preferredBackups: ["claude-sonnet-4-6"],
  });
  assert.equal(prefDecision.switched, true);
  assert.equal(prefDecision.toModel, "claude-sonnet-4-6");

  // applyPreemptiveQuotaFailover updates dispatchCtx.modelArg and announces via jynx.tell
  const tells = [];
  const res = await applyPreemptiveQuotaFailover(
    { model: "claude-opus-4-6", effort: null, modelArg: "claude-opus-4-6" },
    {
      conn: { url: "https://api.getjynx.app/mcp", key: "agt_ag" },
      sessionLabel: "API Refactor",
      env: { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:43210", ANTIGRAVITY_CSRF_TOKEN: "csrf_tok" },
      fetchImpl,
      callJynxImpl: async (_conn, tool, args) => {
        tells.push({ tool, args });
        return { ok: true };
      },
      preferredBackups: [],
    },
  );
  assert.equal(res.dispatchCtx.modelArg, "gemini-2.5-pro");
  assert.equal(res.quotaSwitch?.toModel, "gemini-2.5-pro");
  assert.equal(tells.length, 1);
  assert.equal(tells[0].tool, "tell");
  assert.match(tells[0].args.spoken, /zero percent quota/i);
  assert.ok(!/^heads up/i.test(tells[0].args.spoken), "quota switch notice must not start with filler opener");
  assert.equal(tells[0].args.session, "API Refactor");
});

test("Bridge SessionTaskQueue serializes same-session tasks, coalesces bursts within 2s, supports [STOP], and runs distinct sessions in parallel", async () => {
  let fakeNow = 10_000;
  const queuedNotifications = [];
  const queue = createSessionTaskQueue({
    coalesceWindowMs: 2000,
    nowFn: () => fakeNow,
    onQueued: (k, count) => queuedNotifications.push({ k, count }),
  });

  let releaseFirst;
  const firstGate = new Promise((r) => (releaseFirst = r));
  const executed = [];

  // Task 1 on session-1 starts immediately
  const p1 = queue.enqueue("session-1", { prompt: "Step 1" }, async ({ prompt }) => {
    executed.push({ session: "session-1", prompt });
    await firstGate;
    return { status: "completed", spoken: "done 1" };
  });

  // Task on session-2 runs immediately in parallel!
  const pOther = queue.enqueue("session-2", { prompt: "Parallel check" }, async ({ prompt }) => {
    executed.push({ session: "session-2", prompt });
    return { status: "completed", spoken: "done 2" };
  });
  const otherRes = await pOther;
  assert.equal(otherRes.status, "completed");
  assert.equal(executed.length, 2);

  // Two burst follow-ups on session-1 within 2000ms coalesce into a single follow-up run!
  fakeNow = 10_500;
  const p2 = queue.enqueue("session-1", { prompt: "Add logs", addDirs: ["/tmp/a"] }, async ({ prompt, addDirs }) => {
    executed.push({ session: "session-1", prompt, addDirs });
    return { status: "completed", spoken: "coalesced" };
  });
  fakeNow = 11_800; // 1.3s later -> coalesces!
  const p3 = queue.enqueue("session-1", { prompt: "And run tests", addDirs: ["/tmp/b"] }, async ({ prompt, addDirs }) => {
    executed.push({ session: "session-1", prompt, addDirs });
    return { status: "completed", spoken: "should-not-run-separately" };
  });
  assert.equal(queue.pendingCount("session-1"), 1);
  assert.equal(queuedNotifications.length, 1);

  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.spoken, "done 1");
  assert.equal(r2.spoken, "coalesced");
  assert.equal(r3.spoken, "coalesced");
  assert.equal(executed.length, 3);
  assert.equal(executed[2].prompt, "Add logs\n\nAnd run tests");
  assert.deepEqual(executed[2].addDirs, ["/tmp/a", "/tmp/b"]);

  // [STOP] cancels active child with SIGTERM and clears queued items
  assert.equal(isStopCommand("[STOP]"), true);
  assert.equal(isStopCommand("[stop] abort"), true);
  assert.equal(isStopCommand("please continue"), false);

  let killedSignal = null;
  let finishBlocked;
  const pRun = queue.enqueue("session-stop", { prompt: "Long task" }, ({ signal, onChildSpawned }) => {
    onChildSpawned({
      kill(sig) {
        killedSignal = sig;
      },
    });
    return new Promise((resolve) => {
      finishBlocked = resolve;
      signal.addEventListener("abort", () => resolve({ status: "cancelled" }), { once: true });
    });
  });
  const pQueued = queue.enqueue("session-stop", { prompt: "Waiting task" }, async () => ({ status: "completed" }));
  const cancelRes = queue.cancel("session-stop");
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.cancelledRunning, true);
  assert.equal(cancelRes.cancelledQueued, 1);
  assert.equal(killedSignal, "SIGTERM");
  assert.equal((await pRun).status, "cancelled");
  assert.equal((await pQueued).status, "cancelled");
  void finishBlocked;
});

test("Bridge 2-tier headless failover retries backup --model (Tier 1) and crosses harnesses with sanitized handoff (Tier 2), skipping auth errors", async () => {
  assert.equal(classifyHeadlessFailure("HTTP 429 Too Many Requests").category, "rate_limit");
  assert.equal(classifyHeadlessFailure("HTTP 429 Too Many Requests").failoverEligible, true);
  assert.equal(classifyHeadlessFailure("HTTP 529 overloaded_error").category, "overloaded");
  assert.equal(classifyHeadlessFailure("HTTP 529 overloaded_error").failoverEligible, true);
  assert.equal(classifyHeadlessFailure("HTTP 401 invalid_api_key").category, "auth_error");
  assert.equal(classifyHeadlessFailure("HTTP 401 invalid_api_key").failoverEligible, false);

  assert.equal(nextBackupModelForTool("claude", "claude-opus-4-6"), "claude-sonnet-4-6");
  assert.equal(nextBackupModelForTool("claude", "claude-sonnet-4-6"), "claude-haiku-4-5");
  assert.equal(nextBackupModelForTool("codex", "gpt-5"), "gpt-5-mini");
  assert.equal(nextBackupModelForTool("gemini", "gemini-2.5-pro"), "gemini-2.5-flash");

  // Tier 1 success: preserves forceNew=false (--resume) and switches to backup --model
  const t1Calls = [];
  const t1Res = await runHeadlessWithFailover({
    taskOpts: { prompt: "Fix tests", preferredTool: "claude", forceNew: false, controlMeta: { model: "claude-opus-4-6" } },
    runHeadlessTaskImpl: async (opts) => {
      t1Calls.push(opts);
      if (t1Calls.length === 1) return { status: "failed", tool: "claude", detail: "HTTP 429 rate_limit_error" };
      return { status: "completed", tool: "claude", spoken: "Fixed on Sonnet.", full: "Fixed on Sonnet." };
    },
  });
  assert.equal(t1Res.status, "completed");
  assert.equal(t1Res.failedOver?.tier, 1);
  assert.equal(t1Res.failedOver?.toModel, "claude-sonnet-4-6");
  assert.equal(t1Calls[1].forceNew, false);
  assert.equal(t1Calls[1].controlMeta?.model, "claude-sonnet-4-6");

  // Tier 2 success: Tier 1 also fails with 529 -> hands off to Codex with redacted prompt + jynx.tell
  const t2Calls = [];
  const t2Tells = [];
  const t2Res = await runHeadlessWithFailover({
    taskOpts: {
      prompt: "Deploy with key sk-ant-secret1234567890abcdef",
      preferredTool: "claude",
      forceNew: false,
      controlMeta: { model: "claude-opus-4-6" },
    },
    findBackupBinaryImpl: (tool) => (tool === "codex" ? { tool: "codex", path: "/usr/local/bin/codex" } : null),
    onTell: (args) => t2Tells.push(args),
    runHeadlessTaskImpl: async (opts) => {
      t2Calls.push(opts);
      if (opts.preferredTool === "claude") return { status: "failed", tool: "claude", detail: "HTTP 529 overloaded_error" };
      return { status: "completed", tool: "codex", spoken: "Codex finished it.", full: "Codex finished it." };
    },
  });
  assert.equal(t2Res.status, "completed");
  assert.equal(t2Res.failedOver?.tier, 2);
  assert.equal(t2Res.failedOver?.toTool, "codex");
  assert.equal(t2Calls.length, 3);
  assert.ok(!t2Calls[2].prompt.includes("sk-ant-secret1234567890abcdef"), "Secrets must be redacted in Tier 2 handoff");
  assert.ok(t2Calls[2].prompt.includes("[REDACTED:API_KEY]"));
  assert.equal(t2Calls[2].controlMeta, null);
  assert.equal(t2Tells.length, 1);
  assert.match(t2Tells[0].spoken, /handing this off to Codex/);

  // Auth error (401) must NEVER fail over silently
  let authAttempts = 0;
  const authRes = await runHeadlessWithFailover({
    taskOpts: { prompt: "Check status", preferredTool: "claude" },
    runHeadlessTaskImpl: async () => {
      authAttempts += 1;
      return { status: "failed", tool: "claude", detail: "HTTP 401 invalid_api_key" };
    },
  });
  assert.equal(authRes.status, "failed");
  assert.equal(authAttempts, 1);

  const sanitized = buildSanitizedHandoffPrompt({
    originalPrompt: "Continue auth fix",
    fromTool: "claude",
    recentTurns: [{ role: "user", text: "Bearer abcdefghijklmnopqrstuvwxyz123456" }],
  });
  assert.ok(!sanitized.includes("abcdefghijklmnopqrstuvwxyz123456"));
  assert.ok(sanitized.includes("[REDACTED:BEARER_TOKEN]"));
});

test("Bridge handles top-level handoff_id via GET /v1/agent/handoffs/:id and emits Auto-Away desk_presence over WS", async () => {
  // 1. Cross-platform idle reader (macOS ioreg, Win32 PowerShell, Linux xprintidle + GNOME Mutter fallback, graceful null)
  assert.equal(
    readSystemIdleSeconds({
      plat: "darwin",
      execFileSyncImpl: () => '    "HIDIdleTime" = 45000000000\n',
    }),
    45,
  );
  assert.equal(
    readSystemIdleSeconds({
      plat: "win32",
      execFileSyncImpl: () => "132.5\r\n",
    }),
    132.5,
  );
  assert.equal(
    readSystemIdleSeconds({
      plat: "linux",
      execFileSyncImpl: (cmd) => {
        if (cmd === "xprintidle") return "64000\n";
        throw new Error("unexpected");
      },
    }),
    64,
  );
  assert.equal(
    readSystemIdleSeconds({
      plat: "linux",
      execFileSyncImpl: (cmd) => {
        if (cmd === "xprintidle") throw new Error("ENOENT");
        if (cmd === "gdbus") return "(uint64 150000,)\n";
        throw new Error("unexpected");
      },
    }),
    150,
  );
  assert.equal(
    readSystemIdleSeconds({
      plat: "linux",
      execFileSyncImpl: () => {
        throw new Error("unavailable");
      },
    }),
    null,
  );

  // 2. Auto-Away state machine (requires 2 consecutive < 5s samples to return at_desk)
  const dp = createDeskPresenceState({ awayThresholdSeconds: 120, autoAwayEnabled: true, plat: "linux" });
  const s1 = dp.sample(10, 1_000_000);
  assert.equal(s1.state.desk_active, true);
  assert.equal(s1.wsFrame.type, "desk_presence");
  assert.equal(s1.wsFrame.source, "linux");
  const s2 = dp.sample(125, 1_125_000);
  assert.equal(s2.state.desk_active, false);
  assert.equal(s2.state.desk_state, "away");
  assert.equal(s2.changed, true);
  const s3 = dp.sample(2, 1_130_000); // Single mouse bump does NOT cancel away
  assert.equal(s3.state.desk_active, false);
  const s4 = dp.sample(1, 1_135_000); // Second consecutive active sample returns to desk
  assert.equal(s4.state.desk_active, true);
  assert.equal(s4.changed, true);

  // 3. Bridge controller handles top-level handoff_id AND sends desk_presence WS frame + writes presence-cache.json
  const tmp = mkdtempSync(join(tmpdir(), "jynx-bridge-handoff-"));
  try {
    mkdirSync(join(tmp, ".jynx"), { recursive: true });
    const repoDir = join(tmp, "proj");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(tmp, ".jynx", "config.json"), JSON.stringify({ url: "https://api.getjynx.app/mcp", key: "agt_bridge" }));
    addApprovedProject(repoDir, { home: tmp, defaultTool: "claude" });

    const handoffRequests = [];
    const headlessRuns = [];
    const sentWsFrames = [];
    const fetchImpl = async (url, init) => {
      const s = String(url);
      if (s.includes("/v1/agent/handoffs/hf_999")) {
        handoffRequests.push(s);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: "hf_999",
            source_agent_id: "claude",
            source_session: "Auth Fix",
            target_session: "Auth Fix",
            payload: {
              source_tool: "claude",
              target_tool: "codex",
              summary: "Fixed token refresh, tests remaining.",
              turns: [{ role: "user", text: "Finish the unit tests" }],
              cwd: repoDir,
            },
          }),
        };
      }
      if (s.endsWith("/mcp")) {
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ jsonrpc: "2.0", id: body.id, result: { structuredContent: { ok: true } } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ commands: [] }) };
    };

    let wsRef = null;
    class MockWS {
      constructor() {
        this.readyState = 1;
        this.listeners = new Map();
        wsRef = this;
        setTimeout(() => {
          this.emit("open", {});
          this.emit("message", {
            data: JSON.stringify({
              type: "hello",
              phone_live: true,
              phone_connected: true,
              notes: [{ id: "nh1", text: "Pick up where Claude left off", handoff_id: "hf_999", session: "Auth Fix", said_at: Date.now() }],
            }),
          });
          setTimeout(() => this.close(), 40);
        }, 5);
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, evt) {
        for (const fn of this.listeners.get(type) || []) fn(evt);
      }
      send(data) {
        sentWsFrames.push(data);
      }
      close() {
        this.emit("close", { code: 1000 });
      }
    }

    const ctrl = createBridgeController({
      plat: "linux",
      home: tmp,
      fetchImpl,
      awaitHeadlessTasks: true,
      readIdleSecondsImpl: () => 185,
      detectActiveToolsImpl: () => [],
      sleepGuard: { setActive() {} },
      runHeadlessTaskImpl: async (opts) => {
        headlessRuns.push(opts);
        return { status: "completed", tool: opts.preferredTool || "codex", spoken: "Handoff done.", full: "Handoff done." };
      },
    });

    await ctrl.runWebSocketOnce({ WebSocketImpl: MockWS });
    assert.equal(handoffRequests.length, 1);
    assert.equal(headlessRuns.length, 1);
    assert.equal(headlessRuns[0].preferredTool, "codex");
    assert.match(headlessRuns[0].prompt, /Fixed token refresh/);

    const deskFrames = sentWsFrames
      .filter((s) => typeof s === "string" && s.startsWith("{"))
      .map((s) => JSON.parse(s))
      .filter((f) => f.type === "desk_presence");
    assert.equal(deskFrames.length, 1);
    assert.equal(deskFrames[0].desk_active, false);
    assert.equal(deskFrames[0].idle_seconds, 185);
    assert.equal(deskFrames[0].source, "linux");

    const presCache = JSON.parse(readFileSync(join(tmp, ".jynx", "presence-cache.json"), "utf8"));
    assert.equal(presCache.desk_state, "away");
    assert.equal(presCache.idle_seconds, 185);
    void wsRef;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
