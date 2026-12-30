#!/usr/bin/env node
/**
 * 100% Local Cross-Harness Usage & Subscription ROI Engine.
 *
 * Strictly local-only: NEVER uploads token counts, costs, or prompts to any server.
 * Persists incremental byte-offset cursors in `~/.jynx/usage-analytics.json` (0o600),
 * forward-scanning from byte 0 on first encounter so long sessions are never truncated.
 * Reads optional monthly subscription prices from `~/.jynx/subscriptions.json`.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { atomicWriteJsonSync, readJsonNoSymlink } from "./core/fs-atomic.mjs";
import { vsCodeUserDir } from "./core/paths.mjs";
import { getHarnessDisplayName, HARNESSES, normalizeHarnessId } from "./harnesses/registry.mjs";

export const ANALYTICS_SCHEMA_VERSION = 1;
const MAX_CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STEP_GAP_MS = 5 * 60 * 1000;
const DAYS_WINDOW = 365;

export const HARNESS_DISPLAY_NAMES = Object.fromEntries(
  HARNESSES.map((h) => [h.id, h.displayName]),
);

/**
 * Local API-equivalent pricing table (USD per 1,000,000 tokens).
 * Used strictly on-device to estimate API-equivalent value and cache-read savings.
 */
export const MODEL_PRICING_PER_MILLION = {
  // Anthropic Claude
  "claude-opus-4-6": { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-5": { input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-1": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-opus-4": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-5": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-3-7-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-3-5-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  // Google Gemini / Antigravity
  "gemini-4": { input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.25 },
  "gemini-3-pro": { input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.25 },
  "gemini-3-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.25 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  // OpenAI / Codex
  "gpt-5-mini": { input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 },
  "gpt-5": { input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  o3: { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  "gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  "gpt-4o": { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 },
  // xAI Grok
  "grok-4": { input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 3.0 },
  "grok-3-mini": { input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0.3 },
  "grok-3": { input: 3.0, output: 15.0, cacheRead: 0.75, cacheWrite: 3.0 },
};

/** Neutral fallback rate used only when a log omits model ID or uses an unrecognized model. */
const DEFAULT_PRICING = { input: 2.0, output: 10.0, cacheRead: 0.25, cacheWrite: 2.5 };

const SORTED_MODEL_PRICING_KEYS = Object.keys(MODEL_PRICING_PER_MILLION).sort((a, b) => b.length - a.length);
const MODEL_PRICING_CACHE = new Map();
const MAX_MODEL_PRICING_CACHE = 256;

/** Normalizes any model identifier to its closest local pricing entry. */
export function resolveModelPricing(rawModel) {
  const cacheKey = typeof rawModel === "string" ? rawModel : String(rawModel || "");
  const cached = MODEL_PRICING_CACHE.get(cacheKey);
  if (cached) return cached;

  let resolved = DEFAULT_PRICING;
  const s = cacheKey
    .trim()
    .toLowerCase()
    .replace(/^[^/]+\//, "");
  if (s && s !== "unknown") {
    if (MODEL_PRICING_PER_MILLION[s]) {
      resolved = MODEL_PRICING_PER_MILLION[s];
    } else {
      const cleaned = s.replace(/\./g, "-").replace(/-(?:20\d{6}|latest|low|medium|high|xhigh|max|thinking)$/g, "");
      if (MODEL_PRICING_PER_MILLION[cleaned]) {
        resolved = MODEL_PRICING_PER_MILLION[cleaned];
      } else {
        let matched = null;
        for (const key of SORTED_MODEL_PRICING_KEYS) {
          if (s.includes(key) || cleaned.includes(key)) {
            matched = MODEL_PRICING_PER_MILLION[key];
            break;
          }
        }
        if (matched) {
          resolved = matched;
        } else if (s.includes("opus")) {
          resolved = MODEL_PRICING_PER_MILLION["claude-opus-4-6"];
        } else if (s.includes("sonnet")) {
          resolved = MODEL_PRICING_PER_MILLION["claude-sonnet-4-6"];
        } else if (s.includes("haiku")) {
          resolved = MODEL_PRICING_PER_MILLION["claude-haiku-4-5"];
        } else if (s.includes("gemini") && s.includes("flash")) {
          resolved = MODEL_PRICING_PER_MILLION["gemini-2.5-flash"];
        } else if (s.includes("gemini") || s.includes("neon") || s.includes("carbon") || s.includes("hydrogen")) {
          resolved = MODEL_PRICING_PER_MILLION["gemini-4"];
        } else if (s.includes("codex") || s.includes("gpt-5")) {
          resolved = MODEL_PRICING_PER_MILLION["gpt-5"];
        }
      }
    }
  }

  if (MODEL_PRICING_CACHE.size >= MAX_MODEL_PRICING_CACHE) MODEL_PRICING_CACHE.clear();
  MODEL_PRICING_CACHE.set(cacheKey, resolved);
  return resolved;
}

/** Computes API-equivalent cost in USD from token counts. */
export function estimateTokenCostUsd(
  model,
  { inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, thinkingTokens = 0 } = {},
) {
  const p = resolveModelPricing(model);
  const billableOut = Math.max(0, Number(outputTokens || 0)) + Math.max(0, Number(thinkingTokens || 0));
  const usd =
    (Math.max(0, Number(inputTokens || 0)) * p.input +
      billableOut * p.output +
      Math.max(0, Number(cacheReadTokens || 0)) * p.cacheRead +
      Math.max(0, Number(cacheWriteTokens || 0)) * p.cacheWrite) /
    1_000_000;
  return Number.isFinite(usd) ? usd : 0;
}

/** Computes USD saved by cache hits compared to paying full input token rate. */
export function estimateCacheReadSavingsUsd(model, cacheReadTokens = 0) {
  const tokens = Math.max(0, Number(cacheReadTokens || 0));
  if (tokens <= 0) return 0;
  const p = resolveModelPricing(model);
  const diff = Math.max(0, p.input - p.cacheRead);
  return (tokens * diff) / 1_000_000;
}

export function usageAnalyticsPath(home = homedir()) {
  return join(home, ".jynx", "usage-analytics.json");
}

export function subscriptionsPath(home = homedir()) {
  return join(home, ".jynx", "subscriptions.json");
}

function safeLstat(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function toDayKey(tsMs, fallbackMs = Date.now()) {
  const n = Number(tsMs);
  const ms = Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : fallbackMs;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) {
    return new Date(fallbackMs).toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

function parseTimestampMs(raw, fallbackMs = Date.now()) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? num * 1000 : num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

/**
 * Loads optional user subscription prices from `~/.jynx/subscriptions.json`.
 * Supports `{ "claude": 200, "codex": 20 }`, `{ "claude": { "name": "Claude Max", "monthlyUsd": 200 } }`,
 * or `{ "plans": [{ "harness": "claude", "name": "Claude Max", "monthlyUsd": 200 }] }`.
 */
export function loadSubscriptions(home = homedir(), override = null) {
  const raw = override !== null ? override : readJsonNoSymlink(subscriptionsPath(home));
  const plans = [];
  if (!raw || typeof raw !== "object") {
    return { configured: false, totalMonthlyUsd: 0, byHarness: {}, plans: [] };
  }
  const addPlan = (harnessRaw, entry) => {
    const harness = normalizeHarnessId(harnessRaw);
    if (!harness) return;
    if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
      plans.push({ harness, name: getHarnessDisplayName(harness), monthlyUsd: entry });
    } else if (entry && typeof entry === "object") {
      const price = Number(entry.monthlyUsd ?? entry.monthly_usd ?? entry.monthlyPriceUsd ?? entry.priceUsd ?? entry.price ?? NaN);
      if (Number.isFinite(price) && price >= 0) {
        plans.push({
          harness,
          name: String(entry.name || getHarnessDisplayName(harness)).trim(),
          monthlyUsd: price,
        });
      }
    }
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object") addPlan(item.harness || item.provider || item.id, item);
    }
  } else if (Array.isArray(raw.plans) || Array.isArray(raw.subscriptions)) {
    const list = Array.isArray(raw.plans) ? raw.plans : raw.subscriptions;
    for (const item of list) {
      if (item && typeof item === "object") addPlan(item.harness || item.provider || item.id, item);
    }
  } else {
    for (const [k, v] of Object.entries(raw)) {
      if (k === "version" || k === "updatedAt") continue;
      addPlan(k, v);
    }
  }
  const byHarness = {};
  let totalMonthlyUsd = 0;
  for (const p of plans) {
    byHarness[p.harness] = (byHarness[p.harness] || 0) + p.monthlyUsd;
    totalMonthlyUsd += p.monthlyUsd;
  }
  return {
    configured: plans.length > 0 && totalMonthlyUsd > 0,
    totalMonthlyUsd: roundUsd(totalMonthlyUsd),
    byHarness,
    plans,
  };
}

function roundUsd(n) {
  return Math.round((Number(n) || 0) * 10_000) / 10_000;
}

function emptyBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    turns: 0,
    activeDurationMs: 0,
    linesAdded: 0,
    linesRemoved: 0,
  };
}

function addIntoBucket(target, delta) {
  target.inputTokens += Math.max(0, Number(delta.inputTokens || 0));
  target.outputTokens += Math.max(0, Number(delta.outputTokens || 0));
  target.thinkingTokens += Math.max(0, Number(delta.thinkingTokens || 0));
  target.cacheReadTokens += Math.max(0, Number(delta.cacheReadTokens || 0));
  target.cacheWriteTokens += Math.max(0, Number(delta.cacheWriteTokens || 0));
  target.costUsd += Math.max(0, Number(delta.costUsd || 0));
  target.cacheSavingsUsd += Math.max(0, Number(delta.cacheSavingsUsd || 0));
  target.turns += Math.max(0, Number(delta.turns || 0));
  target.activeDurationMs += Math.max(0, Number(delta.activeDurationMs || 0));
  target.linesAdded += Math.max(0, Number(delta.linesAdded || 0));
  target.linesRemoved += Math.max(0, Number(delta.linesRemoved || 0));
}

function ensureNestedBucket(mapObj, key) {
  if (!mapObj[key]) mapObj[key] = emptyBucket();
  return mapObj[key];
}

function walkMatchingFiles(rootDir, { maxDepth = 4, filter = () => true, out = [] } = {}, depth = 0) {
  if (depth > maxDepth || !existsSync(rootDir)) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = join(rootDir, ent.name);
    if (ent.isDirectory()) {
      walkMatchingFiles(full, { maxDepth, filter, out }, depth + 1);
    } else if (ent.isFile() && filter(full, ent.name)) {
      try {
        const st = statSync(full);
        out.push({ path: full, dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // File disappeared during scan.
      }
    }
  }
  return out;
}

const BUF_KEY_TIMESTAMP = Buffer.from('"timestamp"');
const BUF_KEY_CREATED_AT = Buffer.from('"created_at"');
const BUF_KEY_CREATED_AT_CAMEL = Buffer.from('"createdAt"');

const CLAUDE_TS_KEYS = [BUF_KEY_TIMESTAMP, BUF_KEY_CREATED_AT, BUF_KEY_CREATED_AT_CAMEL];
const ANTIGRAVITY_TS_KEYS = [BUF_KEY_CREATED_AT, BUF_KEY_TIMESTAMP];
const CODEX_TS_KEYS = [BUF_KEY_TIMESTAMP];

const CLAUDE_FULL_PARSE_NEEDLES = [
  Buffer.from('"usage"'),
  Buffer.from("cost-state"),
  Buffer.from("cost_state"),
  Buffer.from("COST-STATE"),
  Buffer.from("COST_STATE"),
  Buffer.from("Cost-State"),
  Buffer.from("Cost_State"),
  Buffer.from('"costUSD"'),
  Buffer.from('"cost_usd"'),
];
const ANTIGRAVITY_FULL_PARSE_NEEDLES = [
  Buffer.from("PLANNER_RESPONSE"),
  Buffer.from("planner_response"),
  Buffer.from("Planner_Response"),
];
const CODEX_FULL_PARSE_NEEDLES = [
  Buffer.from("token_count"),
  Buffer.from("session_meta"),
  Buffer.from("turn_context"),
];

const TOP_LEVEL_SCAN_WINDOW = 1024;

function isAsciiWs(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function trimmedObjectBounds(buf) {
  let start = 0;
  let end = buf.length - 1;
  while (start <= end && isAsciiWs(buf[start])) start++;
  while (end >= start && isAsciiWs(buf[end])) end--;
  if (start >= end || buf[start] !== 0x7b || buf[end] !== 0x7d) return null;
  return { start, end };
}

function hasAnyBufferNeedle(buf, needles) {
  for (let i = 0; i < needles.length; i++) {
    if (buf.indexOf(needles[i]) !== -1) return true;
  }
  return false;
}

/**
 * Checks whether a JSON key starting at `idx` inside `buf[start..end]` sits at top-level object depth 1
 * without decoding or parsing the full line. Returns `"top"`, `"nested"`, or `"unknown"` (caller falls back to JSON.parse).
 */
function classifyJsonKeyDepth(buf, start, end, idx) {
  // Key must follow `{` or `,` (skipping whitespace), which also rejects escaped `\"key\"` inside strings.
  let prev = idx - 1;
  while (prev >= start && isAsciiWs(buf[prev])) prev--;
  if (prev < start || (buf[prev] !== 0x7b && buf[prev] !== 0x2c)) return "nested";

  // Case A: near the start of the JSON object -> forward depth scan from `{` to `idx`.
  if (idx - start <= TOP_LEVEL_SCAN_WINDOW) {
    let inString = false;
    let escaped = false;
    let braceDepth = 0;
    let bracketDepth = 0;
    for (let i = start; i < idx; i++) {
      const b = buf[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (b === 0x5c) {
          escaped = true;
        } else if (b === 0x22) {
          inString = false;
        }
      } else if (b === 0x22) {
        inString = true;
      } else if (b === 0x7b) {
        braceDepth++;
      } else if (b === 0x7d) {
        braceDepth--;
      } else if (b === 0x5b) {
        bracketDepth++;
      } else if (b === 0x5d) {
        bracketDepth--;
      }
    }
    if (inString) return "nested";
    return braceDepth === 1 && bracketDepth === 0 ? "top" : "nested";
  }

  // Case B: near the end of the JSON object -> forward depth balance from `idx` to closing `}`.
  if (end - idx <= TOP_LEVEL_SCAN_WINDOW) {
    let inString = false;
    let escaped = false;
    let braceDelta = 0;
    let bracketDelta = 0;
    for (let i = idx; i <= end; i++) {
      const b = buf[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (b === 0x5c) {
          escaped = true;
        } else if (b === 0x22) {
          inString = false;
        }
      } else if (b === 0x22) {
        inString = true;
      } else if (b === 0x7b) {
        braceDelta++;
      } else if (b === 0x7d) {
        braceDelta--;
      } else if (b === 0x5b) {
        bracketDelta++;
      } else if (b === 0x5d) {
        bracketDelta--;
      }
    }
    if (inString) return "unknown";
    return braceDelta === -1 && bracketDelta === 0 ? "top" : "nested";
  }

  return "unknown";
}

function readScalarValueAfterKey(buf, keyEnd, end) {
  let i = keyEnd;
  while (i <= end && isAsciiWs(buf[i])) i++;
  if (i > end || buf[i] !== 0x3a) return { kind: "not_key" };
  i++;
  while (i <= end && isAsciiWs(buf[i])) i++;
  if (i > end) return { kind: "unknown" };

  const first = buf[i];
  if (first === 0x22) {
    const valStart = i + 1;
    const limit = Math.min(end, valStart + 64);
    for (let j = valStart; j <= limit; j++) {
      const b = buf[j];
      if (b === 0x5c) return { kind: "unknown" };
      if (b === 0x22) {
        return { kind: "value", value: buf.subarray(valStart, j).toString("utf8") };
      }
    }
    return { kind: "unknown" };
  }
  if ((first >= 0x30 && first <= 0x39) || first === 0x2d) {
    let j = i + 1;
    const limit = Math.min(end, i + 24);
    while (j <= limit) {
      const b = buf[j];
      if ((b >= 0x30 && b <= 0x39) || b === 0x2e || b === 0x65 || b === 0x45 || b === 0x2b || b === 0x2d) {
        j++;
      } else {
        break;
      }
    }
    const num = Number(buf.subarray(i, j).toString("ascii"));
    if (Number.isFinite(num)) return { kind: "value", value: num };
    return { kind: "unknown" };
  }
  if (
    i + 3 <= end &&
    buf[i] === 0x6e &&
    buf[i + 1] === 0x75 &&
    buf[i + 2] === 0x6c &&
    buf[i + 3] === 0x6c
  ) {
    return { kind: "null" };
  }
  return { kind: "unknown" };
}

/**
 * Extracts a top-level timestamp from a JSON object buffer without running `JSON.parse`.
 * Returns `{ ok: true, ts }` when exact, or `{ ok: false }` when the caller should fall back to `JSON.parse`.
 */
function extractTopLevelTimestampFromBuf(buf, keyBufs, fallbackMs) {
  const bounds = trimmedObjectBounds(buf);
  if (!bounds) return { ok: false };
  const { start, end } = bounds;

  for (let k = 0; k < keyBufs.length; k++) {
    const keyBuf = keyBufs[k];
    const firstIdx = buf.indexOf(keyBuf, start);
    if (firstIdx === -1 || firstIdx > end) continue;

    const lastIdx = buf.lastIndexOf(keyBuf, end);
    const positions = lastIdx === firstIdx ? [firstIdx] : [lastIdx, firstIdx];
    let sawUnknown = false;

    for (let p = 0; p < positions.length; p++) {
      const idx = positions[p];
      const depth = classifyJsonKeyDepth(buf, start, end, idx);
      if (depth === "nested") continue;
      if (depth === "unknown") {
        sawUnknown = true;
        continue;
      }
      const scalar = readScalarValueAfterKey(buf, idx + keyBuf.length, end);
      if (scalar.kind === "value") {
        return { ok: true, ts: parseTimestampMs(scalar.value, fallbackMs) };
      }
      if (scalar.kind === "null") {
        break; // Top-level key is explicitly null; try next fallback key.
      }
      sawUnknown = true;
    }

    if (sawUnknown) return { ok: false };
  }

  return { ok: true, ts: fallbackMs };
}

/**
 * Incrementally forward-scans a JSONL file from `startOffset` (0 on first encounter!)
 * in bounded chunks up to EOF without truncating long sessions.
 * Advances `nextOffset` only through the last complete newline-terminated line (or complete JSON at EOF).
 * Optional `filter` enables behavior-preserving Buffer pre-filtering (`fullParseNeedles` + `onSkippedLine`).
 */
export function scanJsonlIncremental(filePath, startOffset, onObject, filter = null) {
  const st = safeLstat(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  const size = st.size;
  const begin = Math.max(0, Math.min(Number(startOffset || 0), size));
  if (begin >= size) {
    return { nextOffset: size, bytesRead: 0, linesParsed: 0, st };
  }

  let fd;
  try {
    fd = openSync(filePath, "r");
  } catch {
    return null;
  }

  const needles = filter?.fullParseNeedles || null;
  const onSkippedLine = typeof filter?.onSkippedLine === "function" ? filter.onSkippedLine : null;

  const processLineBuf = (lineBuf, requireClosingBrace) => {
    if (lineBuf.length === 0 || lineBuf.length > MAX_LINE_BYTES) return false;
    let firstNonWs = 0;
    while (firstNonWs < lineBuf.length && isAsciiWs(lineBuf[firstNonWs])) firstNonWs++;
    if (firstNonWs >= lineBuf.length || lineBuf[firstNonWs] !== 0x7b) return false;
    if (requireClosingBrace) {
      let lastNonWs = lineBuf.length - 1;
      while (lastNonWs >= firstNonWs && isAsciiWs(lineBuf[lastNonWs])) lastNonWs--;
      if (lineBuf[lastNonWs] !== 0x7d) return false;
    }
    if (needles && !hasAnyBufferNeedle(lineBuf, needles)) {
      if (onSkippedLine && onSkippedLine(lineBuf)) {
        return true;
      }
    }
    const text = lineBuf.toString("utf8").trim();
    if (!text.startsWith("{") || (requireClosingBrace && !text.endsWith("}"))) return false;
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object") {
        onObject(obj);
        return true;
      }
    } catch {
      // Skip malformed JSONL line.
    }
    return false;
  };

  let pos = begin;
  let nextOffset = begin;
  let carry = Buffer.alloc(0);
  let carryStartOffset = begin;
  let linesParsed = 0;
  const buf = Buffer.allocUnsafe(Math.min(MAX_CHUNK_BYTES, Math.max(4096, size - begin)));

  try {
    while (pos < size) {
      const toRead = Math.min(buf.length, size - pos);
      const n = readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      const chunk = buf.subarray(0, n);
      let sliceStart = 0;
      let nlIdx = chunk.indexOf(0x0a, sliceStart);

      while (nlIdx !== -1) {
        const piece = chunk.subarray(sliceStart, nlIdx);
        const lineBuf = carry.length > 0 ? Buffer.concat([carry, piece]) : piece;
        const lineEndOffset = pos + nlIdx + 1;
        carry = Buffer.alloc(0);
        carryStartOffset = lineEndOffset;
        sliceStart = nlIdx + 1;
        nextOffset = lineEndOffset;

        if (processLineBuf(lineBuf, false)) {
          linesParsed += 1;
        }
        nlIdx = chunk.indexOf(0x0a, sliceStart);
      }

      if (sliceStart < n) {
        const rem = chunk.subarray(sliceStart, n);
        if (carry.length + rem.length <= MAX_LINE_BYTES) {
          carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
        } else {
          // Oversized single line: discard buffer and advance past it once newline arrives.
          carry = Buffer.alloc(0);
        }
      }
      pos += n;
    }

    // Handle final line without trailing newline ONLY if valid complete JSON.
    if (carry.length > 0 && carry.length <= MAX_LINE_BYTES) {
      if (processLineBuf(carry, true)) {
        linesParsed += 1;
        nextOffset = size;
      } else {
        // Partial line still being flushed: keep cursor at carryStartOffset for next scan.
        nextOffset = carryStartOffset;
      }
    }
  } finally {
    closeSync(fd);
  }

  return { nextOffset, bytesRead: size - begin, linesParsed, st };
}

function buildClaudeContributionFromState(state, fallbackDay) {
  const daily = {};
  const models = {};
  const summary = emptyBucket();

  if (state.costState && typeof state.costState === "object") {
    const cs = state.costState;
    const dayKey = cs.dayKey || fallbackDay;
    const modelEntries = cs.modelUsage && typeof cs.modelUsage === "object" ? Object.entries(cs.modelUsage) : [];

    if (modelEntries.length > 0) {
      for (const [modelId, u] of modelEntries) {
        if (!u || typeof u !== "object" || modelId === "<synthetic>") continue;
        const inputTokens = Math.max(0, Number(u.inputTokens ?? u.input_tokens ?? 0));
        const outputTokens = Math.max(0, Number(u.outputTokens ?? u.output_tokens ?? 0));
        const thinkingTokens = Math.max(0, Number(u.thinkingTokens ?? u.thinking_tokens ?? 0));
        const cacheReadTokens = Math.max(0, Number(u.cacheReadInputTokens ?? u.cache_read_input_tokens ?? u.cacheReadTokens ?? 0));
        const cacheWriteTokens = Math.max(0, Number(u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? u.cacheWriteTokens ?? 0));
        const explicitCost = Number(u.costUSD ?? u.cost_usd ?? u.costUsd ?? NaN);
        const costUsd = Number.isFinite(explicitCost) && explicitCost >= 0
          ? explicitCost
          : estimateTokenCostUsd(modelId, { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(modelId, cacheReadTokens);
        const delta = { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens, costUsd, cacheSavingsUsd };
        addIntoBucket(summary, delta);
        addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
        addIntoBucket(ensureNestedBucket(models, modelId), delta);
      }
    }

    const totalExplicitCost = Number(cs.totalCostUSD ?? cs.costUSD ?? cs.total_cost_usd ?? NaN);
    if (Number.isFinite(totalExplicitCost) && totalExplicitCost >= 0 && (modelEntries.length === 0 || summary.costUsd === 0)) {
      const diff = Math.max(0, totalExplicitCost - summary.costUsd);
      summary.costUsd += diff;
      ensureNestedBucket(daily, dayKey).costUsd += diff;
    }
    const turns = Math.max(Number(cs.turns || 0), Number(state.fallbackTurns || 0));
    const durationMs = Math.max(0, Number(cs.totalDurationMs || state.fallbackDurationMs || 0));
    const linesAdded = Math.max(0, Number(cs.linesAdded || 0));
    const linesRemoved = Math.max(0, Number(cs.linesRemoved || 0));
    summary.turns = turns;
    summary.activeDurationMs = durationMs;
    summary.linesAdded = linesAdded;
    summary.linesRemoved = linesRemoved;
    ensureNestedBucket(daily, dayKey).turns = turns;
    ensureNestedBucket(daily, dayKey).activeDurationMs = durationMs;
    ensureNestedBucket(daily, dayKey).linesAdded = linesAdded;
    ensureNestedBucket(daily, dayKey).linesRemoved = linesRemoved;
    return { summary, daily, models };
  }

  // Fallback: deduplicated message.usage records by message.id (ignoring model === "<synthetic>")
  for (const rec of Object.values(state.messagesById || {})) {
    if (!rec || rec.model === "<synthetic>") continue;
    const delta = {
      inputTokens: rec.inputTokens,
      outputTokens: rec.outputTokens,
      thinkingTokens: rec.thinkingTokens,
      cacheReadTokens: rec.cacheReadTokens,
      cacheWriteTokens: rec.cacheWriteTokens,
      costUsd: rec.costUsd,
      cacheSavingsUsd: rec.cacheSavingsUsd,
      turns: 1,
    };
    addIntoBucket(summary, delta);
    addIntoBucket(ensureNestedBucket(daily, rec.dayKey || fallbackDay), delta);
    addIntoBucket(ensureNestedBucket(models, rec.model || "claude-sonnet-4-6"), delta);
  }
  summary.activeDurationMs = Math.max(0, Number(state.fallbackDurationMs || 0));
  if (summary.activeDurationMs > 0) {
    const firstDay = Object.keys(daily).sort().at(-1) || fallbackDay;
    ensureNestedBucket(daily, firstDay).activeDurationMs += summary.activeDurationMs;
  }
  return { summary, daily, models };
}

// Incrementally scans Claude Code JSONL files (~/.claude/projects/*/*.jsonl + subagents/*.jsonl).
function scanClaudeFiles(home, cursorFiles) {
  const projectsDir = join(home, ".claude", "projects");
  if (!existsSync(projectsDir)) return [];
  const files = walkMatchingFiles(projectsDir, {
    maxDepth: 4,
    filter: (_full, name) => name.endsWith(".jsonl"),
  });
  const activePaths = [];

  for (const f of files) {
    activePaths.push(f.path);
    const prev = cursorFiles[f.path];
    const unchanged = prev && prev.harness === "claude" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs;
    if (unchanged) continue;

    const reset = !prev || prev.harness !== "claude" || prev.ino !== f.ino || f.size < Number(prev.offset || 0);
    const state = reset
      ? {
          costState: null,
          messagesById: {},
          anonSeq: 0,
          fallbackTurns: 0,
          fallbackDurationMs: 0,
          lastTs: 0,
        }
      : {
          costState: prev.claudeState?.costState || null,
          messagesById: { ...(prev.claudeState?.messagesById || {}) },
          anonSeq: Number(prev.claudeState?.anonSeq || 0),
          fallbackTurns: Number(prev.claudeState?.fallbackTurns || 0),
          fallbackDurationMs: Number(prev.claudeState?.fallbackDurationMs || 0),
          lastTs: Number(prev.claudeState?.lastTs || 0),
        };

    const startOffset = reset ? 0 : Number(prev.offset || 0);
    const fallbackDay = toDayKey(f.mtimeMs, f.mtimeMs);

    const recordClaudeTs = (ts) => {
      if (state.lastTs > 0 && ts > state.lastTs && ts - state.lastTs <= MAX_STEP_GAP_MS) {
        state.fallbackDurationMs += ts - state.lastTs;
      }
      if (ts > state.lastTs) state.lastTs = ts;
    };

    const scan = scanJsonlIncremental(
      f.path,
      startOffset,
      (obj) => {
        const ts = parseTimestampMs(obj.timestamp || obj.created_at || obj.createdAt, f.mtimeMs);
        recordClaudeTs(ts);

        const rawType = String(obj.type || "").toLowerCase();
        if (rawType === "cost-state" || rawType === "cost_state") {
          const dayKey = toDayKey(ts, f.mtimeMs);
          const snap = obj.costState && typeof obj.costState === "object" ? obj.costState : obj;
          state.costState = {
            dayKey,
            totalCostUSD: snap.totalCostUSD ?? snap.costUSD ?? snap.total_cost_usd ?? null,
            totalDurationMs: Number(snap.totalAPIDuration ?? snap.totalDuration ?? snap.total_duration_ms ?? 0) || 0,
            linesAdded: Number(snap.totalLinesAdded ?? snap.linesAdded ?? 0) || 0,
            linesRemoved: Number(snap.totalLinesRemoved ?? snap.linesRemoved ?? 0) || 0,
            modelUsage: snap.modelUsage && typeof snap.modelUsage === "object" ? snap.modelUsage : null,
            turns: Number(snap.turns ?? 0) || 0,
          };
          return;
        }

        const msg = obj.message && typeof obj.message === "object" ? obj.message : null;
        const usage = msg?.usage && typeof msg.usage === "object" ? msg.usage : null;
        if (!usage) return;

        const model = String(msg.model || obj.model || "").trim();
        if (model === "<synthetic>") return;

        const inputTokens = Math.max(0, Number(usage.input_tokens || 0));
        const outputTokens = Math.max(0, Number(usage.output_tokens || 0));
        const thinkingTokens = Math.max(0, Number(usage.thinking_tokens || 0));
        const cacheReadTokens = Math.max(0, Number(usage.cache_read_input_tokens || 0));
        const cacheWriteTokens = Math.max(0, Number(usage.cache_creation_input_tokens || 0));
        if (inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens === 0) return;

        const msgId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : `anon_${++state.anonSeq}`;
        const prevRec = state.messagesById[msgId];
        const dayKey = prevRec?.dayKey || toDayKey(ts, f.mtimeMs);
        // Deduplicate by message.id: keep final/highest token counts if streaming emitted multiple chunks.
        const mergedInput = prevRec ? Math.max(prevRec.inputTokens, inputTokens) : inputTokens;
        const mergedOutput = prevRec ? Math.max(prevRec.outputTokens, outputTokens) : outputTokens;
        const mergedThinking = prevRec ? Math.max(prevRec.thinkingTokens, thinkingTokens) : thinkingTokens;
        const mergedCacheRead = prevRec ? Math.max(prevRec.cacheReadTokens, cacheReadTokens) : cacheReadTokens;
        const mergedCacheWrite = prevRec ? Math.max(prevRec.cacheWriteTokens, cacheWriteTokens) : cacheWriteTokens;
        const effectiveModel = model || prevRec?.model || "claude-sonnet-4-6";

        const explicitCost = Number(obj.costUSD ?? obj.cost_usd ?? NaN);
        const costUsd = Number.isFinite(explicitCost) && explicitCost >= 0
          ? Math.max(prevRec?.costUsd || 0, explicitCost)
          : estimateTokenCostUsd(effectiveModel, {
              inputTokens: mergedInput,
              outputTokens: mergedOutput,
              thinkingTokens: mergedThinking,
              cacheReadTokens: mergedCacheRead,
              cacheWriteTokens: mergedCacheWrite,
            });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(effectiveModel, mergedCacheRead);

        if (!prevRec) state.fallbackTurns += 1;
        state.messagesById[msgId] = {
          dayKey,
          model: effectiveModel,
          inputTokens: mergedInput,
          outputTokens: mergedOutput,
          thinkingTokens: mergedThinking,
          cacheReadTokens: mergedCacheRead,
          cacheWriteTokens: mergedCacheWrite,
          costUsd,
          cacheSavingsUsd,
        };
      },
      {
        fullParseNeedles: CLAUDE_FULL_PARSE_NEEDLES,
        onSkippedLine: (lineBuf) => {
          const extracted = extractTopLevelTimestampFromBuf(lineBuf, CLAUDE_TS_KEYS, f.mtimeMs);
          if (!extracted.ok) return false;
          recordClaudeTs(extracted.ts);
          return true;
        },
      },
    );

    if (!scan) continue;
    const contrib = buildClaudeContributionFromState(state, fallbackDay);
    cursorFiles[f.path] = {
      harness: "claude",
      telemetryMode: "exact",
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
      offset: scan.nextOffset,
      claudeState: state,
      summary: contrib.summary,
      daily: contrib.daily,
      models: contrib.models,
    };
  }
  return activePaths;
}

// Incrementally scans Antigravity brain transcripts (~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl).
function scanAntigravityFiles(home, cursorFiles) {
  const brainDir = join(home, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return [];
  const files = walkMatchingFiles(brainDir, {
    maxDepth: 4,
    filter: (full, name) => name === "transcript.jsonl" && full.includes(".system_generated"),
  });
  const activePaths = [];

  for (const f of files) {
    activePaths.push(f.path);
    const prev = cursorFiles[f.path];
    const unchanged = prev && prev.harness === "antigravity" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs;
    if (unchanged) continue;

    const reset = !prev || prev.harness !== "antigravity" || prev.ino !== f.ino || f.size < Number(prev.offset || 0);
    const summary = reset ? emptyBucket() : structuredClone(prev.summary || emptyBucket());
    const daily = reset ? {} : structuredClone(prev.daily || {});
    const models = reset ? {} : structuredClone(prev.models || {});
    const seenSteps = new Set(reset ? [] : Array.isArray(prev.seenSteps) ? prev.seenSteps : []);
    let lastTs = reset ? 0 : Number(prev.lastTs || 0);
    const startOffset = reset ? 0 : Number(prev.offset || 0);

    const scan = scanJsonlIncremental(
      f.path,
      startOffset,
      (obj) => {
        const ts = parseTimestampMs(obj.created_at || obj.timestamp, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;

        if (String(obj.type || "").toUpperCase() !== "PLANNER_RESPONSE") return;
        const stepKey = obj.step_index != null ? String(obj.step_index) : "";
        if (stepKey && seenSteps.has(stepKey)) return;
        if (stepKey) seenSteps.add(stepKey);

        const model = String(obj.model || obj.metadata?.model || "gemini-2.5-pro").trim();
        const inputTokens = Math.max(0, Number(obj.input_tokens || 0));
        const cacheReadTokens = Math.max(0, Number(obj.cache_read_tokens || 0));
        const outputTokens = Math.max(0, Number(obj.output_tokens || 0));
        const thinkingTokens = Math.max(0, Number(obj.thinking_tokens || 0));
        const explicitDuration = Number(obj.duration_ms ?? obj.latency_ms ?? NaN);
        const activeDurationMs = Number.isFinite(explicitDuration) && explicitDuration >= 0 ? explicitDuration : durationDelta;

        const costUsd = estimateTokenCostUsd(model, { inputTokens, outputTokens, thinkingTokens, cacheReadTokens });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(model, cacheReadTokens);
        const dayKey = toDayKey(ts, f.mtimeMs);
        const delta = {
          inputTokens,
          outputTokens,
          thinkingTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          costUsd,
          cacheSavingsUsd,
          turns: 1,
          activeDurationMs,
        };
        addIntoBucket(summary, delta);
        addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
        addIntoBucket(ensureNestedBucket(models, model), delta);
      },
      {
        fullParseNeedles: ANTIGRAVITY_FULL_PARSE_NEEDLES,
        onSkippedLine: (lineBuf) => {
          const extracted = extractTopLevelTimestampFromBuf(lineBuf, ANTIGRAVITY_TS_KEYS, f.mtimeMs);
          if (!extracted.ok) return false;
          if (extracted.ts > lastTs) lastTs = extracted.ts;
          return true;
        },
      },
    );

    if (!scan) continue;
    cursorFiles[f.path] = {
      harness: "antigravity",
      telemetryMode: "exact",
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
      offset: scan.nextOffset,
      seenSteps: [...seenSteps].slice(-5000),
      lastTs,
      summary,
      daily,
      models,
    };
  }
  return activePaths;
}

// Incrementally scans OpenAI Codex rollout logs (~/.codex/sessions/**/rollout-*.jsonl).
function scanCodexFiles(home, cursorFiles) {
  const sessionsDir = join(home, ".codex", "sessions");
  if (!existsSync(sessionsDir)) return [];
  const files = walkMatchingFiles(sessionsDir, {
    maxDepth: 5,
    filter: (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
  });
  const activePaths = [];

  for (const f of files) {
    activePaths.push(f.path);
    const prev = cursorFiles[f.path];
    const unchanged = prev && prev.harness === "codex" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs;
    if (unchanged) continue;

    const reset = !prev || prev.harness !== "codex" || prev.ino !== f.ino || f.size < Number(prev.offset || 0);
    const summary = reset ? emptyBucket() : structuredClone(prev.summary || emptyBucket());
    const daily = reset ? {} : structuredClone(prev.daily || {});
    const models = reset ? {} : structuredClone(prev.models || {});
    let currentModel = reset ? "gpt-5" : String(prev.currentModel || "gpt-5");
    let prevTotals = reset
      ? { input: 0, cached: 0, output: 0, reasoning: 0 }
      : { ...(prev.prevTotals || { input: 0, cached: 0, output: 0, reasoning: 0 }) };
    let rateLimits = reset ? null : prev.rateLimits || null;
    let lastTs = reset ? 0 : Number(prev.lastTs || 0);
    const startOffset = reset ? 0 : Number(prev.offset || 0);

    const scan = scanJsonlIncremental(
      f.path,
      startOffset,
      (obj) => {
        const ts = parseTimestampMs(obj.timestamp, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;

        if ((obj.type === "session_meta" || obj.type === "turn_context") && obj.payload?.model) {
          currentModel = String(obj.payload.model).trim();
          return;
        }
        if (obj.type !== "event_msg" || obj.payload?.type !== "token_count") return;

        if (obj.payload.rate_limits && typeof obj.payload.rate_limits === "object") {
          rateLimits = { ...obj.payload.rate_limits, updatedAt: ts };
        }

        const info = obj.payload.info;
        if (!info || typeof info !== "object") return;
        const dayKey = toDayKey(ts, f.mtimeMs);

        let rawIn = 0;
        let rawCached = 0;
        let rawOut = 0;
        let rawReasoning = 0;

        if (info.total_token_usage && typeof info.total_token_usage === "object") {
          const tot = info.total_token_usage;
          const totIn = Math.max(0, Number(tot.input_tokens || 0));
          const totCached = Math.max(0, Number(tot.cached_input_tokens || 0));
          const totOut = Math.max(0, Number(tot.output_tokens || 0));
          const totReasoning = Math.max(0, Number(tot.reasoning_output_tokens || 0));

          rawIn = Math.max(0, totIn - prevTotals.input);
          rawCached = Math.max(0, totCached - prevTotals.cached);
          rawOut = Math.max(0, totOut - prevTotals.output);
          rawReasoning = Math.max(0, totReasoning - prevTotals.reasoning);

          prevTotals = {
            input: Math.max(prevTotals.input, totIn),
            cached: Math.max(prevTotals.cached, totCached),
            output: Math.max(prevTotals.output, totOut),
            reasoning: Math.max(prevTotals.reasoning, totReasoning),
          };
        } else if (info.last_token_usage && typeof info.last_token_usage === "object") {
          const last = info.last_token_usage;
          rawIn = Math.max(0, Number(last.input_tokens || 0));
          rawCached = Math.max(0, Number(last.cached_input_tokens || 0));
          rawOut = Math.max(0, Number(last.output_tokens || 0));
          rawReasoning = Math.max(0, Number(last.reasoning_output_tokens || 0));
        } else {
          return;
        }

        if (rawIn + rawCached + rawOut + rawReasoning === 0) return;
        // OpenAI/Codex input_tokens includes cached_input_tokens: split into uncached input + cacheRead.
        const uncachedInput = Math.max(0, rawIn - rawCached);
        // reasoning_output_tokens is billed as output_tokens (usually already included in output_tokens on OpenAI).
        const billableOutput = rawOut;
        const costUsd = estimateTokenCostUsd(currentModel, {
          inputTokens: uncachedInput,
          outputTokens: billableOutput,
          cacheReadTokens: rawCached,
        });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(currentModel, rawCached);
        const delta = {
          inputTokens: uncachedInput,
          outputTokens: billableOutput,
          thinkingTokens: rawReasoning,
          cacheReadTokens: rawCached,
          cacheWriteTokens: 0,
          costUsd,
          cacheSavingsUsd,
          turns: 1,
          activeDurationMs: durationDelta,
        };
        addIntoBucket(summary, delta);
        addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
        addIntoBucket(ensureNestedBucket(models, currentModel), delta);
      },
      {
        fullParseNeedles: CODEX_FULL_PARSE_NEEDLES,
        onSkippedLine: (lineBuf) => {
          const extracted = extractTopLevelTimestampFromBuf(lineBuf, CODEX_TS_KEYS, f.mtimeMs);
          if (!extracted.ok) return false;
          if (extracted.ts > lastTs) lastTs = extracted.ts;
          return true;
        },
      },
    );

    if (!scan) continue;
    cursorFiles[f.path] = {
      harness: "codex",
      telemetryMode: "exact",
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
      offset: scan.nextOffset,
      currentModel,
      prevTotals,
      rateLimits,
      lastTs,
      summary,
      daily,
      models,
    };
  }
  return activePaths;
}

// Scans OpenCode message JSONs (~/.local/share/opencode/storage/message/*/*.json).
function scanOpenCodeFiles(home, cursorFiles) {
  const msgRoot = join(home, ".local", "share", "opencode", "storage", "message");
  if (!existsSync(msgRoot)) return [];
  const files = walkMatchingFiles(msgRoot, {
    maxDepth: 2,
    filter: (_full, name) => name.endsWith(".json"),
  });
  const activePaths = [];

  for (const f of files) {
    activePaths.push(f.path);
    const prev = cursorFiles[f.path];
    if (prev && prev.harness === "opencode" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
      continue;
    }
    const data = readJsonNoSymlink(f.path);
    if (!data || typeof data !== "object") continue;

    const tokens = data.tokens && typeof data.tokens === "object" ? data.tokens : null;
    const explicitCost = Number(data.cost ?? NaN);
    if (!tokens && !Number.isFinite(explicitCost)) continue;

    const model = String(data.modelID || data.model || "unknown").trim();
    const inputTokens = Math.max(0, Number(tokens?.input || 0));
    const outputTokens = Math.max(0, Number(tokens?.output || 0));
    const thinkingTokens = Math.max(0, Number(tokens?.reasoning || 0));
    const cacheReadTokens = Math.max(0, Number(tokens?.cache?.read || 0));
    const cacheWriteTokens = Math.max(0, Number(tokens?.cache?.write || 0));
    const costUsd =
      Number.isFinite(explicitCost) && explicitCost >= 0
        ? explicitCost
        : estimateTokenCostUsd(model, { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens });
    const cacheSavingsUsd = estimateCacheReadSavingsUsd(model, cacheReadTokens);
    const created = parseTimestampMs(data.time?.created ?? data.created_at, f.mtimeMs);
    const completed = parseTimestampMs(data.time?.completed, created);
    const activeDurationMs = completed > created && completed - created <= 600_000 ? completed - created : 0;
    const dayKey = toDayKey(created, f.mtimeMs);

    const summary = emptyBucket();
    const daily = {};
    const models = {};
    const delta = {
      inputTokens,
      outputTokens,
      thinkingTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd,
      cacheSavingsUsd,
      turns: 1,
      activeDurationMs,
    };
    addIntoBucket(summary, delta);
    addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
    addIntoBucket(ensureNestedBucket(models, model), delta);

    cursorFiles[f.path] = {
      harness: "opencode",
      telemetryMode: "exact",
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
      offset: f.size,
      summary,
      daily,
      models,
    };
  }
  return activePaths;
}

/** Scans Cline & Roo Code `ui_messages.json` (`api_req_started` entries). */
function scanClineRooFiles(home, plat, cursorFiles) {
  const roots = [
    ["cline", join(vsCodeUserDir(home, plat), "globalStorage", "saoudrizwan.claude-dev", "tasks")],
    ["roo", join(vsCodeUserDir(home, plat), "globalStorage", "rooveterinaryinc.roo-cline", "tasks")],
  ];
  const activePaths = [];

  for (const [harness, taskDir] of roots) {
    if (!existsSync(taskDir)) continue;
    const files = walkMatchingFiles(taskDir, {
      maxDepth: 2,
      filter: (_full, name) => name === "ui_messages.json",
    });

    for (const f of files) {
      activePaths.push(f.path);
      const prev = cursorFiles[f.path];
      if (prev && prev.harness === harness && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
        continue;
      }
      const list = readJsonNoSymlink(f.path);
      if (!Array.isArray(list)) continue;

      const summary = emptyBucket();
      const daily = {};
      const models = {};
      let lastTs = 0;

      for (const item of list) {
        if (!item || typeof item !== "object" || item.say !== "api_req_started") continue;
        let payload = null;
        if (typeof item.text === "string" && item.text.trim().startsWith("{")) {
          try {
            payload = JSON.parse(item.text);
          } catch {
            payload = null;
          }
        } else if (item.text && typeof item.text === "object") {
          payload = item.text;
        } else {
          payload = item;
        }
        if (!payload || typeof payload !== "object") continue;

        const inputTokens = Math.max(0, Number(payload.tokensIn ?? payload.inputTokens ?? 0));
        const outputTokens = Math.max(0, Number(payload.tokensOut ?? payload.outputTokens ?? 0));
        const cacheWriteTokens = Math.max(0, Number(payload.cacheWrites ?? payload.cacheWriteTokens ?? 0));
        const cacheReadTokens = Math.max(0, Number(payload.cacheReads ?? payload.cacheReadTokens ?? 0));
        const explicitCost = Number(payload.cost ?? NaN);
        if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens === 0 && !Number.isFinite(explicitCost)) {
          continue;
        }

        const model = String(payload.model || payload.apiModelId || "").trim() || "unknown";
        const costUsd =
          Number.isFinite(explicitCost) && explicitCost >= 0
            ? explicitCost
            : estimateTokenCostUsd(model, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(model, cacheReadTokens);
        const ts = parseTimestampMs(item.ts ?? item.timestamp, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;
        const dayKey = toDayKey(ts, f.mtimeMs);

        const delta = {
          inputTokens,
          outputTokens,
          thinkingTokens: 0,
          cacheReadTokens,
          cacheWriteTokens,
          costUsd,
          cacheSavingsUsd,
          turns: 1,
          activeDurationMs: durationDelta,
        };
        addIntoBucket(summary, delta);
        addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
        addIntoBucket(ensureNestedBucket(models, model), delta);
      }

      cursorFiles[f.path] = {
        harness,
        telemetryMode: "exact",
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtimeMs: f.mtimeMs,
        offset: f.size,
        summary,
        daily,
        models,
      };
    }
  }
  return activePaths;
}

/**
 * Scans Gemini CLI local session JSON files (`~/.gemini/tmp/<project>/chats/session-*.json`).
 * Uses exact token counts when `tokens` or `usageMetadata` are recorded; falls back to
 * `activity_only` (turns, duration, modelMix) without fabricating tokens or USD when absent.
 */
function scanGeminiCliFiles(home, cursorFiles) {
  const root = join(home, ".gemini", "tmp");
  if (!existsSync(root)) return [];
  const files = walkMatchingFiles(root, {
    maxDepth: 3,
    filter: (full, name) => basename(dirname(full)) === "chats" && name.startsWith("session-") && name.endsWith(".json"),
  });
  const activePaths = [];

  for (const f of files) {
    activePaths.push(f.path);
    const prev = cursorFiles[f.path];
    if (prev && prev.harness === "gemini" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
      continue;
    }
    const data = readJsonNoSymlink(f.path);
    const messages = Array.isArray(data?.messages) ? data.messages : [];
    if (messages.length === 0) continue;

    const summary = emptyBucket();
    const daily = {};
    const models = {};
    const modelMix = {};
    let hasExactTokens = false;
    let lastTs = 0;

    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      const role = String(msg.type || msg.role || "").toLowerCase();
      const ts = parseTimestampMs(msg.timestamp ?? msg.createdAt ?? data?.startTime, f.mtimeMs);
      let durationDelta = 0;
      if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
        durationDelta = ts - lastTs;
      }
      if (ts > lastTs) lastTs = ts;

      if (role !== "gemini" && role !== "model" && role !== "assistant") continue;
      const dayKey = toDayKey(ts, f.mtimeMs);
      const rawModel = String(msg.model || data?.model || "").trim();
      const model = rawModel || "unknown";
      if (rawModel) modelMix[rawModel] = (modelMix[rawModel] || 0) + 1;

      const tok = msg.tokens && typeof msg.tokens === "object" ? msg.tokens : null;
      const meta = msg.usageMetadata && typeof msg.usageMetadata === "object" ? msg.usageMetadata : null;
      const rawInput = Math.max(0, Number(tok?.input ?? meta?.promptTokenCount ?? 0));
      const cacheReadTokens = Math.max(0, Number(tok?.cached ?? meta?.cachedContentTokenCount ?? 0));
      const outputTokens = Math.max(0, Number(tok?.output ?? meta?.candidatesTokenCount ?? 0));
      const thinkingTokens = Math.max(0, Number(tok?.thoughts ?? meta?.thoughtsTokenCount ?? 0));
      const inputTokens = rawInput >= cacheReadTokens ? rawInput - cacheReadTokens : rawInput;

      if (inputTokens + outputTokens + cacheReadTokens + thinkingTokens > 0) {
        hasExactTokens = true;
        const costUsd = estimateTokenCostUsd(model, {
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          thinkingTokens,
        });
        const cacheSavingsUsd = estimateCacheReadSavingsUsd(model, cacheReadTokens);
        const delta = {
          inputTokens,
          outputTokens,
          thinkingTokens,
          cacheReadTokens,
          cacheWriteTokens: 0,
          costUsd,
          cacheSavingsUsd,
          turns: 1,
          activeDurationMs: durationDelta,
        };
        addIntoBucket(summary, delta);
        addIntoBucket(ensureNestedBucket(daily, dayKey), delta);
        addIntoBucket(ensureNestedBucket(models, model), delta);
      } else {
        summary.turns += 1;
        summary.activeDurationMs += durationDelta;
        ensureNestedBucket(daily, dayKey).turns += 1;
        ensureNestedBucket(daily, dayKey).activeDurationMs += durationDelta;
      }
    }

    if (summary.turns === 0 && !hasExactTokens) continue;
    cursorFiles[f.path] = {
      harness: "gemini",
      telemetryMode: hasExactTokens ? "exact" : "activity_only",
      dev: f.dev,
      ino: f.ino,
      size: f.size,
      mtimeMs: f.mtimeMs,
      offset: f.size,
      modelMix,
      summary,
      daily,
      models: hasExactTokens ? models : {},
    };
  }
  return activePaths;
}

/**
 * Scans verified local activity (turns, active duration, model mix) for harnesses that do not
 * expose exact token logs locally (Grok Build / Cursor, VS Code Copilot, Windsurf). NEVER fabricates token counts or USD.
 */
function scanActivityOnlyHarnesses(home, plat, cursorFiles) {
  const activePaths = [];

  // 1. Grok Build (Cursor) agent-transcripts (*.jsonl / *.json)
  const cursorDir = join(home, ".cursor", "projects");
  if (existsSync(cursorDir)) {
    const files = walkMatchingFiles(cursorDir, {
      maxDepth: 4,
      filter: (full, name) => full.includes("agent-transcripts") && (name.endsWith(".jsonl") || name.endsWith(".json")),
    });
    for (const f of files) {
      activePaths.push(f.path);
      const prev = cursorFiles[f.path];
      if (prev && prev.harness === "grok-build" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
        continue;
      }
      const isJsonl = f.path.endsWith(".jsonl");
      const reset =
        !isJsonl ||
        !prev ||
        prev.harness !== "grok-build" ||
        prev.ino !== f.ino ||
        f.size < Number(prev.offset || 0);
      const summary = reset ? emptyBucket() : structuredClone(prev.summary || emptyBucket());
      const daily = reset ? {} : structuredClone(prev.daily || {});
      const modelMix = reset ? {} : { ...(prev.modelMix || {}) };
      let lastTs = reset ? 0 : Number(prev.lastTs || 0);
      const startOffset = reset ? 0 : Number(prev.offset || 0);

      const recordTurn = (obj) => {
        if (!obj || typeof obj !== "object") return;
        const role = String(obj.role || "").toLowerCase();
        if (role !== "user" && role !== "assistant") return;
        const ts = parseTimestampMs(obj.timestamp || obj.created_at, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;
        const model = String(obj.model || obj.message?.model || "").trim();
        if (model) modelMix[model] = (modelMix[model] || 0) + 1;
        if (role === "assistant") {
          const dayKey = toDayKey(ts, f.mtimeMs);
          summary.turns += 1;
          summary.activeDurationMs += durationDelta;
          ensureNestedBucket(daily, dayKey).turns += 1;
          ensureNestedBucket(daily, dayKey).activeDurationMs += durationDelta;
        }
      };

      let nextOffset = f.size;
      if (isJsonl) {
        const scan = scanJsonlIncremental(f.path, startOffset, recordTurn);
        if (!scan) continue;
        nextOffset = scan.nextOffset;
      } else {
        const data = readJsonNoSymlink(f.path);
        const arr = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.turns) ? data.turns : [];
        for (const m of arr) recordTurn(m);
      }

      cursorFiles[f.path] = {
        harness: "grok-build",
        telemetryMode: "activity_only",
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtimeMs: f.mtimeMs,
        offset: nextOffset,
        lastTs,
        modelMix,
        summary,
        daily,
        models: {},
      };
    }
  }

  // 2. VS Code chatSessions (`workspaceStorage/*/chatSessions/*.json`)
  const vscodeStorage = join(vsCodeUserDir(home, plat), "workspaceStorage");
  if (existsSync(vscodeStorage)) {
    const files = walkMatchingFiles(vscodeStorage, {
      maxDepth: 3,
      filter: (full, name) => basename(dirname(full)) === "chatSessions" && name.endsWith(".json"),
    });
    for (const f of files) {
      activePaths.push(f.path);
      const prev = cursorFiles[f.path];
      if (prev && prev.harness === "vscode" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
        continue;
      }
      const data = readJsonNoSymlink(f.path);
      const reqs = Array.isArray(data?.requests) ? data.requests : [];
      if (reqs.length === 0) continue;
      const summary = emptyBucket();
      const daily = {};
      const modelMix = {};
      let lastTs = 0;

      for (const req of reqs) {
        const ts = parseTimestampMs(req?.timestamp ?? data?.creationDate, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;
        const dayKey = toDayKey(ts, f.mtimeMs);
        const model = String(req?.modelId || req?.model || "").trim();
        if (model) modelMix[model] = (modelMix[model] || 0) + 1;
        summary.turns += 1;
        summary.activeDurationMs += durationDelta;
        ensureNestedBucket(daily, dayKey).turns += 1;
        ensureNestedBucket(daily, dayKey).activeDurationMs += durationDelta;
      }

      cursorFiles[f.path] = {
        harness: "vscode",
        telemetryMode: "activity_only",
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtimeMs: f.mtimeMs,
        offset: f.size,
        modelMix,
        summary,
        daily,
        models: {},
      };
    }
  }

  // 3. Windsurf local session transcripts or Jynx registry entries
  const windsurfDir = join(home, ".codeium", "windsurf");
  if (existsSync(windsurfDir)) {
    const files = walkMatchingFiles(windsurfDir, {
      maxDepth: 4,
      filter: (_full, name) => name.endsWith(".jsonl") && /cascade|chat|session/i.test(name),
    });
    for (const f of files) {
      activePaths.push(f.path);
      const prev = cursorFiles[f.path];
      if (prev && prev.harness === "windsurf" && prev.ino === f.ino && prev.size === f.size && prev.mtimeMs === f.mtimeMs) {
        continue;
      }
      const reset = !prev || prev.harness !== "windsurf" || prev.ino !== f.ino || f.size < Number(prev.offset || 0);
      const summary = reset ? emptyBucket() : structuredClone(prev.summary || emptyBucket());
      const daily = reset ? {} : structuredClone(prev.daily || {});
      const modelMix = reset ? {} : { ...(prev.modelMix || {}) };
      let lastTs = reset ? 0 : Number(prev.lastTs || 0);
      const startOffset = reset ? 0 : Number(prev.offset || 0);
      const scan = scanJsonlIncremental(f.path, startOffset, (obj) => {
        const ts = parseTimestampMs(obj.timestamp || obj.created_at, f.mtimeMs);
        let durationDelta = 0;
        if (lastTs > 0 && ts > lastTs && ts - lastTs <= MAX_STEP_GAP_MS) {
          durationDelta = ts - lastTs;
        }
        if (ts > lastTs) lastTs = ts;
        const dayKey = toDayKey(ts, f.mtimeMs);
        const model = String(obj.model || "").trim();
        if (model) modelMix[model] = (modelMix[model] || 0) + 1;
        summary.turns += 1;
        summary.activeDurationMs += durationDelta;
        ensureNestedBucket(daily, dayKey).turns += 1;
        ensureNestedBucket(daily, dayKey).activeDurationMs += durationDelta;
      });
      if (!scan) continue;

      cursorFiles[f.path] = {
        harness: "windsurf",
        telemetryMode: "activity_only",
        dev: f.dev,
        ino: f.ino,
        size: f.size,
        mtimeMs: f.mtimeMs,
        offset: scan.nextOffset,
        lastTs,
        modelMix,
        summary,
        daily,
        models: {},
      };
    }
  }

  return activePaths;
}

/**
 * Runs a 100% local incremental scan across all installed coding harnesses,
 * persists byte-offset cursors + aggregated 365-day metrics to `~/.jynx/usage-analytics.json` (0o600),
 * and returns the complete ROI & usage analytics summary.
 */
export function collectUsageAnalytics({
  home = homedir(),
  plat = platform(),
  now = Date.now(),
  days = 30,
  refresh = false,
  persist = true,
  subscriptions = null,
} = {}) {
  const storePath = usageAnalyticsPath(home);
  const existing = !refresh ? readJsonNoSymlink(storePath) : null;
  let harnessNormalized = false;
  const cursorFiles =
    existing && existing.version === ANALYTICS_SCHEMA_VERSION && existing.files && typeof existing.files === "object"
      ? Object.fromEntries(
          Object.entries(existing.files).map(([filePath, rec]) => {
            if (rec && typeof rec === "object" && rec.harness) {
              const norm = normalizeHarnessId(rec.harness);
              if (norm !== rec.harness) {
                harnessNormalized = true;
                return [filePath, { ...rec, harness: norm }];
              }
            }
            return [filePath, rec];
          }),
        )
      : {};
  const prevFileRefs = new Map(Object.entries(cursorFiles));

  const seenPaths = new Set([
    ...scanClaudeFiles(home, cursorFiles),
    ...scanAntigravityFiles(home, cursorFiles),
    ...scanCodexFiles(home, cursorFiles),
    ...scanOpenCodeFiles(home, cursorFiles),
    ...scanClineRooFiles(home, plat, cursorFiles),
    ...scanGeminiCliFiles(home, cursorFiles),
    ...scanActivityOnlyHarnesses(home, plat, cursorFiles),
  ]);

  // Remove entries for files deleted from disk so totals stay exact.
  for (const existingPath of Object.keys(cursorFiles)) {
    if (!seenPaths.has(existingPath) && !existsSync(existingPath)) {
      delete cursorFiles[existingPath];
    }
  }

  let filesDirty =
    refresh ||
    !existing ||
    existing.version !== ANALYTICS_SCHEMA_VERSION ||
    harnessNormalized ||
    Object.keys(cursorFiles).length !== prevFileRefs.size;
  if (!filesDirty) {
    for (const [filePath, rec] of Object.entries(cursorFiles)) {
      if (prevFileRefs.get(filePath) !== rec) {
        filesDirty = true;
        break;
      }
    }
  }

  const subs = loadSubscriptions(home, subscriptions);
  const cutoff365Ms = now - DAYS_WINDOW * 24 * 60 * 60 * 1000;
  const cutoff365Day = toDayKey(cutoff365Ms, cutoff365Ms);
  const windowDays = Math.max(1, Math.min(DAYS_WINDOW, Math.floor(Number(days) || 30)));
  const windowCutoffMs = now - (windowDays - 1) * 24 * 60 * 60 * 1000;
  const windowCutoffDay = toDayKey(windowCutoffMs, windowCutoffMs);

  const days365 = {};
  const byHarnessAll = {};
  const byModelAll = {};
  const byHarnessWindow = {};
  const totalsAll = emptyBucket();
  const totalsWindow = emptyBucket();
  const latestRateLimits = {};

  const ensureHarnessObj = (map, harness, telemetryMode) => {
    if (!map[harness]) {
      map[harness] = {
        harness,
        displayName: getHarnessDisplayName(harness),
        telemetryMode,
        exactTokens: telemetryMode === "exact",
        sessions: 0,
        ...emptyBucket(),
        modelMix: {},
      };
    } else if (telemetryMode === "exact" && map[harness].telemetryMode !== "exact") {
      map[harness].telemetryMode = "exact";
      map[harness].exactTokens = true;
    }
    return map[harness];
  };

  for (const rec of Object.values(cursorFiles)) {
    if (!rec || typeof rec !== "object") continue;
    const h = normalizeHarnessId(rec.harness);
    if (!h) continue;
    const mode = rec.telemetryMode === "activity_only" ? "activity_only" : "exact";
    const hAll = ensureHarnessObj(byHarnessAll, h, mode);
    hAll.sessions += 1;

    if (rec.rateLimits && typeof rec.rateLimits === "object") {
      const prevRl = latestRateLimits[h];
      if (!prevRl || Number(rec.rateLimits.updatedAt || 0) >= Number(prevRl.updatedAt || 0)) {
        latestRateLimits[h] = rec.rateLimits;
      }
    }

    if (mode === "activity_only") {
      hAll.turns += Number(rec.summary?.turns || 0);
      hAll.activeDurationMs += Number(rec.summary?.activeDurationMs || 0);
      if (rec.modelMix && typeof rec.modelMix === "object") {
        for (const [m, count] of Object.entries(rec.modelMix)) {
          hAll.modelMix[m] = (hAll.modelMix[m] || 0) + Number(count || 0);
        }
      }
    } else {
      addIntoBucket(hAll, rec.summary || {});
      addIntoBucket(totalsAll, rec.summary || {});
      for (const [modelId, mBucket] of Object.entries(rec.models || {})) {
        if (!byModelAll[modelId]) {
          byModelAll[modelId] = { model: modelId, harness: h, ...emptyBucket() };
        }
        addIntoBucket(byModelAll[modelId], mBucket);
      }
    }

    let touchedWindow = false;
    for (const [dayKey, dBucket] of Object.entries(rec.daily || {})) {
      if (dayKey < cutoff365Day) continue;
      if (!days365[dayKey]) {
        days365[dayKey] = {
          date: dayKey,
          ...emptyBucket(),
          byHarness: {},
        };
      }
      if (mode === "exact") {
        addIntoBucket(days365[dayKey], dBucket);
      } else {
        days365[dayKey].turns += Number(dBucket.turns || 0);
        days365[dayKey].activeDurationMs += Number(dBucket.activeDurationMs || 0);
      }
      const dh = ensureNestedBucket(days365[dayKey].byHarness, h);
      if (mode === "exact") {
        addIntoBucket(dh, dBucket);
      } else {
        dh.turns += Number(dBucket.turns || 0);
        dh.activeDurationMs += Number(dBucket.activeDurationMs || 0);
      }

      if (dayKey >= windowCutoffDay) {
        touchedWindow = true;
        const hWin = ensureHarnessObj(byHarnessWindow, h, mode);
        if (mode === "exact") {
          addIntoBucket(hWin, dBucket);
          addIntoBucket(totalsWindow, dBucket);
        } else {
          hWin.turns += Number(dBucket.turns || 0);
          hWin.activeDurationMs += Number(dBucket.activeDurationMs || 0);
        }
      }
    }
    if (touchedWindow) {
      const hWin = ensureHarnessObj(byHarnessWindow, h, mode);
      hWin.sessions += 1;
      if (mode === "activity_only" && rec.modelMix) {
        for (const [m, count] of Object.entries(rec.modelMix)) {
          hWin.modelMix[m] = (hWin.modelMix[m] || 0) + Number(count || 0);
        }
      }
    }
  }

  // Round USD values cleanly
  const finalizeBucket = (b) => {
    b.costUsd = roundUsd(b.costUsd);
    b.cacheSavingsUsd = roundUsd(b.cacheSavingsUsd);
    return b;
  };
  finalizeBucket(totalsAll);
  finalizeBucket(totalsWindow);
  for (const h of Object.values(byHarnessAll)) finalizeBucket(h);
  for (const h of Object.values(byHarnessWindow)) finalizeBucket(h);
  for (const m of Object.values(byModelAll)) finalizeBucket(m);
  for (const d of Object.values(days365)) {
    finalizeBucket(d);
    for (const dh of Object.values(d.byHarness)) finalizeBucket(dh);
  }

  // Subscription ROI multiplier (for trailing 30-day window or prorated window)
  const monthScale = windowDays / 30;
  const proratedPlanUsd = subs.configured ? roundUsd(subs.totalMonthlyUsd * monthScale) : 0;
  const roiMultiplier =
    subs.configured && proratedPlanUsd > 0 ? Math.round((totalsWindow.costUsd / proratedPlanUsd) * 100) / 100 : null;
  const netSavingsUsd = subs.configured ? roundUsd(totalsWindow.costUsd - proratedPlanUsd) : null;

  const perHarnessRoi = {};
  for (const [h, monthlyUsd] of Object.entries(subs.byHarness)) {
    const winCost = Number(byHarnessWindow[h]?.costUsd || 0);
    const prorated = monthlyUsd * monthScale;
    perHarnessRoi[h] = {
      harness: h,
      displayName: getHarnessDisplayName(h),
      monthlyPlanUsd: roundUsd(monthlyUsd),
      windowPlanUsd: roundUsd(prorated),
      apiEquivalentUsd: roundUsd(winCost),
      roiMultiplier: prorated > 0 ? Math.round((winCost / prorated) * 100) / 100 : null,
    };
  }

  const roi = {
    windowDays,
    configured: subs.configured,
    monthlyPlanUsd: subs.totalMonthlyUsd,
    windowPlanUsd: proratedPlanUsd,
    apiEquivalentUsd: totalsWindow.costUsd,
    cacheReadSavingsUsd: totalsWindow.cacheSavingsUsd,
    multiplier: roiMultiplier,
    netSavingsUsd,
    byHarness: perHarnessRoi,
  };

  const report = {
    version: ANALYTICS_SCHEMA_VERSION,
    localOnly: true,
    updatedAt: now,
    updatedAtIso: new Date(now).toISOString(),
    windowDays,
    totals: totalsAll,
    windowTotals: totalsWindow,
    roi,
    subscriptions: subs,
    byHarness: byHarnessAll,
    windowByHarness: byHarnessWindow,
    byModel: byModelAll,
    days: days365,
    rateLimits: latestRateLimits,
  };

  const shouldPersist =
    persist &&
    (filesDirty ||
      Number(existing?.windowDays || 0) !== windowDays ||
      toDayKey(existing?.updatedAt, 0) !== toDayKey(now, 0) ||
      JSON.stringify(existing?.subscriptions || null) !== JSON.stringify(subs));

  if (shouldPersist) {
    atomicWriteJsonSync(storePath, {
      ...report,
      files: cursorFiles,
    }, 0o600);
  }

  return report;
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(Math.round(num));
}

function formatMoney(n) {
  return `$${Number(n || 0).toFixed(2)}`;
}

function formatDurationShort(ms) {
  const totalSec = Math.round(Math.max(0, Number(ms || 0)) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/** Formats a clean, zero-em-dash terminal summary for `npx getjynx stats`. */
export function formatUsageStatsReport(report) {
  const lines = [];
  const win = report.windowTotals || report.totals || emptyBucket();
  const roi = report.roi || {};
  const winDays = report.windowDays || 30;

  lines.push(`Jynx Local Usage & Subscription ROI (last ${winDays} days, 100% local)`);
  lines.push("");

  const totalTokens = win.inputTokens + win.outputTokens + win.cacheReadTokens + win.cacheWriteTokens + win.thinkingTokens;
  lines.push(`  API-Equivalent Value:  ${formatMoney(win.costUsd)}`);
  lines.push(`  Cache-Read Savings:    ${formatMoney(win.cacheSavingsUsd)} (${formatCompactTokens(win.cacheReadTokens)} cached tokens)`);
  lines.push(
    `  Tokens Tracked:        ${formatCompactTokens(totalTokens)} (in ${formatCompactTokens(win.inputTokens)}, out ${formatCompactTokens(win.outputTokens)}, cache read ${formatCompactTokens(win.cacheReadTokens)})`,
  );
  if (roi.configured && roi.multiplier !== null) {
    lines.push(
      `  Subscription ROI:      ${roi.multiplier.toFixed(2)}x value vs. ${formatMoney(roi.windowPlanUsd)} plan spend (${formatMoney(roi.monthlyPlanUsd)}/mo)`,
    );
  } else {
    lines.push(`  Subscription ROI:      Set plan prices in ~/.jynx/subscriptions.json (e.g. {"claude": 200, "codex": 20})`);
  }

  const harnesses = Object.values(report.byHarness || {}).sort((a, b) => {
    if (a.exactTokens !== b.exactTokens) return a.exactTokens ? -1 : 1;
    return b.costUsd - a.costUsd || b.turns - a.turns;
  });

  if (harnesses.length > 0) {
    lines.push("");
    lines.push("By Harness (all scanned local logs):");
    for (const h of harnesses) {
      const label = h.displayName.padEnd(20);
      if (h.exactTokens) {
        const tok = formatCompactTokens(h.inputTokens + h.outputTokens + h.cacheReadTokens + h.cacheWriteTokens);
        const roiInfo = roi.byHarness?.[h.harness]?.roiMultiplier != null ? `, ${roi.byHarness[h.harness].roiMultiplier.toFixed(2)}x ROI` : "";
        lines.push(
          `  ${label} ${formatMoney(h.costUsd).padStart(9)}  (${tok} tokens, ${formatMoney(h.cacheSavingsUsd)} cache saved, ${h.turns} turns${roiInfo})`,
        );
      } else {
        const models = Object.entries(h.modelMix || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([m]) => m)
          .join(", ");
        const modelSuffix = models ? `, models: ${models}` : "";
        lines.push(
          `  ${label} [activity only]  ${h.turns} turns, ${formatDurationShort(h.activeDurationMs)} active${modelSuffix}`,
        );
      }
    }
  } else {
    lines.push("");
    lines.push("  No local harness telemetry logs detected yet.");
  }

  const topModels = Object.values(report.byModel || {})
    .sort((a, b) => b.costUsd - a.costUsd)
    .slice(0, 6);
  if (topModels.length > 0) {
    lines.push("");
    lines.push("Top Models (API-equivalent):");
    for (const m of topModels) {
      const tok = formatCompactTokens(m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheWriteTokens);
      lines.push(`  ${m.model.padEnd(28)} ${formatMoney(m.costUsd).padStart(9)}  (${tok} tokens, ${formatMoney(m.cacheSavingsUsd)} cache saved)`);
    }
  }

  const activeDays = Object.keys(report.days || {}).length;
  lines.push("");
  lines.push(`  365-Day Ledger:        ${activeDays} active day(s) stored locally at ~/.jynx/usage-analytics.json`);
  return lines.join("\n");
}
