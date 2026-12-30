import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  collectUsageAnalytics,
  estimateCacheReadSavingsUsd,
  estimateTokenCostUsd,
  formatUsageStatsReport,
  loadSubscriptions,
  subscriptionsPath,
  usageAnalyticsPath,
} from "../usage-analytics.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(HERE, "..", "jynx-setup.mjs");

test("usage-analytics parses Claude cost-state, deduplicates message.usage by message.id, ignores <synthetic>, and scans subagents", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-usage-claude-"));
  try {
    const now = Date.parse("2026-12-26T12:00:00Z");
    const projDir = join(home, ".claude", "projects", "-Users-dev-myapp");
    const subDir = join(projDir, "sess-1", "subagents");
    mkdirSync(subDir, { recursive: true });

    // Session 1: streaming duplicates of msg_01 + <synthetic> row (must be ignored!)
    const s1Path = join(projDir, "sess-1.jsonl");
    const s1Lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-25T10:00:00Z",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500000, cache_creation_input_tokens: 2000 },
        },
      }),
      // Duplicate chunk with same message.id and finalized output_tokens -> must NOT double-count!
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-25T10:00:05Z",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 1000, output_tokens: 250, cache_read_input_tokens: 500000, cache_creation_input_tokens: 2000 },
        },
      }),
      // <synthetic> entry must be ignored completely!
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-25T10:00:08Z",
        message: {
          id: "msg_synth",
          model: "<synthetic>",
          usage: { input_tokens: 999999, output_tokens: 999999 },
        },
      }),
    ];
    writeFileSync(s1Path, s1Lines.join("\n") + "\n");

    // Session 2: has fallback message.usage AND two type:"cost-state" snapshots -> must prefer LATEST cost-state!
    const s2Path = join(projDir, "sess-2.jsonl");
    const s2Lines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T09:00:00Z",
        message: { id: "msg_fb", model: "claude-opus-4-6", usage: { input_tokens: 99999, output_tokens: 99999 } },
      }),
      JSON.stringify({
        type: "cost-state",
        timestamp: "2026-12-26T09:05:00Z",
        totalCostUSD: 1.0,
        modelUsage: {
          "claude-opus-4-6": { inputTokens: 10000, outputTokens: 1000, cacheReadInputTokens: 100000, costUSD: 1.0 },
        },
      }),
      JSON.stringify({
        type: "cost-state",
        timestamp: "2026-12-26T09:10:00Z",
        totalCostUSD: 4.5,
        totalLinesAdded: 120,
        totalLinesRemoved: 30,
        modelUsage: {
          "claude-opus-4-6": { inputTokens: 50000, outputTokens: 20000, cacheReadInputTokens: 1000000, costUSD: 4.5 },
        },
      }),
    ];
    writeFileSync(s2Path, s2Lines.join("\n") + "\n");

    // Subagent transcript inside subagents/*.jsonl
    const subPath = join(subDir, "agent-a1.jsonl");
    writeFileSync(
      subPath,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T09:08:00Z",
        message: {
          id: "msg_sub_1",
          model: "claude-haiku-4-5",
          usage: { input_tokens: 20000, output_tokens: 4000, cache_read_input_tokens: 100000 },
        },
      }) + "\n",
    );

    const r1 = collectUsageAnalytics({ home, now, days: 30 });
    const claude = r1.byHarness.claude;
    assert.ok(claude);
    assert.equal(claude.exactTokens, true);
    // Input: 1000 (s1) + 50000 (s2 latest cost-state) + 20000 (subagent) = 71000
    assert.equal(claude.inputTokens, 71_000);
    // Output: 250 (s1 deduped final) + 20000 (s2 latest cost-state) + 4000 (subagent) = 24250
    assert.equal(claude.outputTokens, 24_250);
    // Cache read: 500k + 1000k + 100k = 1.6M
    assert.equal(claude.cacheReadTokens, 1_600_000);
    assert.equal(claude.linesAdded, 120);
    assert.equal(claude.linesRemoved, 30);
    assert.equal(r1.byModel["<synthetic>"], undefined);

    // Persisted file has 0o600 permissions and byte-offset cursors
    const storeFile = usageAnalyticsPath(home);
    if (process.platform !== "win32") {
      assert.equal(statSync(storeFile).mode & 0o777, 0o600);
    }
    const stored = JSON.parse(readFileSync(storeFile, "utf8"));
    assert.equal(stored.files[s1Path].offset, statSync(s1Path).size);

    // Incremental append to s1Path: second scan reads ONLY appended bytes without double-counting msg_01!
    appendFileSync(
      s1Path,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-26T10:00:00Z",
        message: {
          id: "msg_02",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 0 },
        },
      }) + "\n",
    );
    const r2 = collectUsageAnalytics({ home, now, days: 30 });
    assert.equal(r2.byHarness.claude.inputTokens, 76_000);
    assert.equal(r2.byHarness.claude.outputTokens, 24_750);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("usage-analytics parses Antigravity, Codex, OpenCode, Cline/Roo, and activity-only Cursor/VS Code/Windsurf + ROI + npx getjynx stats", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-usage-all-"));
  const plat = "linux";
  try {
    const now = Date.parse("2026-12-26T15:00:00Z");

    // 1. Antigravity PLANNER_RESPONSE transcript
    const agDir = join(home, ".gemini", "antigravity", "brain", "conv-ag-1", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    writeFileSync(
      join(agDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-26T10:00:00Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 200_000,
          cache_read_tokens: 2_000_000,
          output_tokens: 50_000,
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-26T10:01:00Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 100_000,
          cache_read_tokens: 1_000_000,
          output_tokens: 25_000,
        }),
      ].join("\n") + "\n",
    );

    // 2. Codex rollout-*.jsonl with token_count + rate_limits
    const codexDir = join(home, ".codex", "sessions", "2026", "12", "26");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-2026-12-26T11-00-00.jsonl"),
      [
        JSON.stringify({ type: "session_meta", timestamp: "2026-12-26T11:00:00Z", payload: { id: "codex-1", model: "gpt-5" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-26T11:00:30Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 1_000_000,
                cached_input_tokens: 800_000,
                output_tokens: 100_000,
                reasoning_output_tokens: 40_000,
              },
            },
            rate_limits: { primary: { used_percent: 42, resets_at: 1798300000 } },
          },
        }),
      ].join("\n") + "\n",
    );

    // 3. OpenCode message JSON
    const ocDir = join(home, ".local", "share", "opencode", "storage", "message", "sess-oc-1");
    mkdirSync(ocDir, { recursive: true });
    writeFileSync(
      join(ocDir, "msg_1.json"),
      JSON.stringify({
        id: "msg_1",
        role: "assistant",
        modelID: "claude-sonnet-4-6",
        providerID: "anthropic",
        cost: 2.75,
        tokens: { input: 100_000, output: 20_000, reasoning: 5_000, cache: { read: 500_000, write: 10_000 } },
        time: { created: Date.parse("2026-12-26T12:00:00Z"), completed: Date.parse("2026-12-26T12:00:20Z") },
      }),
    );

    // 4. Cline ui_messages.json (`api_req_started`)
    const clineDir = join(home, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks", "task-1");
    mkdirSync(clineDir, { recursive: true });
    writeFileSync(
      join(clineDir, "ui_messages.json"),
      JSON.stringify([
        {
          ts: Date.parse("2026-12-26T13:00:00Z"),
          say: "api_req_started",
          text: JSON.stringify({
            tokensIn: 50_000,
            tokensOut: 10_000,
            cacheReads: 200_000,
            cacheWrites: 5_000,
            cost: 1.4,
            model: "claude-sonnet-4-6",
          }),
        },
      ]),
    );

    // 5. Cursor (activity-only: MUST NOT fabricate tokens or USD!)
    const cursorDir = join(home, ".cursor", "projects", "demo", "agent-transcripts");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      join(cursorDir, "chat-1.jsonl"),
      [
        JSON.stringify({ role: "user", timestamp: "2026-12-26T14:00:00Z", text: "Fix sidebar" }),
        JSON.stringify({ role: "assistant", timestamp: "2026-12-26T14:00:45Z", model: "grok-4", text: "Done." }),
        JSON.stringify({ role: "assistant", timestamp: "2026-12-26T14:01:30Z", model: "grok-4", text: "Verified." }),
      ].join("\n") + "\n",
    );

    // 6. User subscriptions in ~/.jynx/subscriptions.json
    mkdirSync(join(home, ".jynx"), { recursive: true });
    writeFileSync(subscriptionsPath(home), JSON.stringify({ antigravity: 20, codex: 20 }));

    const subs = loadSubscriptions(home);
    assert.equal(subs.configured, true);
    assert.equal(subs.totalMonthlyUsd, 40);

    const report = collectUsageAnalytics({ home, plat, now, days: 30 });
    assert.equal(report.localOnly, true);

    // Antigravity exact metrics
    const ag = report.byHarness.antigravity;
    assert.equal(ag.inputTokens, 300_000);
    assert.equal(ag.cacheReadTokens, 3_000_000);
    assert.equal(ag.outputTokens, 75_000);
    assert.equal(ag.turns, 2);
    assert.equal(ag.activeDurationMs, 60_000);
    assert.ok(ag.costUsd > 0);
    assert.ok(ag.cacheSavingsUsd > 0);

    // Codex splits cached_input_tokens out of input_tokens & captures rate_limits
    const codex = report.byHarness.codex;
    assert.equal(codex.inputTokens, 200_000);
    assert.equal(codex.cacheReadTokens, 800_000);
    assert.equal(codex.outputTokens, 100_000);
    assert.equal(codex.thinkingTokens, 40_000);
    assert.equal(report.rateLimits.codex?.primary?.used_percent, 42);

    // OpenCode exact cost + tokens
    assert.equal(report.byHarness.opencode.costUsd, 2.75);
    assert.equal(report.byHarness.opencode.cacheReadTokens, 500_000);

    // Cline exact cost + tokens
    assert.equal(report.byHarness.cline.costUsd, 1.4);
    assert.equal(report.byHarness.cline.inputTokens, 50_000);

    // Grok Build (Cursor) is strictly activity-only under canonical "grok-build" with ZERO fake tokens/dollars
    const grokBuild = report.byHarness["grok-build"];
    assert.ok(grokBuild);
    assert.equal(grokBuild.displayName, "Grok Build");
    assert.equal(grokBuild.telemetryMode, "activity_only");
    assert.equal(grokBuild.exactTokens, false);
    assert.equal(grokBuild.turns, 2);
    assert.equal(grokBuild.inputTokens, 0);
    assert.equal(grokBuild.outputTokens, 0);
    assert.equal(grokBuild.costUsd, 0);
    assert.equal(grokBuild.modelMix["grok-4"], 2);
    assert.equal(report.byHarness.cursor, undefined);

    // ROI multiplier + Cache-Read Savings ($) + 365-day bucket
    assert.equal(report.roi.configured, true);
    assert.equal(report.roi.monthlyPlanUsd, 40);
    assert.ok(report.roi.multiplier > 0);
    assert.ok(report.roi.cacheReadSavingsUsd > 0);
    assert.ok(report.days["2026-12-26"]);

    // Verify zero em-dashes in terminal output
    const textReport = formatUsageStatsReport(report);
    assert.ok(!textReport.includes("\u2014"), "stats report must contain zero em-dashes");
    assert.match(textReport, /Subscription ROI:/);
    assert.match(textReport, /Cache-Read Savings:/);
    assert.match(textReport, /\[activity only\]/);

    // Verify `npx getjynx stats --json` CLI execution with HOME override
    const cliJson = execFileSync(process.execPath, [CLI_ENTRY, "stats", "--json"], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
    });
    const parsedCli = JSON.parse(cliJson);
    assert.equal(parsedCli.localOnly, true);
    assert.ok(parsedCli.totals.costUsd > 0);

    // Verify pricing helper sanity
    assert.ok(estimateTokenCostUsd("claude-sonnet-4-6", { inputTokens: 1_000_000, outputTokens: 0 }) === 3);
    assert.ok(estimateCacheReadSavingsUsd("claude-sonnet-4-6", 1_000_000) === 2.7);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("usage-analytics forward-scans long (>300KB) sessions from byte 0 without truncating head entries", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-usage-long-"));
  try {
    const now = Date.parse("2026-12-26T15:00:00Z");
    const projDir = join(home, ".claude", "projects", "-Users-dev-long");
    mkdirSync(projDir, { recursive: true });
    const longPath = join(projDir, "long-session.jsonl");
    const filler = "x".repeat(4000);
    const lines = [];
    // 90 lines * ~4.2KB ~= 380KB (exceeds single 256KB chunk!)
    for (let i = 1; i <= 90; i++) {
      lines.push(
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-26T10:00:00Z",
          padding: filler,
          message: {
            id: `msg_long_${i}`,
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0 },
          },
        }),
      );
    }
    writeFileSync(longPath, lines.join("\n") + "\n");
    assert.ok(statSync(longPath).size > 300 * 1024);

    const report = collectUsageAnalytics({ home, now, days: 30 });
    assert.equal(report.byHarness.claude.inputTokens, 90 * 100);
    assert.equal(report.byHarness.claude.outputTokens, 90 * 50);
    assert.equal(report.byHarness.claude.turns, 90);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("usage-analytics Buffer fast-path preserves exact duration with nested timestamps, supports incremental activity-only JSONL, and skips unchanged disk rewrites", () => {
  const home = mkdtempSync(join(tmpdir(), "jynx-usage-perf-"));
  const plat = "linux";
  try {
    const now = Date.parse("2026-12-26T15:00:00Z");

    // 1. Claude JSONL with large non-usage lines (escaped fake timestamp inside content + nested snapshot.timestamp)
    const claudeDir = join(home, ".claude", "projects", "-Users-dev-fast");
    mkdirSync(claudeDir, { recursive: true });
    const claudeFile = join(claudeDir, "s-fast.jsonl");
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: `${"A".repeat(6000)} "timestamp":"1999-01-01T00:00:00Z" ${"B".repeat(2000)}`,
          },
          timestamp: "2026-12-26T10:00:00Z",
        }),
        // Nested snapshot.timestamp only (no top-level timestamp -> must fall back to file mtime, NOT use 2026-12-26T10:00:20Z)
        JSON.stringify({
          type: "file-history-snapshot",
          snapshot: { timestamp: "2026-12-26T10:00:20Z" },
        }),
        JSON.stringify({
          type: "progress",
          data: "x".repeat(4000),
          timestamp: "2026-12-26T10:00:30Z",
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-26T10:01:00Z",
          message: {
            id: "msg_fast_1",
            model: "claude-sonnet-4-6-20260101",
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50_000 },
          },
        }),
      ].join("\n") + "\n",
    );
    // Pin file mtime earlier than 10:00:00Z so file-history-snapshot's fallback mtime doesn't advance lastTs
    const pinnedSec = Date.parse("2026-12-26T09:50:00Z") / 1000;
    utimesSync(claudeFile, pinnedSec, pinnedSec);

    // 2. Antigravity JSONL with a large TOOL_RESULT line between PLANNER_RESPONSE turns
    const agDir = join(home, ".gemini", "antigravity", "brain", "conv-fast", ".system_generated", "logs");
    mkdirSync(agDir, { recursive: true });
    writeFileSync(
      join(agDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-26T11:00:00Z",
          content: "Run checks",
        }),
        JSON.stringify({
          step_index: 1,
          type: "TOOL_RESULT",
          created_at: "2026-12-26T11:00:45Z",
          content: "log ".repeat(2000),
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-26T11:01:00Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 10_000,
          output_tokens: 1_000,
          cache_read_tokens: 50_000,
        }),
      ].join("\n") + "\n",
    );

    // 3. Codex JSONL with a large non-token_count response_item between session_meta and token_count
    const codexDir = join(home, ".codex", "sessions", "2026", "12", "26");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "rollout-fast.jsonl"),
      [
        JSON.stringify({ type: "session_meta", timestamp: "2026-12-26T12:00:00Z", payload: { model: "gpt-5" } }),
        JSON.stringify({ type: "response_item", timestamp: "2026-12-26T12:00:25Z", payload: { text: "z".repeat(5000) } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-26T12:00:40Z",
          payload: {
            type: "token_count",
            info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 2000, output_tokens: 500, reasoning_output_tokens: 0 } },
          },
        }),
      ].join("\n") + "\n",
    );

    // 4. Activity-only JSONL files for Grok Build and Windsurf (testing incremental append without double-counting)
    const cursorDir = join(home, ".cursor", "projects", "p1", "agent-transcripts");
    mkdirSync(cursorDir, { recursive: true });
    const cursorFile = join(cursorDir, "chat-inc.jsonl");
    writeFileSync(
      cursorFile,
      [
        JSON.stringify({ role: "user", timestamp: "2026-12-26T13:00:00Z", text: "Hi" }),
        JSON.stringify({ role: "assistant", timestamp: "2026-12-26T13:00:20Z", model: "grok-4", text: "Done 1" }),
      ].join("\n") + "\n",
    );

    const wsDir = join(home, ".codeium", "windsurf");
    mkdirSync(wsDir, { recursive: true });
    const wsFile = join(wsDir, "cascade-inc.jsonl");
    writeFileSync(
      wsFile,
      JSON.stringify({ timestamp: "2026-12-26T13:10:00Z", model: "claude-sonnet-4-6", text: "Step 1" }) + "\n",
    );

    const r1 = collectUsageAnalytics({ home, plat, now, days: 30, persist: true });
    // Claude duration: 10:00:00 -> 10:00:30 (+30s) -> 10:01:00 (+30s) = 60_000ms
    assert.equal(r1.byHarness.claude.activeDurationMs, 60_000);
    assert.equal(r1.byHarness.claude.inputTokens, 1000);
    // Antigravity duration from TOOL_RESULT (11:00:45) -> PLANNER_RESPONSE (11:01:00) = 15_000ms
    assert.equal(r1.byHarness.antigravity.activeDurationMs, 15_000);
    // Codex duration from response_item (12:00:25) -> token_count (12:00:40) = 15_000ms
    assert.equal(r1.byHarness.codex.activeDurationMs, 15_000);
    assert.equal(r1.byHarness["grok-build"].turns, 1);
    assert.equal(r1.byHarness["grok-build"].activeDurationMs, 20_000);
    assert.equal(r1.byHarness.windsurf.turns, 1);

    // Dirty-gated persistence: set store mtime back 60s and re-run with zero file/param changes -> must NOT rewrite store
    const storeFile = usageAnalyticsPath(home);
    const oldStoreSec = Math.floor(Date.now() / 1000) - 60;
    utimesSync(storeFile, oldStoreSec, oldStoreSec);
    const mtimeBefore = statSync(storeFile).mtimeMs;

    const rUnchanged = collectUsageAnalytics({ home, plat, now, days: 30, persist: true });
    assert.equal(rUnchanged.byHarness.claude.inputTokens, 1000);
    assert.equal(statSync(storeFile).mtimeMs, mtimeBefore, "unchanged stats run must skip rewriting usage-analytics.json");

    // Incremental append to Grok Build and Windsurf JSONL files advances offsets and accumulates cleanly
    appendFileSync(
      cursorFile,
      JSON.stringify({ role: "assistant", timestamp: "2026-12-26T13:00:50Z", model: "grok-4", text: "Done 2" }) + "\n",
    );
    appendFileSync(
      wsFile,
      JSON.stringify({ timestamp: "2026-12-26T13:10:25Z", model: "claude-sonnet-4-6", text: "Step 2" }) + "\n",
    );

    const r2 = collectUsageAnalytics({ home, plat, now, days: 30, persist: true });
    assert.equal(r2.byHarness["grok-build"].turns, 2);
    assert.equal(r2.byHarness["grok-build"].activeDurationMs, 50_000);
    assert.equal(r2.byHarness.windsurf.turns, 2);
    assert.equal(r2.byHarness.windsurf.activeDurationMs, 25_000);
    assert.notEqual(statSync(storeFile).mtimeMs, mtimeBefore, "changed logs must trigger usage-analytics.json write");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
