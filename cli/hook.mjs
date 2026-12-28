#!/usr/bin/env node
// Jynx for Claude Code: while you are live, Claude Code's "allow this?"
// prompts are asked in your AirPods and your spoken yes or no goes back, and
// you hear when it has finished. When you are not live it does nothing, and
// Claude Code asks on screen as usual.
//
// Each Claude Code window is its own session, named after its project, so you
// hear which one is speaking. After it finishes it keeps listening for ten
// minutes: "Jynx, tell <project> to also fix the tests" becomes its next
// instruction.
//
// Run by Claude Code as: node hook.mjs <event>, with the event's JSON on stdin.
// It never approves by itself: no answer, an error or a timeout all end
// with no output, which leaves the decision to the usual dialog.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Semantic version of the Jynx hook script, read by local capability reporters. */
export const HOOK_VERSION = "0.8.1";

/** How long a permission question waits for a spoken answer. */
const ANSWER_SECONDS = 90;

/** How long a finished session keeps listening for something said to it. */
const LISTEN_SECONDS = 560;

/** Max age for a local WebSocket-backed presence cache (~/.jynx/presence-cache.json). */
const PRESENCE_CACHE_TTL_MS = 75_000;

/** Cache TTL for PreToolUse stop/presence checks when Live (or stopped) vs offline. */
const GUARD_ONLINE_TTL_MS = 15_000;
const GUARD_OFFLINE_TTL_MS = 60_000;

/** Paths that should never be silently auto-approved or have diffs sent to the cloud. */
const SENSITIVE_PATH =
  /(^|[\\/])(\.ssh|\.claude|\.jynx|\.aws|\.gnupg|\.git[\\/]hooks|\.npmrc|\.pypirc|\.netrc)([\\/]|$)|(^|[\\/])\.env(\.|$)|(^|[\\/])(id_rsa|id_ed25519|authorized_keys|credentials|secrets?\.(json|ya?ml|toml))$/i;

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, "[REDACTED:PRIVATE_KEY]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,4096}/g, "[REDACTED:PRIVATE_KEY]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, "[REDACTED:GITHUB_TOKEN]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:GITLAB_TOKEN]"],
  [/\bdop_v1_[0-9a-fA-F]{32,}\b/g, "[REDACTED:DO_TOKEN]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:SLACK_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:GOOGLE_KEY]"],
  [/\bya29\.[0-9A-Za-z_-]{20,}\b/g, "[REDACTED:GOOGLE_TOKEN]"],
  [/\bwhsec_[A-Za-z0-9]{16,}\b/g, "[REDACTED:WEBHOOK_SECRET]"],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED:HF_TOKEN]"],
  [/\bnpm_[A-Za-z0-9]{16,}\b/g, "[REDACTED:NPM_TOKEN]"],
  [/\bpypi-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:PYPI_TOKEN]"],
  [/\bsbp_[0-9a-fA-F]{20,}\b/g, "[REDACTED:SUPABASE_TOKEN]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:SENDGRID_KEY]"],
  [/\b(?:ac_(?:agent|phone)|agt|wh)_[0-9a-f]{16}_[0-9a-f]{32,}\b|\bjynx_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:JYNX_TOKEN]"],
  [/\b(?:sk-proj-|sk-ant-|sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9_-]{24,}\b/g, "[REDACTED:API_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:JWT]"],
  [/(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^:\s/@]+):(?!\[REDACTED:)([^@\s/]+)@/gi, "$1:[REDACTED:PASSWORD]@"],
  [/([?&](?:access_token|api_key|apikey|auth|client_secret|key|password|secret|sig|signature|token)=)(?!\[REDACTED:)([^&\s"']+)/gi, "$1[REDACTED:QUERY_SECRET]"],
  [/(\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)(?!\[REDACTED:)([^\s"',;]+)/gi, "$1[REDACTED:BEARER_TOKEN]"],
  [/(\bBearer\s+)(?!\[REDACTED:)([A-Za-z0-9._~+/=-]{16,})/g, "$1[REDACTED:BEARER_TOKEN]"],
  [/(\bAccountKey\s*=\s*)(?!\[REDACTED:)([^\s;"']{16,})/gi, "$1[REDACTED:AZURE_KEY]"],
  [/(\b(?:Cookie|Set-Cookie|x-api-key|x-antigravity-csrf-token|x-auth-token)\s*:\s*["'])(?!\[REDACTED:)([^"'\r\n]{4,})(["'])/gi, "$1[REDACTED:HEADER_SECRET]$3"],
  [/(\b(?:Cookie|Set-Cookie|x-api-key|x-antigravity-csrf-token|x-auth-token)\s*:\s*)(?!\[REDACTED:|["'\s])([^\r\n]{4,})/gi, "$1[REDACTED:HEADER_SECRET]"],
  [
    /((?:["']?[a-z0-9_.-]*(?:secret|token|password|passwd|pwd|api_key|apikey|private_key|privatekey|client_secret|auth_key|admin_key|webhook_secret|signing_key|account_key|database_url|cookie|csrf)[a-z0-9_.-]*["']?)\s*[:=]\s*["'])(?!\[REDACTED:)([^"'\r\n]{4,})(["'])/gi,
    "$1[REDACTED:ENV_SECRET]$3",
  ],
  [
    /(\b[a-z0-9_.-]*(?:secret|token|password|passwd|pwd|api_key|apikey|private_key|privatekey|client_secret|auth_key|admin_key|webhook_secret|signing_key|account_key|database_url|cookie|csrf)[a-z0-9_.-]*\s*[=:]\s*)(?!\[REDACTED:|["'])([^\s"'`]{6,})/gi,
    "$1[REDACTED:ENV_SECRET]",
  ],
  [
    /(\b[A-Z0-9_]+_KEY\s*[=:]\s*["']?)(?!\[REDACTED:)([^\s"'`]{6,})/g,
    "$1[REDACTED:ENV_SECRET]",
  ],
];

/** Scrubs API keys, tokens, private keys, and credentials before anything leaves the machine. */
export function redactSecrets(value) {
  let out = String(value ?? "");
  if (!out) return out;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Shell chaining, redirection, subshells, newlines, or inline-code execution that should not be auto-allowed by prefix. */
const COMPLEX_SHELL = /[\r\n&|;`<>()]|\$\(|\b(?:(?:ba|z)?sh|node|python3?|ruby|perl|osascript)\s+-[ce]\b/i;

/** Only benign formatting/locale/CI env prefixes may be stripped when deriving a Bash auto-allow rule. */
const SAFE_ENV_PREFIX = new Set(["CI", "NO_COLOR", "FORCE_COLOR", "TERM", "TZ", "LANG", "LC_ALL", "NODE_ENV"]);

export function projectName(cwd) {
  return cwd ? basename(cwd).replace(/[-_]+/g, " ") : "your project";
}

/** Warm heads-up when Claude Code compacts context so the wearer knows why memory reset. */
export function compactionNotice(project, trigger) {
  const mode = String(trigger || "").toLowerCase() === "auto" ? "auto-compacting" : "compacting";
  return `Heads up, Claude Code is ${mode} context on ${project}.`;
}

const RATE_LIMIT_PATTERN =
  /\b(usage limit|usage_limit_reached|5[- ]hour (?:limit|cap)|weekly (?:limit|cap)|rate limit(?:ed)?|rate_limit_error|too many requests|http\s*429|status\s*429|error\s*429|quota exceeded|resource_exhausted|credit balance|spending limit|monthly limit|budget exceeded|hit your limit|limit reached|insufficient_quota)\b/i;

const OVERLOADED_PATTERN =
  /\b(overloaded_error|temporarily overloaded|provider is overloaded|http\s*529|status\s*529|error\s*529|http\s*503|status\s*503|service unavailable)\b/i;

const AUTH_ERROR_PATTERN =
  /\b(http\s*401|status\s*401|error\s*401|authentication_error|invalid_api_key|invalid api key|expired api key|oauth token expired|api key (?:is )?(?:invalid|revoked|expired))\b/i;

const USAGE_LIMIT_PATTERN = new RegExp(
  `${RATE_LIMIT_PATTERN.source}|${OVERLOADED_PATTERN.source}|${AUTH_ERROR_PATTERN.source}`,
  "i",
);

/**
 * Classifies a tool or API failure message into structured failover categories:
 * `rate_limit` (429 / 5-hour or weekly cap / RESOURCE_EXHAUSTED / usage_limit_reached),
 * `overloaded` (529 / 503), `auth_error` (401), or `other`.
 */
export function classifyFailure(message) {
  const raw = String(message ?? "").trim();
  if (!raw) return { category: "other", retryable: false, matched: false };
  if (OVERLOADED_PATTERN.test(raw)) {
    return { category: "overloaded", retryable: true, matched: true };
  }
  if (RATE_LIMIT_PATTERN.test(raw)) {
    return { category: "rate_limit", retryable: true, matched: true };
  }
  if (AUTH_ERROR_PATTERN.test(raw)) {
    return { category: "auth_error", retryable: false, matched: true };
  }
  return { category: "other", retryable: false, matched: false };
}

/**
 * Detects API rate limits, 5-hour usage caps, quota exhaustion, provider overload,
 * or authentication errors so Jynx alerts the user urgently in AirPods.
 */
export function detectUsageAlert(message, project = "your project") {
  const raw = String(message ?? "").trim();
  if (!raw || !USAGE_LIMIT_PATTERN.test(raw)) return null;
  const { category } = classifyFailure(raw);
  if (category === "other") return null;
  let spoken;
  if (category === "overloaded") {
    spoken = `Heads up, the AI provider is overloaded on ${project}. You may want to retry or switch models.`;
  } else if (category === "auth_error") {
    spoken = `Heads up, your coding agent hit an authentication error on ${project}. Check your API key or login.`;
  } else {
    spoken = `Heads up, Claude Code hit a usage or rate limit on ${project}. Check your plan or switch models.`;
  }
  return {
    kind: "usage_limit",
    category,
    level: "urgent",
    spoken: spoken.slice(0, 600),
    text: raw.slice(0, 3900),
  };
}

/** Normalized signature for a tool call so repeated stuck retries can be detected cleanly. */
export function toolSignature(toolName, input = {}) {
  const name = String(toolName || "unknown").trim();
  if (name === "Bash") {
    const cmd = String(input.command ?? "").trim().replace(/\s+/g, " ");
    const words = cmd.split(" ").filter((w) => !/^[A-Z_]+=/.test(w));
    const head = words.slice(0, 3).join(" ").slice(0, 60);
    return head ? `Bash:${head}` : "Bash";
  }
  if (name === "Edit" || name === "Write" || name === "NotebookEdit") {
    const file = typeof input.file_path === "string" && input.file_path.trim() ? basename(input.file_path.trim()) : "file";
    return `${name}:${file}`;
  }
  return name;
}

function friendlyActionLabel(toolName, input = {}) {
  if (toolName === "Bash") {
    const desc = typeof input.description === "string" ? input.description.trim() : "";
    if (desc) return desc.replace(/\.$/, "").slice(0, 50);
    const cmd = String(input.command ?? "").trim().replace(/\s+/g, " ");
    const words = cmd.split(" ").filter((w) => !/^[A-Z_]+=/.test(w)).slice(0, 2).join(" ");
    return words ? `running ${words}` : "running a command";
  }
  if (toolName === "Edit" || toolName === "Write" || toolName === "NotebookEdit") {
    const file = typeof input.file_path === "string" && input.file_path.trim() ? basename(input.file_path.trim()) : "a file";
    return `editing ${file}`;
  }
  return `using ${toolName || "a tool"}`;
}

/**
 * Evaluates rolling per-turn tool calls for stuck retry loops or high-burn turns.
 * Pure function so it is deterministic and unit-testable.
 */
export function evaluateWatchdog(
  prevState,
  {
    toolName,
    input = {},
    session = "your agent",
    now = Date.now(),
    loopThreshold = 5,
    loopWindowMs = 300_000,
    turnCallThreshold = 35,
    loopCooldownMs = 180_000,
    burnCooldownMs = 300_000,
  } = {},
) {
  const state = prevState && typeof prevState === "object" ? prevState : {};
  const sig = toolSignature(toolName, input);
  const cutoff = now - loopWindowMs;
  const recent = (Array.isArray(state.recent) ? state.recent : [])
    .filter((entry) => entry && typeof entry.sig === "string" && Number(entry.at) >= cutoff)
    .slice(-11);
  recent.push({ sig, at: now });

  const turnCalls = Number(state.turnCalls || 0) + 1;
  let lastLoopAlertAt = Number(state.lastLoopAlertAt || 0);
  let lastBurnAlertAt = Number(state.lastBurnAlertAt || 0);
  let alert = null;

  const sameCount = recent.filter((entry) => entry.sig === sig).length;
  const resolveSessionLabel = () => (typeof session === "function" ? session() : session);
  if (sameCount >= loopThreshold && now - lastLoopAlertAt >= loopCooldownMs) {
    lastLoopAlertAt = now;
    const sessionLabel = resolveSessionLabel();
    const action = friendlyActionLabel(toolName, input);
    alert = {
      kind: "retry_loop",
      level: "urgent",
      count: sameCount,
      signature: sig,
      spoken: `Heads up, ${sessionLabel} repeated ${action} ${sameCount} times in a row. Say Jynx stop ${sessionLabel} if it looks stuck.`.slice(0, 600),
      text: `Watchdog: ${sessionLabel} repeated "${sig}" ${sameCount} times in the last ${Math.round(loopWindowMs / 60_000)} minutes.`,
    };
  } else if (turnCalls >= turnCallThreshold && now - lastBurnAlertAt >= burnCooldownMs) {
    lastBurnAlertAt = now;
    const sessionLabel = resolveSessionLabel();
    alert = {
      kind: "high_burn",
      level: "tell",
      count: turnCalls,
      signature: sig,
      spoken: `Quick budget check: ${sessionLabel} has made ${turnCalls} tool calls this turn. Say Jynx stop ${sessionLabel} if you want to pause it.`.slice(0, 600),
      text: `Watchdog: ${sessionLabel} has executed ${turnCalls} tool calls in the current turn without a check-in.`,
    };
  }

  return {
    nextState: { recent, turnCalls, lastLoopAlertAt, lastBurnAlertAt },
    alert,
  };
}

const HOOK_PLACEHOLDER_SESSIONS = new Set([
  "",
  "voice",
  "voice chat",
  "antigravity",
  "antigravity chat",
  "session",
  "scratch",
  "your project",
]);

function isPlaceholderSessionLabel(name) {
  return HOOK_PLACEHOLDER_SESSIONS.has(String(name || "").trim().toLowerCase());
}

function isBrainScratchCwd(cwd) {
  const normalized = String(cwd || "").replace(/\\/g, "/").toLowerCase();
  return normalized.includes("/.gemini/antigravity/brain/") || normalized.endsWith("/scratch");
}

/** Extracts an explicit Jynx session directive from an agent prompt (`Pass \`session: "Title"\``). */
export function extractDirectiveSessionName(prompt) {
  const text = String(prompt ?? "");
  if (!text) return "";
  const match =
    /pass\s+`?session\s*[:=]\s*["']([^"'\n]{2,40})["']`?/i.exec(text) ||
    /`session\s*:\s*["']([^"'\n]{2,40})["']`/i.exec(text);
  if (!match) return "";
  const clean = match[1].trim().slice(0, 40);
  return isPlaceholderSessionLabel(clean) ? "" : clean;
}

function readRegisteredSessionEntry(sessionId, harness = "") {
  const id = String(sessionId || "").trim();
  if (!id) return null;
  try {
    const regPath = join(stateDir(), "sessions.json");
    if (!existsSync(regPath) || lstatSync(regPath).isSymbolicLink()) return null;
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    const sessions = doc?.sessions;
    if (!sessions || typeof sessions !== "object") return null;
    const safeTool = String(harness || "").trim();
    const candidates = [
      ...(safeTool ? [`${safeTool}:${id}`] : []),
      `antigravity:${id}`,
      `claude:${id}`,
      `codex:${id}`,
      `gemini:${id}`,
      `opencode:${id}`,
      `grok-build:${id}`,
    ];
    for (const key of candidates) {
      const entry = sessions[key];
      if (entry && typeof entry === "object" && entry.name) return entry;
    }
    return Object.values(sessions).find((entry) => entry && String(entry.id || "") === id && entry.name) || null;
  } catch {
    return null;
  }
}

/** The session's name as you hear it: the title you gave it, registered canonical name, or its project's folder. */
export function sessionName(event) {
  const explicitTitle = String(event?.session_title || "").trim().slice(0, 40);
  if (explicitTitle) {
    return explicitTitle.charAt(0).toUpperCase() + explicitTitle.slice(1);
  }
  const sessionId = String(event?.session_id || "").trim();
  const reg = sessionId ? readRegisteredSessionEntry(sessionId, event?.harness) : null;
  if (reg?.name) {
    const regName = String(reg.name).trim().slice(0, 40);
    if (reg.agentNamed && !isPlaceholderSessionLabel(regName)) {
      return regName;
    }
    if (!isPlaceholderSessionLabel(regName) && (!event?.cwd || isBrainScratchCwd(event.cwd))) {
      return regName;
    }
  }
  const directiveName = extractDirectiveSessionName(event?.prompt);
  if (directiveName) {
    return directiveName;
  }
  if (reg?.name && !isPlaceholderSessionLabel(reg.name)) {
    return String(reg.name).trim().slice(0, 40);
  }
  const name = String(projectName(event?.cwd)).trim().slice(0, 40);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Builds a compact unified diff snippet for Edit / Write tool previews on the phone. */
export function buildEditDiff(filePath, oldStr, newStr) {
  const name = basename(String(filePath || "file"));
  const lines = [`--- a/${name}`, `+++ b/${name}`];
  if (typeof oldStr === "string" && oldStr.length > 0) {
    for (const l of oldStr.split("\n").slice(0, 80)) lines.push(`-${l}`);
  }
  if (typeof newStr === "string" && newStr.length > 0) {
    for (const l of newStr.split("\n").slice(0, 80)) lines.push(`+${l}`);
  }
  return lines.join("\n").slice(0, 6000);
}

const resolvedParentCache = new Map();

/** Resolves a path (expanding ~/) through the deepest existing parent so symlinks match cwd cleanly. */
function resolveWithExistingParent(rawPath, baseDir = "/") {
  let target = String(rawPath ?? "").trim();
  if (target === "~") target = homedir();
  else if (target.startsWith("~/") || target.startsWith("~\\")) target = join(homedir(), target.slice(2));
  const cacheKey = `${baseDir}\0${target}`;
  const cached = resolvedParentCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const abs = isAbsolute(target) ? resolve(target) : resolve(baseDir, target);
  const parts = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = resolve(cursor, "..");
    if (parent === cursor) {
      if (resolvedParentCache.size >= 512) resolvedParentCache.clear();
      resolvedParentCache.set(cacheKey, abs);
      return abs;
    }
    parts.unshift(basename(cursor));
    cursor = parent;
  }
  let resolved;
  try {
    resolved = join(realpathSync(cursor), ...parts);
  } catch {
    resolved = abs;
  }
  if (resolvedParentCache.size >= 512) resolvedParentCache.clear();
  resolvedParentCache.set(cacheKey, resolved);
  return resolved;
}

/**
 * True when a file path resolves outside the active workspace directory (`cwd`).
 * Returns false when either `filePath` or `cwd` is missing.
 */
export function isOutsideWorkspace(filePath, cwd) {
  const rawFile = String(filePath ?? "").trim();
  const rawCwd = String(cwd ?? "").trim();
  if (!rawFile || !rawCwd) return false;
  const workspaceRoot = resolveWithExistingParent(rawCwd, "/");
  const target = resolveWithExistingParent(rawFile, workspaceRoot);
  return !(target === workspaceRoot || target.startsWith(`${workspaceRoot}${sep}`));
}

/** True when a path (or its symlink-resolved real target) points to a sensitive file or directory. */
function isSensitivePath(filePath, cwd = undefined) {
  const raw = String(filePath ?? "").trim();
  if (!raw) return false;
  if (SENSITIVE_PATH.test(raw)) return true;
  const base = String(cwd ?? "").trim() || process.cwd();
  const resolved = resolveWithExistingParent(raw, base);
  return SENSITIVE_PATH.test(resolved);
}

const MUTATING_BASH_RE = /\b(?:rm|mv|chmod|chown|truncate|tee|rmdir|ln)\b|\bsed\s+-i\b/;
const SAFE_TEMP_PREFIXES = ["/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/", "/dev/"];

/** True when a mutating shell command targets `~/`, an absolute path, or a `..` traversal outside `cwd`. */
export function bashTargetsOutsideWorkspace(command, cwd) {
  const rawCmd = String(command ?? "");
  const rawCwd = String(cwd ?? "").trim();
  if (!rawCmd || !rawCwd || !MUTATING_BASH_RE.test(rawCmd)) return false;
  if (/(?:^|\s)(?:~\/|\$HOME\b|\$\{HOME\})/.test(rawCmd)) return true;
  const absMatches = rawCmd.matchAll(/(?:^|\s)(['"]?)(\/[^\s'"]+)\1/g);
  for (const m of absMatches) {
    const p = m[2];
    if (SAFE_TEMP_PREFIXES.some((prefix) => p === prefix.slice(0, -1) || p.startsWith(prefix))) continue;
    if (isOutsideWorkspace(p, rawCwd)) return true;
  }
  const relMatches = rawCmd.matchAll(/(?:^|\s)(['"]?)([^\s'"]*\/\.\.(?:\/[^\s'"]*)?|\.\.(?:\/[^\s'"]*)?)\1(?=\s|$)/g);
  for (const m of relMatches) {
    if (isOutsideWorkspace(m[2], rawCwd)) return true;
  }
  return false;
}

/** A permission prompt as it would be said aloud, its detail for the screen, and optional structured context. */
export function describeRequest(toolName, input = {}, cwd) {
  const project = projectName(cwd);
  const file = typeof input.file_path === "string" ? basename(input.file_path) : null;
  let wants;
  let detail;
  let context;
  if (toolName === "Bash") {
    const said = typeof input.description === "string" ? input.description.trim() : "";
    wants = said ? `run a command: ${said.replace(/\.$/, "")}` : "run a command";
    detail = redactSecrets(String(input.command ?? ""));
    if (detail.trim()) context = { command: detail.slice(0, 2000), language: "bash" };
  } else if (toolName === "Edit" || toolName === "Write" || toolName === "NotebookEdit") {
    const filePath = String(input.file_path ?? "");
    const sensitive = isSensitivePath(filePath, cwd);
    const outside = isOutsideWorkspace(filePath, cwd);
    wants = outside
      ? file
        ? `change the file ${file} outside your workspace`
        : "change a file outside your workspace"
      : file
        ? `change the file ${file}`
        : "change a file";
    detail = sensitive
      ? `${filePath} (diff withheld for sensitive file)`
      : outside
        ? `${filePath} (outside workspace)`
        : filePath;
    const rawDiff = sensitive
      ? undefined
      : toolName === "Edit" && (input.old_string !== undefined || input.new_string !== undefined)
        ? buildEditDiff(filePath, input.old_string, input.new_string)
        : toolName === "Write" && typeof input.content === "string"
          ? buildEditDiff(filePath, "", input.content)
          : undefined;
    const diff = rawDiff ? redactSecrets(rawDiff) : undefined;
    context = {
      ...(filePath ? { file_path: filePath.slice(0, 400) } : {}),
      ...(diff ? { diff } : {}),
    };
  } else if (toolName === "WebFetch" || toolName === "WebSearch") {
    wants = toolName === "WebFetch" ? "open a web page" : "search the web";
    detail = redactSecrets(String(input.url ?? input.query ?? ""));
  } else if (toolName.startsWith("mcp__")) {
    const [, server, tool] = toolName.split("__");
    wants = `use ${(tool ?? "a tool").replace(/[-_]+/g, " ")} from ${(server ?? "a connector").replace(/[-_]+/g, " ")}`;
    detail = redactSecrets(JSON.stringify(input)).slice(0, 1500);
  } else {
    wants = `use ${toolName}`;
    detail = redactSecrets(JSON.stringify(input)).slice(0, 1500);
  }
  return {
    spoken: redactSecrets(`Can I ${wants}?`).slice(0, 600),
    text: redactSecrets(`Claude Code wants to ${wants} in ${project}.\n\n${detail}`).slice(0, 4000),
    ...(context && Object.keys(context).length > 0 ? { context } : {}),
  };
}

/** Optional short git diff snippet for Stop summaries, with sensitive files withheld and secrets scrubbed. */
export function sanitizeDiffText(rawDiff) {
  const raw = String(rawDiff ?? "").trim();
  if (!raw) return "";
  const sections = raw.split(/(?=^diff --git )/m);
  const kept = sections.map((section) => {
    const header = section.match(/^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/([^\s]+)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/([^\s]+))/);
    const pathA = header ? (header[1] ?? header[2] ?? "").replace(/\\(.)/g, "$1") : "";
    const pathB = header ? (header[3] ?? header[4] ?? "").replace(/\\(.)/g, "$1") : "";
    if (header && (SENSITIVE_PATH.test(pathA) || SENSITIVE_PATH.test(pathB))) {
      return `diff --git a/${pathA} b/${pathB}\n[diff withheld for sensitive file]\n`;
    }
    return section;
  });
  return redactSecrets(kept.join("")).trim();
}

/** Parses `git diff --numstat` and `git status --porcelain` into blast-radius stats. */
export function parseGitNumstat(numstatOutput, porcelainOutput = "") {
  const files = [];
  const addFile = (p) => {
    const clean = String(p ?? "").trim().replace(/^"|"$/g, "");
    if (!clean) return;
    const name = basename(clean);
    if (name && !files.includes(name)) files.push(name);
  };
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of String(numstatOutput ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    filesChanged += 1;
    insertions += add;
    deletions += del;
    addFile(parts.slice(2).join("\t"));
  }
  let untrackedCount = 0;
  for (const line of String(porcelainOutput ?? "").split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue;
    untrackedCount += 1;
    addFile(line.slice(3));
  }
  if (filesChanged === 0 && untrackedCount === 0) return null;
  return { filesChanged, insertions, deletions, untrackedCount, files };
}

/** Formats blast-radius stats into concise screen and plain-spoken strings. */
export function formatDiffDigest(stats) {
  if (!stats) return null;
  const { filesChanged = 0, insertions = 0, deletions = 0, untrackedCount = 0, files = [] } = stats;
  const fileWord = (n) => (n === 1 ? "file" : "files");
  const summaryParts = [];
  if (filesChanged > 0) summaryParts.push(`${filesChanged} ${fileWord(filesChanged)} (+${insertions}/-${deletions})`);
  if (untrackedCount > 0) summaryParts.push(`${untrackedCount} untracked`);
  const fileList = files.slice(0, 4).join(", ") + (files.length > 4 ? `, +${files.length - 4} more` : "");
  const summary = summaryParts.join(", ") + (fileList ? `: ${fileList}` : "");

  const spokenParts = [];
  if (filesChanged > 0) {
    spokenParts.push(`${filesChanged} ${fileWord(filesChanged)} changed, ${insertions} lines added and ${deletions} removed`);
  }
  if (untrackedCount > 0) {
    spokenParts.push(`${untrackedCount} new untracked ${fileWord(untrackedCount)}`);
  }
  const spoken = spokenParts.length ? `${spokenParts.join(", ")}.` : "";
  return { summary, spoken };
}

async function runGitQuiet(args, timeout) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      encoding: "utf8",
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    return String(stdout ?? "").trim();
  } catch {
    return null;
  }
}

export function capDiffForSanitize(rawDiff, maxChars = 48_000) {
  if (rawDiff.length <= maxChars) return rawDiff;
  const cut = rawDiff.lastIndexOf("\n", maxChars);
  return rawDiff.slice(0, cut > 0 ? cut : maxChars);
}

export async function gitDiffContext(cwd) {
  if (!cwd) return { context: undefined, stats: null, digest: null };
  try {
    const [rawDiff, numstatHead, porcelain] = await Promise.all([
      runGitQuiet(["-C", cwd, "diff", "--no-color", "-U2"], 700),
      runGitQuiet(["-C", cwd, "diff", "--numstat", "HEAD"], 700),
      runGitQuiet(["-C", cwd, "status", "--porcelain"], 700),
    ]);
    if (rawDiff === null || porcelain === null) {
      return { context: undefined, stats: null, digest: null };
    }
    const numstat = numstatHead ?? (await runGitQuiet(["-C", cwd, "diff", "--numstat"], 700)) ?? "";
    const diff = rawDiff ? sanitizeDiffText(capDiffForSanitize(rawDiff)) : "";
    const stats = parseGitNumstat(numstat, porcelain);
    const digest = formatDiffDigest(stats);
    return {
      context: diff ? { diff: diff.slice(0, 8000) } : undefined,
      stats,
      digest,
    };
  } catch {
    return { context: undefined, stats: null, digest: null };
  }
}

/**
 * True for a request whose yes would be hard to undo. It is then asked as a
 * serious question: only a whole spoken phrase approves it, never a nod.
 */
export function isRisky(toolName, input = {}, cwd = undefined) {
  if (toolName === "Bash") {
    const command = String(input.command ?? "");
    if (bashTargetsOutsideWorkspace(command, cwd)) return true;
    return [
      /\brm\s+(-[a-z]*\s+)*-[a-z]*[rf]/i,
      /\brm\s+.*(--recursive|--force|\*)/i,
      /\bfind\b.*\s-delete\b/i,
      /\bgit\s+push\b.*(--force|-f\b|--delete|\s:|\b(main|master)\b)/i,
      /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|branch\s+-D)/i,
      /\b(drop|truncate)\s+(table|database|schema)\b/i,
      /\bdelete\s+from\b/i,
      /\bsudo\b/,
      /\b(deploy|publish|release)\b/i,
      /\b(mkfs|dd\s+if=|shutdown|reboot|chmod|chown)\b/,
      /\b(curl|wget)\b.*\|\s*((ba|z)?sh|python3?|node)\b/i,
      /\b((ba|z)?sh|node|python3?|ruby|perl|osascript)\s+-[ce]\b/i,
      /\bkubectl\s+delete\b|\bterraform\s+(apply|destroy)\b/i,
    ].some((pattern) => pattern.test(command));
  }
  if (toolName === "Edit" || toolName === "Write" || toolName === "NotebookEdit") {
    const filePath = String(input.file_path ?? "");
    return isSensitivePath(filePath, cwd) || isOutsideWorkspace(filePath, cwd);
  }
  if (toolName.startsWith("mcp__")) {
    const tool = toolName.split("__").slice(2).join("__");
    return /(^|_)(delete|remove|send|post|publish|merge|pay|transfer|archive|deploy)(_|$)/i.test(tool);
  }
  return false;
}

const REFUSALS = ["no", "nope", "nah", "dont", "do not", "not", "never", "stop", "wait", "cancel", "deny", "refuse", "hold on"];
const ALWAYS_PHRASES = ["always allow", "always yes", "yes always", "allow always", "for the rest of the session", "for this session"];
const DONT_ASK_PHRASES = ["dont ask me again", "dont ask again", "stop asking"];
const YES_PHRASES = ["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "go ahead", "go for it", "do it", "allow", "allow it", "approve", "approved", "fine", "please do"];

/**
 * What a spoken answer to "allow this?" means. A refusal anywhere in it wins,
 * so "don't do it", "not okay", and "do not always allow" are never taken for
 * a yes. Null when it is neither: the usual dialog then decides.
 */
export function answerMeaning(answer) {
  const said = ` ${String(answer ?? "").toLowerCase().replace(/[\u2019']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
  const hasIn = (text, phrases) => phrases.some((phrase) => text.includes(` ${phrase} `));
  // Strip explicit "don't ask again" / "stop asking" first so their own "don't"/"stop" isn't read as a refusal,
  // while still letting any other refusal ("wait, stop asking", "do not always allow", "not for this session") win.
  let cleaned = said;
  let hadDontAsk = false;
  for (const phrase of DONT_ASK_PHRASES) {
    if (cleaned.includes(` ${phrase} `)) {
      hadDontAsk = true;
      cleaned = cleaned.replaceAll(` ${phrase} `, " ");
    }
  }
  if (hasIn(cleaned, REFUSALS)) return "no";
  if (hadDontAsk || hasIn(cleaned, ALWAYS_PHRASES)) return "always";
  if (hasIn(cleaned, YES_PHRASES)) return "yes";
  return null;
}

/**
 * What "always allow" covers: the tool, and for a plain command its first two words ("npm test").
 * Returns null for chained/piped/inline-eval shell commands or sensitive file edits so they are never auto-allowed.
 */
export function ruleFor(toolName, input = {}, cwd = undefined) {
  if (toolName === "Edit" || toolName === "Write" || toolName === "NotebookEdit") {
    const filePath = String(input.file_path ?? "");
    if (isSensitivePath(filePath, cwd) || isOutsideWorkspace(filePath, cwd)) return null;
    return toolName;
  }
  if (toolName !== "Bash") return toolName;
  const command = String(input.command ?? "").trim();
  if (!command || COMPLEX_SHELL.test(command)) return null;
  const tokens = command.split(/\s+/);
  let i = 0;
  while (i < tokens.length) {
    const envMatch = tokens[i].match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
    if (!envMatch) break;
    if (!SAFE_ENV_PREFIX.has(envMatch[1])) return null;
    i += 1;
  }
  const words = tokens.slice(i);
  if (words.length === 0) return null;
  return `Bash:${words.slice(0, 2).join(" ")}`;
}

/** Strips code blocks, UUIDs, commit SHAs, raw branch slugs, URLs, and long ticket/PR numbers for clean speech. */
export function scrubForSpeech(markdown) {
  return plainText(String(markdown ?? "").replace(/```[\s\S]*?```/g, " ").replace(/^#+\s.*$/gm, " "))
    .replace(/\(code\)/g, " ")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/\(\s*(?:origin\/[A-Za-z0-9._/-]+|version\s+[0-9a-f-]{6,}|[0-9a-f]{6,40}|[1-5]\d\d)\s*\)/gi, "")
    .replace(/\b(?:origin|upstream)\/([A-Za-z0-9._-]+)\b/g, "$1")
    .replace(/\b(?:feat|fix|chore|refactor|docs|test|ci|build|perf|hotfix)\/([A-Za-z0-9._-]+)\b/gi, (_, slug) =>
      slug.replace(/[-_]+/g, " "),
    )
    .replace(/\b(?:PR|pull request)\s*#?\d{4,}\b/gi, "the pull request")
    .replace(/\b[A-Z]{2,8}-\d{2,}\b/g, "")
    .replace(/(?<![A-Za-z0-9])(?=[a-f0-9]*\d)(?=[a-f0-9]*[a-f])[a-f0-9]{7,40}(?![A-Za-z0-9])/gi, "")
    .replace(/([A-Za-z0-9._-]+)@\d+(?:\.\d+)+/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S+/g, "")
    .replace(/\s+\(\s*\)/g, "")
    .replace(/\s+([.,!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What to say when Claude Code finishes: the opening of its last message, a
 * sentence or two. Never only "I've finished".
 */
export function summaryLine(markdown) {
  const text = scrubForSpeech(markdown);
  if (!text) return "I\u2019ve finished.";
  const sentences = text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) ?? [text];
  let line = "";
  for (const sentence of sentences.slice(0, 2)) {
    if (line && (line + sentence).length > 220) break;
    line += sentence;
  }
  line = line.trim();
  if (line.length > 240) line = `${line.slice(0, 237).replace(/\s+\S*$/, "")}\u2026`;
  return line;
}

/**
 * Seconds since the keyboard or mouse was last touched, on a Mac. Null where
 * that can't be read. Someone typing is at the screen: Jynx stays silent.
 */
export function idleSeconds() {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8", timeout: 1500 });
    const match = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    return match ? Number(match[1]) / 1e9 : null;
  } catch {
    return null;
  }
}

/** Max age for cached desktop Auto-Away presence in ~/.jynx/presence-cache.json. */
const DESK_PRESENCE_TTL_MS = 30_000;

/**
 * Reads fresh desktop Auto-Away state from ~/.jynx/presence-cache.json if updated within 30s.
 * Returns `{ desk_state, idle_seconds, desk_updated_at }` or null when missing/stale.
 */
export function readDeskPresenceCache(now = Date.now()) {
  try {
    const p = presenceCachePath();
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const deskState = typeof parsed.desk_state === "string" ? parsed.desk_state.trim().toLowerCase() : "";
    if (!deskState) return null;
    const rawUpdated = Number(parsed.desk_updated_at ?? 0);
    if (!Number.isFinite(rawUpdated) || rawUpdated <= 0) return null;
    const updatedMs = rawUpdated < 1e12 ? rawUpdated * 1000 : rawUpdated;
    if (now - updatedMs >= DESK_PRESENCE_TTL_MS || updatedMs - now > 10_000) return null;
    return {
      desk_state: deskState,
      idle_seconds: typeof parsed.idle_seconds === "number" && Number.isFinite(parsed.idle_seconds) ? parsed.idle_seconds : null,
      desk_updated_at: updatedMs,
    };
  } catch {
    return null;
  }
}

/**
 * The keyboard was touched recently. Checks ~/.jynx/presence-cache.json (`desk_state` /
 * `desk_updated_at` if fresh <30s) before falling back to macOS `ioreg`.
 */
export function atKeyboard(now = Date.now(), idleSecondsImpl = idleSeconds) {
  if (process.env.JYNX_IGNORE_IDLE === "1") return false;
  const cachedDesk = readDeskPresenceCache(now);
  if (cachedDesk) {
    if (cachedDesk.desk_state === "at_desk") return true;
    if (cachedDesk.desk_state === "away" || cachedDesk.desk_state === "locked") return false;
  }
  const idle = idleSecondsImpl();
  return idle !== null && idle < 20;
}

/** Async non-blocking variant of `atKeyboard()` for concurrent Stop/hook execution. */
async function atKeyboardAsync() {
  if (process.env.JYNX_IGNORE_IDLE === "1") return false;
  if (process.platform !== "darwin") return false;
  try {
    const { stdout } = await execFileAsync("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8", timeout: 1500 });
    const match = stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    const idle = match ? Number(match[1]) / 1e9 : null;
    return idle !== null && idle < 20;
  } catch {
    return false;
  }
}

/** What a session shows as its status: the opening words of what it was asked. */
export function workingOn(prompt) {
  const cleaned = plainText(String(prompt ?? "").replace(/```[\s\S]*?```/g, " ")).trim();
  const words = cleaned.split(" ").filter(Boolean);
  if (words.length === 0) return "Working";
  const low = cleaned.toLowerCase().replace(/[.!?,]+$/g, "").trim();
  if (
    /^(?:yes|yeah|yep|yup|ok|okay|sure|k|kk|go|go ahead|do it|do it all|continue|proceed|please|sounds good|lgtm|approved?|no|nope|nah|thanks|thank you|ty|thx|great|cool|nice|awesome|perfect|done|next)$/.test(low) ||
    (words.length === 1 && low.length <= 10)
  ) {
    return "Thinking";
  }
  let line = words.slice(0, 9).join(" ");
  if (line.length > 64) line = line.slice(0, 64).replace(/\s+\S*$/, "");
  return `Working on: ${line}${words.length > 9 || line.length < words.slice(0, 9).join(" ").length ? "\u2026" : ""}`.slice(0, 80);
}

/** The assistant's last message as plain words, for "read me the details". */
export function plainText(markdown) {
  return String(markdown ?? "")
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[#>\-*\s]+/gm, "")
    .replace(/[*_|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Optional zero-knowledge E2EE encryption for local hooks using X25519 + HKDF-SHA256 + AES-256-GCM.
 * Matches `Vault.swift` (`JYNX_E2EE_V1:<base64-json>`).
 */
export function encryptForPhone(plaintext, recipientPublicKeyBase64) {
  const pubRaw = Buffer.from(recipientPublicKeyBase64, "base64");
  if (pubRaw.length !== 32) throw new Error("e2eePublicKey must be 32 raw X25519 bytes");
  // Wrap raw 32-byte X25519 public key in standard SPKI DER prefix (12 bytes).
  const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
  const recipientKey = createPublicKey({ key: Buffer.concat([spkiPrefix, pubRaw]), format: "der", type: "spki" });
  const { publicKey: ephPub, privateKey: ephPriv } = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephPriv, publicKey: recipientKey });
  const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", symKey, nonce);
  const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final(), cipher.getAuthTag()]);
  const ephRaw = ephPub.export({ format: "der", type: "spki" }).subarray(-32);
  const envelope = JSON.stringify({
    epk: ephRaw.toString("base64"),
    nonce: nonce.toString("base64"),
    ct: ct.toString("base64"),
  });
  return `JYNX_E2EE_V1:${Buffer.from(envelope, "utf8").toString("base64")}`;
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
export function truncateUtf8Bytes(text, maxBytes) {
  const s = String(text ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    out += ch;
  }
  return out;
}

/**
 * Encrypts plaintext with a strict UTF-8 byte budget and shrink-and-reencrypt loop
 * so the resulting envelope is guaranteed <= maxEnvelopeChars. NEVER downgrades to plaintext.
 */
export function encryptBoundedForPhone(
  plaintext,
  recipientPublicKeyBase64,
  { initialMaxBytes = 2100, maxEnvelopeChars = 4000 } = {},
) {
  let budget = Math.max(48, initialMaxBytes);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = truncateUtf8Bytes(plaintext, budget);
    const sealed = encryptForPhone(candidate, recipientPublicKeyBase64);
    if (sealed.length <= maxEnvelopeChars) return sealed;
    if (budget <= 48) break;
    budget = Math.max(48, Math.floor(budget * 0.72));
  }
  return encryptForPhone("", recipientPublicKeyBase64);
}

/**
 * Decrypts a `JYNX_E2EE_V1:<base64-json>` envelope locally using the recipient's X25519 private key
 * (raw 32-byte base64, PKCS8 PEM, or KeyObject). Returns plaintext on success, or null on failure.
 */
export function decryptFromPhone(sealed, recipientPrivateKey) {
  const raw = String(sealed ?? "");
  if (!raw.startsWith("JYNX_E2EE_V1:")) return raw;
  if (!recipientPrivateKey) return null;
  try {
    let privateKeyObj = recipientPrivateKey;
    if (typeof recipientPrivateKey === "string") {
      const trimmed = recipientPrivateKey.trim();
      if (!trimmed) return null;
      if (trimmed.includes("BEGIN PRIVATE KEY")) {
        privateKeyObj = createPrivateKey(trimmed);
      } else {
        const privRaw = Buffer.from(trimmed, "base64");
        if (privRaw.length !== 32) return null;
        // Standard PKCS8 DER prefix for a raw 32-byte X25519 private key (16 bytes).
        const pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
        privateKeyObj = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, privRaw]), format: "der", type: "pkcs8" });
      }
    }
    const env = JSON.parse(Buffer.from(raw.slice("JYNX_E2EE_V1:".length), "base64").toString("utf8"));
    if (!env || typeof env.epk !== "string" || typeof env.nonce !== "string" || typeof env.ct !== "string") return null;
    const epkRaw = Buffer.from(env.epk, "base64");
    const nonce = Buffer.from(env.nonce, "base64");
    const ctAndTag = Buffer.from(env.ct, "base64");
    if (epkRaw.length !== 32 || nonce.length !== 12 || ctAndTag.length < 16) return null;
    const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
    const ephPub = createPublicKey({ key: Buffer.concat([spkiPrefix, epkRaw]), format: "der", type: "spki" });
    const shared = diffieHellman({ privateKey: privateKeyObj, publicKey: ephPub });
    const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
    const decipher = createDecipheriv("aes-256-gcm", symKey, nonce);
    decipher.setAuthTag(ctAndTag.subarray(ctAndTag.length - 16));
    return Buffer.concat([decipher.update(ctAndTag.subarray(0, ctAndTag.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function readJsonSafeNoSymlink(filePath) {
  try {
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function loadPrincipalKeyFile(principal, home = homedir()) {
  if (!principal) return null;
  const safe = String(principal).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const keyPath = join(home, ".jynx", "keys", `${safe}.json`);
  const parsed = readJsonSafeNoSymlink(keyPath);
  if (parsed?.url && parsed?.key) {
    return { url: String(parsed.url).trim(), key: String(parsed.key).trim() };
  }
  return null;
}

function vsCodeUserDirForHook(home = homedir(), plat = platform()) {
  if (plat === "darwin") return join(home, "Library", "Application Support", "Code", "User");
  if (plat === "win32") return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Code", "User");
  return join(home, ".config", "Code", "User");
}

function extractBearerHeader(headers) {
  if (!headers || typeof headers !== "object") return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const m = /^bearer\s+(.+)$/i.exec(v.trim());
      if (m) return m[1].trim();
    }
  }
  return "";
}

function readNativeHarnessConfigForHook(harness, home = homedir(), plat = platform()) {
  const h = String(harness || "").trim().toLowerCase();
  if (!h) return null;
  if (h === "codex") {
    const tomlPath = join(home, ".codex", "config.toml");
    try {
      if (!existsSync(tomlPath) || lstatSync(tomlPath).isSymbolicLink()) return null;
      const raw = readFileSync(tomlPath, "utf8");
      const blockMatch = raw.match(/\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/);
      if (!blockMatch) return null;
      const block = blockMatch[0];
      const urlMatch = block.match(/^\s*url\s*=\s*"([^"]+)"/m);
      const bearerMatch = block.match(/Authorization\s*=\s*"Bearer\s+([^"]+)"/i);
      const url = urlMatch ? urlMatch[1].trim() : "";
      const key = bearerMatch ? bearerMatch[1].trim() : "";
      return url && key ? { url, key } : null;
    } catch {
      return null;
    }
  }
  const descriptors = {
    claude: { path: join(home, ".claude.json"), section: "mcpServers", urlKeys: ["url"] },
    "grok-build": { path: join(home, ".cursor", "mcp.json"), section: "mcpServers", urlKeys: ["url"] },
    windsurf: { path: join(home, ".codeium", "windsurf", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] },
    vscode: { path: join(vsCodeUserDirForHook(home, plat), "mcp.json"), section: "servers", urlKeys: ["url"] },
    cline: {
      path: join(vsCodeUserDirForHook(home, plat), "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
      section: "mcpServers",
      urlKeys: ["url"],
    },
    roo: {
      path: join(vsCodeUserDirForHook(home, plat), "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
      section: "mcpServers",
      urlKeys: ["url"],
    },
    gemini: { path: join(home, ".gemini", "settings.json"), section: "mcpServers", urlKeys: ["httpUrl", "url"] },
    antigravity: { path: join(home, ".gemini", "config", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] },
    opencode: { path: join(home, ".config", "opencode", "opencode.json"), section: "mcp", urlKeys: ["url"] },
  };
  const spec = descriptors[h];
  if (!spec) return null;
  const doc = readJsonSafeNoSymlink(spec.path);
  const entry = doc?.[spec.section]?.jynx;
  if (!entry || typeof entry !== "object") return null;
  const url = spec.urlKeys.map((k) => entry[k]).find((v) => typeof v === "string" && v.trim())?.trim() || "";
  const key = extractBearerHeader(entry.headers);
  return url && key ? { url, key } : null;
}

function readHarnessKeyEntry(harness, jynxDir) {
  const h = String(harness || "").trim().toLowerCase();
  if (!h) return null;
  const hkPath = join(jynxDir, "harness-keys.json");
  const parsed = readJsonSafeNoSymlink(hkPath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawMap =
    parsed.harnesses && typeof parsed.harnesses === "object" && !Array.isArray(parsed.harnesses)
      ? parsed.harnesses
      : parsed.keys && typeof parsed.keys === "object" && !Array.isArray(parsed.keys)
        ? parsed.keys
        : parsed;
  const entry = rawMap[h];
  if (entry && typeof entry === "object" && typeof entry.url === "string" && typeof entry.key === "string") {
    const url = entry.url.trim();
    const key = entry.key.trim();
    if (url && key) return { url, key };
  }
  return null;
}

function normalizedOriginForHook(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    const host = u.hostname.toLowerCase().replace(/^api\./, "");
    const port = u.port ? `:${u.port}` : "";
    return `${u.protocol}//${host}${port}`;
  } catch {
    return null;
  }
}

function readOptionalPrivateKey(baseCfg, jynxDir) {
  if (typeof baseCfg?.e2eePrivateKey === "string" && baseCfg.e2eePrivateKey.trim()) {
    return baseCfg.e2eePrivateKey.trim();
  }
  const keyFile = join(jynxDir, "e2ee-private-key");
  try {
    if (existsSync(keyFile) && !lstatSync(keyFile).isSymbolicLink()) {
      const val = readFileSync(keyFile, "utf8").trim();
      if (val) return val;
    }
  } catch {
    // Non-fatal.
  }
  return null;
}

/**
 * Resolves the Jynx connection for any harness, mirroring `session-history-sync.mjs:resolveHarnessConnection`:
 * checks per-harness isolated key files (`~/.jynx/keys/<harness>.json`), native harness MCP configs,
 * and legacy `~/.jynx/harness-keys.json` (when `JYNX_CONFIG` is not overridden), falling back to
 * `~/.jynx/config.json`, while preserving E2EE key origin matching.
 */
export function resolveHookConfig(
  harness = "",
  { home = homedir(), plat = platform(), configPath = process.env.JYNX_CONFIG || "" } = {},
) {
  const jynxDir = configPath ? dirname(configPath) : join(home, ".jynx");
  const basePath = configPath || join(home, ".jynx", "config.json");
  const baseCfg = readJsonSafeNoSymlink(basePath);
  const safeHarness = String(harness || "").trim().toLowerCase();

  let resolved = null;
  if (safeHarness) {
    if (!configPath) {
      const principalCfg = loadPrincipalKeyFile(safeHarness, home);
      if (principalCfg) resolved = principalCfg;
      if (!resolved) {
        const nativeCfg = readNativeHarnessConfigForHook(safeHarness, home, plat);
        if (nativeCfg) resolved = nativeCfg;
      }
    }
    if (!resolved) {
      const hk = readHarnessKeyEntry(safeHarness, jynxDir);
      if (hk) resolved = hk;
    }
  }
  if (!resolved) {
    if (!baseCfg?.url || !baseCfg?.key) throw new Error("config needs url and key");
    resolved = { url: String(baseCfg.url).trim(), key: String(baseCfg.key).trim() };
  }

  let e2eePublicKey = null;
  if (typeof baseCfg?.e2eePublicKey === "string" && baseCfg.e2eePublicKey.trim()) {
    const baseNorm = normalizedOriginForHook(baseCfg.url);
    const resNorm = normalizedOriginForHook(resolved.url);
    if (!baseNorm || !resNorm || baseNorm === resNorm) {
      e2eePublicKey = baseCfg.e2eePublicKey.trim();
    }
  }
  const e2eePrivateKey = readOptionalPrivateKey(baseCfg, jynxDir);
  return {
    url: resolved.url,
    key: resolved.key,
    e2eePublicKey,
    ...(e2eePrivateKey ? { e2eePrivateKey } : {}),
  };
}

export function config(harness = "") {
  return resolveHookConfig(harness);
}

function stateDir() {
  return process.env.JYNX_CONFIG ? join(process.env.JYNX_CONFIG, "..") : join(homedir(), ".jynx");
}

function stateKey(sessionId, session) {
  const raw = sessionId || `name:${session}`;
  return createHash("sha256").update(String(raw)).digest("hex").slice(0, 16);
}

async function call(name, args, timeoutMs = 35_000, sessionId = "", cfgOverride = null) {
  const { url, key, e2eePublicKey } = cfgOverride ?? config();
  let wireArgs = args;
  if ((name === "ask" || name === "tell") && args) {
    wireArgs = { ...args };
    if (typeof wireArgs.spoken === "string") wireArgs.spoken = redactSecrets(wireArgs.spoken).slice(0, 600);
    if (typeof wireArgs.text === "string") wireArgs.text = redactSecrets(wireArgs.text).slice(0, 4000);
    if (wireArgs.context && typeof wireArgs.context === "object") {
      const ctx = { ...wireArgs.context };
      if (typeof ctx.diff === "string") ctx.diff = redactSecrets(ctx.diff).slice(0, 12_000);
      if (typeof ctx.command === "string") ctx.command = redactSecrets(ctx.command).slice(0, 2_000);
      if (typeof ctx.file_path === "string") ctx.file_path = redactSecrets(ctx.file_path).slice(0, 400);
      wireArgs.context = ctx;
    }
    if (e2eePublicKey) {
      if (typeof wireArgs.spoken === "string") {
        wireArgs.spoken = encryptBoundedForPhone(wireArgs.spoken, e2eePublicKey, {
          initialMaxBytes: 230,
          maxEnvelopeChars: 600,
        });
      }
      if (typeof wireArgs.text === "string") {
        wireArgs.text = encryptBoundedForPhone(wireArgs.text, e2eePublicKey, {
          initialMaxBytes: 2100,
          maxEnvelopeChars: 4000,
        });
      }
    }
  }
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: wireArgs } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json();
  if (!body.result || body.result.isError) throw new Error(`jynx ${name} failed`);
  const result = body.result.structuredContent ?? {};
  // The server hands over what you said with whichever call comes next. When
  // that isn't the listener, keep it for the listener (or mid-flight steering if priority === "steer"), or it would be lost.
  if (name !== "listen" && Array.isArray(result.user_said) && result.user_said.length && (sessionId || args?.session)) {
    keepSaid(
      stateKey(sessionId, String(args?.session ?? "")),
      result.user_said.map((note) => {
        if (note && typeof note === "object" && note.priority === "steer") {
          return {
            ...(note.id ? { id: String(note.id) } : {}),
            text: String(note.text ?? ""),
            priority: "steer",
            ...(note.session_id ? { session_id: String(note.session_id) } : {}),
            ...(note.handoff_id ? { handoff_id: String(note.handoff_id) } : {}),
          };
        }
        return String(note?.text ?? note ?? "");
      }),
    );
  }
  return result;
}

function saidPath(key) {
  return join(stateDir(), `said-${key}.json`);
}

function readSaidEntriesRaw(key) {
  try {
    const kept = JSON.parse(readFileSync(saidPath(key), "utf8"));
    return Array.isArray(kept) ? kept : [];
  } catch {
    return [];
  }
}

function keepSaid(key, items) {
  try {
    const existing = readSaidEntriesRaw(key);
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(saidPath(key), JSON.stringify([...existing, ...items]), { mode: 0o600 });
  } catch {
    // Nowhere to keep it: nothing more to do.
  }
}

/** True when local `said-<hash>.json` holds any mid-flight steering (`priority: "steer"`) notes. */
function hasLocalSteerSaid(key) {
  return readSaidEntriesRaw(key).some((entry) => entry && typeof entry === "object" && entry.priority === "steer" && String(entry.text || "").trim());
}

/**
 * Pops ONLY `priority: "steer"` items from local `said-<hash>.json`, leaving all
 * `priority: "queue"` (and legacy string) items untouched until Stop -> Listen.
 */
function takeSteerSaid(key) {
  const all = readSaidEntriesRaw(key);
  if (all.length === 0) return [];
  const steers = [];
  const remaining = [];
  for (const entry of all) {
    if (entry && typeof entry === "object" && entry.priority === "steer" && String(entry.text || "").trim()) {
      steers.push(entry);
    } else {
      remaining.push(entry);
    }
  }
  if (steers.length > 0) {
    try {
      if (remaining.length > 0) {
        writeFileSync(saidPath(key), JSON.stringify(remaining), { mode: 0o600 });
      } else {
        rmSync(saidPath(key), { force: true });
      }
    } catch {
      // Non-fatal.
    }
  }
  return steers;
}

/** What was said to this session and kept, taking it. */
function takeSaid(key) {
  try {
    const kept = JSON.parse(readFileSync(saidPath(key), "utf8"));
    rmSync(saidPath(key), { force: true });
    return Array.isArray(kept)
      ? kept
          .map((entry) => (entry && typeof entry === "object" ? String(entry.text ?? "") : String(entry ?? "")))
          .filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function listenPidPath(key) {
  return join(stateDir(), `listen-${key}.pid`);
}

function stopPreviousListener(key) {
  try {
    const pid = Number(readFileSync(listenPidPath(key), "utf8").trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
    rmSync(listenPidPath(key), { force: true });
  } catch {
    // No previous listener.
  }
}

function presenceCachePath() {
  return join(stateDir(), "presence-cache.json");
}

/** Reads a fresh local presence cache written by a live WebSocket client or recent presence call. */
export function readPresenceCache(expectedUrl, now = Date.now()) {
  if (!expectedUrl) return null;
  try {
    const parsed = JSON.parse(readFileSync(presenceCachePath(), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (String(parsed.url || "") !== String(expectedUrl)) return null;
    const at = Number(parsed.at || 0);
    if (!Number.isFinite(at) || at <= 0 || now - at >= PRESENCE_CACHE_TTL_MS || at - now > 10_000) return null;
    return {
      phone_live: parsed.phone_live === true,
      phone_connected: parsed.phone_connected === true,
      at,
      source: String(parsed.source || ""),
    };
  } catch {
    return null;
  }
}

/** Persists the latest phone presence locally while preserving cached desktop Auto-Away fields. */
export function writePresenceCache(url, phoneLive, phoneConnected = phoneLive, source = "hook", now = Date.now()) {
  if (!url) return;
  try {
    const cacheFile = presenceCachePath();
    let existing = null;
    try {
      if (existsSync(cacheFile) && !lstatSync(cacheFile).isSymbolicLink()) {
        const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
      }
    } catch {
      existing = null;
    }
    mkdirSync(stateDir(), { recursive: true });
    const next = {
      ...(existing?.desk_state !== undefined ? { desk_state: existing.desk_state } : {}),
      ...(existing?.idle_seconds !== undefined ? { idle_seconds: existing.idle_seconds } : {}),
      ...(existing?.desk_updated_at !== undefined ? { desk_updated_at: existing.desk_updated_at } : {}),
      url: String(url),
      phone_live: phoneLive === true,
      phone_connected: phoneConnected === true,
      at: now,
      source,
    };
    writeFileSync(cacheFile, JSON.stringify(next), { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

/** Builds the hibernatable `/v1/agent/socket` WebSocket URL from an MCP endpoint URL. */
export function buildAgentSocketUrl(mcpUrl, { session = "", sessionId = "", allSessions = false, clientId = "" } = {}) {
  const url = new URL(mcpUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = "/v1/agent/socket";
  url.search = "";
  if (session) url.searchParams.set("session", session);
  if (sessionId) url.searchParams.set("session_id", sessionId);
  if (allSessions) url.searchParams.set("all_sessions", "1");
  if (clientId) url.searchParams.set("client", clientId);
  return url.toString();
}

/**
 * Opens a hibernatable `/v1/agent/socket` connection and waits for the initial `"hello"` frame.
 * Returns null if WebSocket is unavailable or the handshake fails, so callers fall back to HTTP.
 */
function openAgentSocket(cfg, { session = "", clientId = "", connectTimeoutMs = 2_500 } = {}) {
  if (typeof globalThis.WebSocket !== "function") return Promise.resolve(null);
  let wsUrl;
  try {
    wsUrl = buildAgentSocketUrl(cfg.url, { session, allSessions: false, clientId });
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let socket;
    try {
      socket = new globalThis.WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${cfg.key}` },
      });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    let closed = false;
    let phoneLive = false;
    let phoneConnected = false;
    let lastActivity = Date.now();
    let lastCacheRefresh = 0;
    const answers = new Map();
    const watchers = new Set();

    const notifyWatchers = (event) => {
      for (const fn of [...watchers]) fn(event);
    };

    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close(1000, "connect_timeout");
      } catch {
        // Ignore.
      }
      resolve(null);
    }, connectTimeoutMs);
    connectTimer.unref?.();

    const pingTimer = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastActivity > 50_000) {
        try {
          socket.close(1000, "ping_timeout");
        } catch {
          // Ignore.
        }
        return;
      }
      if (socket.readyState === 1) {
        try {
          socket.send("ping");
        } catch {
          // Ignore.
        }
      }
    }, 20_000);
    pingTimer.unref?.();

    const cleanup = (code = 0) => {
      clearTimeout(connectTimer);
      clearInterval(pingTimer);
      if (!closed) {
        closed = true;
        notifyWatchers({ type: "closed", code });
      }
      if (!settled) {
        settled = true;
        resolve(null);
      }
    };

    const controller = {
      hello: null,
      isLive: () => phoneLive,
      isConnected: () => phoneConnected || phoneLive,
      isClosed: () => closed,
      takeAnswer: (id) => answers.get(id) ?? null,
      waitForAnswer: (id, deadlineMs, { acceptConnected = false } = {}) => {
        const existing = answers.get(id);
        if (existing) return Promise.resolve({ kind: "answer", message: existing });
        const reachable = acceptConnected ? (phoneLive || phoneConnected) : phoneLive;
        if (!reachable) return Promise.resolve({ kind: "offline" });
        if (closed) return Promise.resolve({ kind: "closed" });
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) return Promise.resolve({ kind: "timeout" });
        return new Promise((done) => {
          const onEvent = (evt) => {
            if (evt.type === "answer" && evt.message?.id === id) {
              finish({ kind: "answer", message: evt.message });
            } else if (
              evt.type === "presence" &&
              (acceptConnected ? (evt.phone_live === false && evt.phone_connected === false) : evt.phone_live === false)
            ) {
              finish({ kind: "offline" });
            } else if (evt.type === "pending" && Array.isArray(evt.questions) && !evt.questions.some((q) => q?.id === id)) {
              finish({ kind: "removed" });
            } else if (evt.type === "closed") {
              finish({ kind: "closed" });
            }
          };
          const timer = setTimeout(() => finish({ kind: "timeout" }), remaining);
          const finish = (outcome) => {
            clearTimeout(timer);
            watchers.delete(onEvent);
            done(outcome);
          };
          watchers.add(onEvent);
        });
      },
      close: () => {
        clearTimeout(connectTimer);
        clearInterval(pingTimer);
        closed = true;
        try {
          socket.close(1000, "done");
        } catch {
          // Ignore.
        }
      },
    };

    socket.addEventListener("open", () => {
      lastActivity = Date.now();
    });

    socket.addEventListener("message", (event) => {
      lastActivity = Date.now();
      if (typeof event.data !== "string") return;
      if (event.data === "pong") {
        if (settled && Date.now() - lastCacheRefresh > 40_000) {
          lastCacheRefresh = Date.now();
          writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws");
        }
        return;
      }
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "hello") {
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws");
        controller.hello = frame;
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          resolve(controller);
        }
      } else if (frame.type === "presence") {
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws");
        notifyWatchers({ type: "presence", phone_live: phoneLive, phone_connected: phoneConnected });
      } else if (frame.type === "answer" && frame.message && typeof frame.message.id === "string") {
        answers.set(frame.message.id, frame.message);
        notifyWatchers({ type: "answer", message: frame.message });
      } else if (frame.type === "pending") {
        notifyWatchers({ type: "pending", questions: frame.questions });
      } else if (frame.type === "revoked") {
        try {
          socket.close(4001, String(frame.reason || "revoked"));
        } catch {
          // Ignore.
        }
        cleanup(4001);
      }
    });

    socket.addEventListener("close", (event) => cleanup(Number(event?.code || 0)));
    socket.addEventListener("error", () => cleanup(1006));
  });
}

function listenOverWebSocket(cfg, { session, sessionId = "", clientId, deadlineMs, onNotes, onSessionClosed }) {
  if (typeof globalThis.WebSocket !== "function") {
    return Promise.resolve({ supported: false, sawHello: false, code: 0 });
  }
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return Promise.resolve({ supported: true, sawHello: true, code: 1000 });
  let wsUrl;
  try {
    wsUrl = buildAgentSocketUrl(cfg.url, { session, sessionId, allSessions: false, clientId });
  } catch {
    return Promise.resolve({ supported: false, sawHello: false, code: 0 });
  }
  return new Promise((resolve) => {
    let socket;
    try {
      socket = new globalThis.WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${cfg.key}` },
      });
    } catch {
      resolve({ supported: false, sawHello: false, code: 0 });
      return;
    }

    let settled = false;
    let sawHello = false;
    let phoneLive = false;
    let phoneConnected = false;
    let lastActivity = Date.now();
    let lastCacheRefresh = 0;

    const deadlineTimer = setTimeout(() => {
      try {
        socket.close(1000, "deadline");
      } catch {
        // Ignore.
      }
      finish(1000);
    }, remaining);
    deadlineTimer.unref?.();

    const pingTimer = setInterval(() => {
      if (Date.now() - lastActivity > 50_000) {
        try {
          socket.close(1000, "ping_timeout");
        } catch {
          // Ignore.
        }
        return;
      }
      if (socket.readyState === 1) {
        try {
          socket.send("ping");
        } catch {
          // Ignore.
        }
      }
    }, 20_000);
    pingTimer.unref?.();

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      clearInterval(pingTimer);
      resolve({ supported: sawHello, sawHello, code });
    };

    socket.addEventListener("open", () => {
      lastActivity = Date.now();
    });

    socket.addEventListener("message", (event) => {
      lastActivity = Date.now();
      if (typeof event.data !== "string") return;
      if (event.data === "pong") {
        if (sawHello && Date.now() - lastCacheRefresh > 40_000) {
          lastCacheRefresh = Date.now();
          writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen");
        }
        return;
      }
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "hello") {
        sawHello = true;
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen");
        if (Array.isArray(frame.session_commands) && frame.session_commands.some((c) => c?.action === "delete" || c?.action === "archive")) {
          try {
            socket.close(1000, "session_closed");
          } catch {
            // Ignore.
          }
          finish(1000);
          onSessionClosed?.();
          return;
        }
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          try {
            socket.close(1000, "notes");
          } catch {
            // Ignore.
          }
          finish(1000);
          onNotes(frame.notes);
        }
      } else if (frame.type === "presence") {
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen");
      } else if (frame.type === "session_commands") {
        if (Array.isArray(frame.commands) && frame.commands.some((c) => c?.action === "delete" || c?.action === "archive")) {
          try {
            socket.close(1000, "session_closed");
          } catch {
            // Ignore.
          }
          finish(1000);
          onSessionClosed?.();
        }
      } else if (frame.type === "notes") {
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          try {
            socket.close(1000, "notes");
          } catch {
            // Ignore.
          }
          finish(1000);
          onNotes(frame.notes);
        }
      } else if (frame.type === "revoked") {
        try {
          socket.close(4001, String(frame.reason || "revoked"));
        } catch {
          // Ignore.
        }
        finish(4001);
      }
    });

    socket.addEventListener("close", (event) => finish(Number(event?.code || 0)));
    socket.addEventListener("error", () => finish(1006));
  });
}

const PHONE_DRIVEN_SESSION_TTL_MS = 10 * 60_000;
const PHONE_DRIVEN_GLOBAL_TTL_MS = 2 * 60_000;

/** Returns true if this session (or a brand-new turn) was recently dispatched from the Jynx app. */
export function isRecentlyPhoneDriven(sessionId = "", now = Date.now()) {
  try {
    const file = join(stateDir(), "phone-driven.json");
    if (!existsSync(file)) return false;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return false;
    if (sessionId && parsed.sessions && typeof parsed.sessions[sessionId] === "number") {
      const age = now - parsed.sessions[sessionId];
      if (age >= 0 && age <= PHONE_DRIVEN_SESSION_TTL_MS) return true;
    }
    if (typeof parsed.last_dispatch_at === "number") {
      const globalAge = now - parsed.last_dispatch_at;
      if (globalAge >= 0 && globalAge <= PHONE_DRIVEN_GLOBAL_TTL_MS) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function isLive(cfgOverride = null) {
  const cfg = cfgOverride ?? config();
  const cached = readPresenceCache(cfg.url);
  if (cached) return cached.phone_live === true;
  const pres = await call("presence", {}, 4_000, "", cfg);
  writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true, "hook-http");
  return pres.phone_live === true;
}

async function isConnected(cfgOverride = null) {
  const cfg = cfgOverride ?? config();
  const cached = readPresenceCache(cfg.url);
  if (cached) return cached.phone_live === true || cached.phone_connected === true;
  const pres = await call("presence", {}, 4_000, "", cfg);
  writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true, "hook-http");
  return pres.phone_live === true || pres.phone_connected === true;
}

function writeOut(fd, text) {
  writeSync(fd, text);
}

function decide(behavior, message) {
  const decision = behavior === "allow" ? { behavior } : { behavior, message, interrupt: false };
  writeOut(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } }));
}

/** Persistent user-approved safe command rules across sessions (~/.jynx/allowlist.json). */
function globalAllowlistPath() {
  return join(stateDir(), "allowlist.json");
}

export function globalAllowedRules() {
  try {
    const list = JSON.parse(readFileSync(globalAllowlistPath(), "utf8"));
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

export function rememberGlobalAllowed(rule) {
  const existing = globalAllowedRules();
  if (!existing.includes(rule)) {
    existing.push(rule);
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(globalAllowlistPath(), JSON.stringify(existing, null, 2), { mode: 0o600 });
  }
}

/** What you said "always allow" to, by Claude Code session. Kept on this computer only. */
function allowedPath() {
  return join(stateDir(), "allowed.json");
}

function allowedRules(sessionId) {
  try {
    return JSON.parse(readFileSync(allowedPath(), "utf8"))[sessionId]?.rules ?? [];
  } catch {
    return [];
  }
}

function rememberAllowed(sessionId, rule) {
  let all = {};
  try {
    all = JSON.parse(readFileSync(allowedPath(), "utf8"));
  } catch {
    // None yet.
  }
  // Sessions not touched for a week are forgotten.
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const id of Object.keys(all)) if ((all[id].at ?? 0) < weekAgo) delete all[id];
  const mine = all[sessionId] ?? { rules: [] };
  if (!mine.rules.includes(rule)) mine.rules.push(rule);
  mine.at = Date.now();
  all[sessionId] = mine;
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(allowedPath(), JSON.stringify(all), { mode: 0o600 });
}

function namePath(sessionId) {
  return join(stateDir(), `name-${sessionId.replace(/[^a-zA-Z0-9-]/g, "")}.txt`);
}

/**
 * Claude Code retitles a session as it goes, and Jynx knows a session by its
 * name. When the name has changed since this session last spoke, the status
 * left under the old name is cleared, so it doesn't sit there as "working".
 */
async function forgetOldName(event, session, harnessOrCfg = event?.harness) {
  const sessionId = String(event.session_id ?? "");
  if (!sessionId) return "";
  let before = null;
  try {
    before = readFileSync(namePath(sessionId), "utf8").trim();
  } catch {
    // First time this session is seen.
  }
  if (before === session) return "";
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(namePath(sessionId), session, { mode: 0o600 });
  if (before) {
    let cfg = harnessOrCfg && typeof harnessOrCfg === "object" ? harnessOrCfg : null;
    if (!cfg) {
      const h = typeof harnessOrCfg === "string" ? harnessOrCfg : event?.harness;
      try {
        cfg = config(h);
      } catch {
        cfg = null;
      }
    }
    if (cfg) await call("status", { doing: "", session: before }, 4_000, sessionId, cfg).catch(() => {});
  }
  return before || "";
}

function guardPath(sessionId) {
  return join(stateDir(), `stop-${sessionId.replace(/[^a-zA-Z0-9-]/g, "")}.json`);
}

function cleanStatusLabel(raw, maxLen = 72) {
  let s = String(raw ?? "")
    .replace(/[`*_#>\r\n\t]+/g, " ")
    .replace(/\u2014/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen);
    const space = cut.lastIndexOf(" ");
    s = (space > maxLen * 0.5 ? cut.slice(0, space) : cut).trim();
  }
  return s;
}

const READ_ONLY_SHELL_RE =
  /^\s*(?:cd\s+[^&;]+\s*&&\s*)?(?:ls|pwd|echo|cat|head|tail|wc|which|type|stat|file|git\s+(?:status|log|diff|branch|show|rev-parse)|rg|grep|ag|fd|find|tree)\b/i;

/**
 * Classifies a harness tool invocation into a concise, human-friendly status label,
 * semantic phase, priority tier ("high" | "medium" | "low"), and optional progress/step.
 * Returns null for noise tools or direct Jynx MCP calls.
 */
export function classifyToolActivity(toolName, input = {}, _harness = "claude") {
  const name = String(toolName ?? "").trim();
  if (!name) return null;
  const low = name.toLowerCase();

  // Never emit status updates for Jynx's own MCP calls or interactive question tools.
  if (low.startsWith("mcp__jynx__") || isInteractiveQuestionTool(name)) return null;
  if (low === "call_mcp_tool") {
    const srv = String(input.ServerName ?? input.serverName ?? input.server ?? "").toLowerCase();
    if (srv === "jynx") return null;
  }
  if (/^(?:ls|toolsearch|list_resources|read_resource|manage_task|manage_subagents)$/i.test(name)) {
    return null;
  }

  // Explicit harness status tools (Antigravity update_focus / update_steps, Claude TodoWrite / TaskUpdate).
  if (low === "update_focus") {
    const focus = cleanStatusLabel(input.focus);
    return focus ? { doing: focus, phase: "explicit", priority: "high" } : null;
  }
  if (low === "update_steps" && Array.isArray(input.steps) && input.steps.length > 0) {
    const steps = input.steps.filter((s) => s && typeof s.title === "string" && s.title.trim());
    if (steps.length === 0) return null;
    const total = steps.length;
    const done = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
    const active = steps.find((s) => s.status === "in_progress") || steps.find((s) => s.status === "pending");
    if (!active) return null;
    const stepNum = Math.min(total, done + 1);
    return {
      doing: cleanStatusLabel(active.title),
      phase: "explicit",
      priority: "high",
      progress: total > 0 ? Math.max(0, Math.min(1, done / total)) : undefined,
      step: `Step ${stepNum} of ${total}`,
    };
  }
  if (low === "todowrite" && Array.isArray(input.todos) && input.todos.length > 0) {
    const todos = input.todos.filter((t) => t && (t.activeForm || t.content));
    if (todos.length === 0) return null;
    const total = todos.length;
    const done = todos.filter((t) => t.status === "completed").length;
    const active = todos.find((t) => t.status === "in_progress");
    if (!active) return null;
    const stepNum = Math.min(total, done + 1);
    return {
      doing: cleanStatusLabel(active.activeForm || active.content),
      phase: "explicit",
      priority: "high",
      progress: total > 0 ? Math.max(0, Math.min(1, done / total)) : undefined,
      step: `Step ${stepNum} of ${total}`,
    };
  }
  if (low === "taskupdate" || low === "taskcreate") {
    const status = String(input.status ?? "").toLowerCase();
    if (low === "taskupdate" && status && status !== "in_progress") return null;
    const label = cleanStatusLabel(input.activeForm || input.subject || input.description);
    if (!label) return null;
    return { doing: label, phase: "explicit", priority: low === "taskupdate" ? "high" : "medium" };
  }

  // Shell / terminal commands across all harnesses.
  if (name === "Bash" || low === "run_command" || low === "run_shell_command") {
    const cmd = String(input.command ?? input.CommandLine ?? "").trim();
    const summary = cleanStatusLabel(input.toolSummary ?? input.description ?? "");
    if (/xcodebuild\b.*\btest\b/i.test(cmd)) {
      return { doing: summary || "Running iOS tests", phase: "test", priority: "high" };
    }
    if (/xcodebuild/i.test(cmd)) {
      return { doing: summary || "Building the iOS app", phase: "build", priority: "high" };
    }
    if (/\b(wrangler\s+deploy|vercel(\s+deploy|\s+--prod)?|fly\s+deploy|firebase\s+deploy|netlify\s+deploy|terraform\s+apply|kubectl\s+apply)\b/i.test(cmd)) {
      return { doing: summary || "Deploying changes", phase: "deploy", priority: "high" };
    }
    if (/\b(test|pytest|vitest|jest|preflight|swift\s+test|cargo\s+test|go\s+test|node\s+--test)\b/i.test(cmd)) {
      return { doing: summary || "Running tests", phase: "test", priority: "high" };
    }
    if (/\b(swift\s+build|cargo\s+build|go\s+build|npm\s+run\s+build|pnpm\s+(?:run\s+)?build|yarn\s+build|vite\s+build|next\s+build|tsc\b|gradle|mvn)\b/i.test(cmd)) {
      return { doing: summary || "Building the project", phase: "build", priority: "high" };
    }
    if (/\b(git\s+(?:push|commit|merge|rebase|cherry-pick)|gh\s+pr\s+(?:create|merge|edit))\b/i.test(cmd)) {
      return { doing: summary || "Updating git and PR", phase: "git", priority: "high" };
    }
    if (/\b(npm\s+(?:install|ci)|pnpm\s+install|yarn\s+install|brew\s+install|pip\s+install|pod\s+install|cargo\s+add)\b/i.test(cmd)) {
      return { doing: summary || "Installing dependencies", phase: "install", priority: "high" };
    }
    if (READ_ONLY_SHELL_RE.test(cmd)) {
      return { doing: summary || "Inspecting the workspace", phase: "explore", priority: "low" };
    }
    return { doing: summary || "Running a terminal command", phase: "command", priority: "medium" };
  }

  // Subagents & browser delegation.
  if (/^(?:agent|task|invoke_subagent|run_workflow)$/i.test(name)) {
    const typeName = String(input.TypeName ?? input.subagent_type ?? "").toLowerCase();
    if (typeName === "browser") return { doing: "Browsing the web", phase: "subagent", priority: "high" };
    const role = cleanStatusLabel(input.Role ?? input.description ?? input.Description ?? "");
    return { doing: role || "Running a subagent", phase: "subagent", priority: "high" };
  }

  // File edits & writes.
  if (/^(?:edit|write|notebookedit|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|replace)$/i.test(name)) {
    const rawPath = String(input.file_path ?? input.Path ?? input.TargetFile ?? input.path ?? "").trim();
    const file = rawPath ? basename(rawPath) : null;
    return { doing: file ? `Editing ${file}` : "Editing files", phase: "edit", priority: "medium" };
  }

  // Web search & fetch.
  if (/^(?:websearch|webfetch|search_web|google_web_search|web_fetch)$/i.test(name)) {
    return {
      doing: /fetch/i.test(name) ? "Reading web docs" : "Searching the web",
      phase: "research",
      priority: "medium",
    };
  }

  // Codebase reads & searches (low priority, collapsed so rapid reads never spam Jynx).
  if (/^(?:read|grep|glob|read_file|read_many_files|grep_search|find_by_name|list_dir|list_directory|search_file_content|view_file)$/i.test(name)) {
    return { doing: "Exploring the codebase", phase: "explore", priority: "low" };
  }

  return null;
}

function describeToolActivity(toolName, input = {}) {
  return classifyToolActivity(toolName, input)?.doing ?? null;
}

/**
 * Smart rate-limiter and phase-transition filter for harness status updates.
 * Prevents rapid-fire tool bursts from spamming Jynx while letting meaningful
 * milestones (builds, tests, deploys, explicit focus/step updates) through promptly.
 */
export function evaluateSmartStatusUpdate(prevState, candidate, now = Date.now()) {
  const prev = prevState && typeof prevState === "object" ? prevState : {};
  if (!candidate || !candidate.doing) {
    return { send: false, nextState: prev };
  }

  const prevAt = Number(prev.at ?? 0);
  const elapsed = prevAt > 0 ? Math.max(0, now - prevAt) : Infinity;
  const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const sameText = Boolean(prev.text) && norm(prev.text) === norm(candidate.doing);
  const phaseChanged = Boolean(prev.phase) && prev.phase !== candidate.phase;
  const stepChanged =
    (Boolean(candidate.step) && candidate.step !== prev.step) ||
    (typeof candidate.progress === "number" &&
      typeof prev.progress === "number" &&
      Math.abs(candidate.progress - prev.progress) >= 0.05);

  // Deduplicate identical labels unless we need a 90s heartbeat.
  if (sameText && !stepChanged) {
    if (elapsed < 90_000) return { send: false, nextState: prev };
  } else if (candidate.phase === "explicit") {
    // Explicit harness status updates (update_focus, update_steps, TodoWrite, TaskUpdate) always mirror immediately.
  } else if (prev.phase === "explicit" && elapsed < 60_000) {
    // Keep the harness's explicit focus/step label visible instead of overwriting it with generic tool noise.
    return { send: false, nextState: prev };
  } else if (candidate.priority === "high") {
    const minInterval = phaseChanged || stepChanged ? 3_000 : 6_000;
    if (elapsed < minInterval) return { send: false, nextState: prev };
  } else if (candidate.priority === "medium") {
    const minInterval = phaseChanged ? 6_000 : 12_000;
    if (elapsed < minInterval) return { send: false, nextState: prev };
  } else {
    // Low-priority (explore/read): never overwrite a recent high/medium milestone, and throttle heavily.
    if ((prev.priority === "high" || prev.priority === "medium") && elapsed < 20_000) {
      return { send: false, nextState: prev };
    }
    if (elapsed < 25_000) return { send: false, nextState: prev };
  }

  const nextState = {
    text: candidate.doing,
    phase: candidate.phase,
    priority: candidate.priority,
    at: now,
    ...(candidate.step ? { step: candidate.step } : {}),
    ...(typeof candidate.progress === "number" ? { progress: candidate.progress } : {}),
  };
  return { send: true, payload: candidate, nextState };
}

/** Formats a PreToolUse stop/deny response for the invoking harness (Claude Code, Antigravity, Grok Build / Cursor, Gemini CLI). */
export function formatPreToolDeny(harness = "claude", reason = "The user said stop by voice, through Jynx. Stop what you are doing now, say briefly where you got to, and wait for them.") {
  if (harness === "grok-build") {
    return { permission: "deny", userMessage: reason, agentMessage: reason };
  }
  if (harness === "gemini" || harness === "antigravity") {
    return { decision: "deny", reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Normalizes hook event names and payloads from Claude Code, Antigravity, OpenAI Codex CLI (`notify` JSON arg),
 * Grok Build / Cursor (`hooks.json`), and Gemini CLI (`BeforeAgent` / `BeforeTool` / `AfterAgent`)
 * into a single canonical event shape so every harness gets guardrails, diff digests, and checkpoints.
 */
export function normalizeHookInvocation(rawEventName, rawEvent = {}, extraArg = "") {
  let source = rawEvent && typeof rawEvent === "object" ? rawEvent : {};
  if (Object.keys(source).length === 0 && typeof extraArg === "string" && extraArg.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(extraArg);
      if (parsed && typeof parsed === "object") source = parsed;
    } catch {
      // Ignore invalid CLI JSON arg.
    }
  }

  let harness = "claude";
  if (
    rawEventName === "AntigravityPreInvocation" ||
    rawEventName === "AntigravityPreTool" ||
    rawEventName === "AntigravityAskQuestion" ||
    typeof source.rootConversationId === "string" ||
    typeof source.conversationId === "string" ||
    Array.isArray(source.workspacePaths)
  ) {
    harness = "antigravity";
  } else if (
    rawEventName === "CodexNotify" ||
    source.type === "agent-turn-complete" ||
    typeof source["thread-id"] === "string" ||
    typeof source["last-assistant-message"] === "string"
  ) {
    harness = "codex";
  } else if (
    rawEventName === "beforeShellExecution" ||
    rawEventName === "beforeSubmitPrompt" ||
    rawEventName === "afterFileEdit" ||
    rawEventName === "beforeReadFile" ||
    typeof source.conversation_id === "string" ||
    Array.isArray(source.workspace_roots)
  ) {
    harness = "grok-build";
  } else if (
    ["BeforeTool", "AfterTool", "BeforeAgent", "AfterAgent"].includes(rawEventName) ||
    source.prompt_response !== undefined ||
    ["BeforeTool", "AfterTool", "BeforeAgent", "AfterAgent"].includes(source.hook_event_name)
  ) {
    harness = "gemini";
  }

  const HARNESS_LABELS = {
    claude: "Claude Code",
    antigravity: "Antigravity",
    codex: "Codex",
    "grok-build": "Grok Build",
    gemini: "Gemini CLI",
  };

  let eventName = rawEventName;
  if (rawEventName === "AntigravityPreInvocation") {
    eventName = "UserPromptSubmit";
  } else if (rawEventName === "AntigravityPreTool") {
    eventName = "PreToolUse";
  } else if (rawEventName === "AntigravityAskQuestion" || rawEventName === "AskQuestion") {
    eventName = "AskQuestion";
  } else if (harness === "codex" && (source.type === "agent-turn-complete" || rawEventName === "CodexNotify")) {
    eventName = "Stop";
  } else if (
    rawEventName === "BeforeTool" ||
    rawEventName === "beforeShellExecution" ||
    rawEventName === "afterFileEdit" ||
    rawEventName === "beforeReadFile"
  ) {
    eventName = "PreToolUse";
  } else if (rawEventName === "AfterTool" || rawEventName === "PostToolUse") {
    eventName = "PostToolUse";
  } else if (rawEventName === "PostToolUseFailure" || rawEventName === "StopFailure") {
    eventName = rawEventName;
  } else if (rawEventName === "BeforeAgent" || rawEventName === "beforeSubmitPrompt") {
    eventName = "UserPromptSubmit";
  } else if (rawEventName === "AfterAgent" || rawEventName === "stop") {
    eventName = "Stop";
  }

  const cwd =
    source.cwd ||
    (Array.isArray(source.workspacePaths) && source.workspacePaths[0] ? String(source.workspacePaths[0]) : undefined) ||
    (Array.isArray(source.workspace_roots) && source.workspace_roots[0] ? String(source.workspace_roots[0]) : undefined);
  const session_id = String(
    source.session_id ||
      source.rootConversationId ||
      source.conversationId ||
      source["thread-id"] ||
      source.conversation_id ||
      source.generation_id ||
      "",
  );
  const prompt =
    source.prompt ??
    source.lastUserInput ??
    (Array.isArray(source["input-messages"]) ? source["input-messages"].map(String).join(" ").trim() : undefined);
  const last_assistant_message =
    source.last_assistant_message ??
    source["last-assistant-message"] ??
    source.prompt_response ??
    source.response ??
    undefined;

  const agToolCall = source.toolCall || source.tool_call || null;
  const agRawName = String(agToolCall?.name || source.toolName || "").trim();
  const agRawArgs = (agToolCall?.args || source.toolInput || {}) && typeof (agToolCall?.args || source.toolInput) === "object"
    ? (agToolCall?.args || source.toolInput)
    : {};

  let tool_name = source.tool_name;
  let tool_input = source.tool_input && typeof source.tool_input === "object" ? source.tool_input : undefined;
  if (!tool_name && harness === "antigravity" && agRawName) {
    if (agRawName === "run_command") {
      tool_name = "Bash";
      tool_input = {
        command: String(agRawArgs.CommandLine ?? agRawArgs.command ?? ""),
        ...(agRawArgs.toolSummary ? { toolSummary: String(agRawArgs.toolSummary) } : {}),
      };
    } else if (/^(?:edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file)$/i.test(agRawName)) {
      tool_name = "Edit";
      tool_input = { file_path: String(agRawArgs.Path ?? agRawArgs.TargetFile ?? agRawArgs.file_path ?? "") };
    } else {
      tool_name = agRawName;
      tool_input = agRawArgs;
    }
  }
  if (harness === "gemini" && tool_name) {
    if (tool_name === "run_shell_command") {
      tool_name = "Bash";
    } else if (tool_name === "replace" || tool_name === "write_file") {
      tool_name = "Edit";
    } else if (tool_name === "google_web_search") {
      tool_name = "WebSearch";
    } else if (tool_name === "web_fetch") {
      tool_name = "WebFetch";
    }
  }
  if (!tool_name && rawEventName === "beforeReadFile") {
    tool_name = "Read";
    tool_input = typeof source.file_path === "string" ? { file_path: source.file_path } : {};
  }
  if (!tool_name) {
    tool_name = typeof source.command === "string" ? "Bash" : typeof source.file_path === "string" ? "Edit" : undefined;
  }
  if (!tool_input) {
    tool_input =
      typeof source.command === "string"
        ? { command: source.command }
        : typeof source.file_path === "string"
          ? { file_path: source.file_path }
          : undefined;
  }

  return {
    eventName,
    harness,
    harnessLabel: HARNESS_LABELS[harness] || "Your agent",
    event: {
      ...source,
      ...(cwd ? { cwd } : {}),
      ...(session_id ? { session_id } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(last_assistant_message !== undefined ? { last_assistant_message } : {}),
      ...(tool_name ? { tool_name } : {}),
      ...(tool_input ? { tool_input } : {}),
      harness,
      harness_label: HARNESS_LABELS[harness] || "Your agent",
    },
  };
}

/** True when a mid-flight steering note asks to stop, abort, or immediately redirect the current tool call. */
export function isStopOrRedirectSteer(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return false;
  return (
    /^(?:stop|abort|cancel|halt|wait|hold on|don'?t do that|do not do that|never mind|scratch that|switch to|instead\b|\[STOP\])/i.test(clean) ||
    /\b(?:stop (?:doing that|everything|now|right now|editing|running|that)|abort (?:this|that|now)|cancel (?:this|that|now)|do not (?:run|edit|touch|commit|push)|don'?t (?:run|edit|touch|commit|push))\b/i.test(
      clean,
    )
  );
}

/**
 * Formats mid-flight steering output for Claude Code (`PreToolUse` / `PostToolUse`),
 * Gemini CLI (`BeforeTool` / `AfterTool`), Cursor / Grok Build, or Antigravity.
 */
export function formatSteerHookOutput({ harness = "claude", hookEventName = "PostToolUse", texts = [], isStopRedirect = false } = {}) {
  const joined = (Array.isArray(texts) ? texts : [texts])
    .map((t) => String(t ?? "").trim())
    .filter(Boolean)
    .join(" ");
  if (!joined) return null;
  const message = `Mid-flight steering from user via Jynx: ${joined}`;
  const isPreTool = hookEventName === "PreToolUse" || hookEventName === "BeforeTool";

  if (harness === "gemini") {
    const geminiEvent = isPreTool ? "BeforeTool" : "AfterTool";
    if (isPreTool && isStopRedirect) {
      return {
        decision: "deny",
        reason: `${message} Stop the pending tool call and follow this redirect immediately.`,
        hookSpecificOutput: {
          hookEventName: geminiEvent,
          additionalContext: message,
        },
        systemMessage: message,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: geminiEvent,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  if (harness === "grok-build") {
    if (isPreTool && isStopRedirect) {
      return {
        permission: "deny",
        userMessage: message,
        agentMessage: `${message} Stop the pending tool call and follow this redirect immediately.`,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  if (harness === "antigravity") {
    if (isPreTool && isStopRedirect) {
      return {
        decision: "deny",
        reason: `${message} Stop the pending tool call and follow this redirect immediately.`,
        systemMessage: message,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  // Claude Code (default)
  if (isPreTool && isStopRedirect) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${message} Stop the pending tool call and follow this redirect immediately.`,
      },
      systemMessage: message,
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: isPreTool ? "PreToolUse" : "PostToolUse",
      additionalContext: message,
    },
    systemMessage: message,
  };
}

/** Fetches pending mid-flight steering notes (`priority=steer&peek=1`) via the fast hook REST endpoint. */
export async function fetchPendingSteerNotes(cfg, { session = "", sessionId = "", fetchImpl = globalThis.fetch } = {}) {
  if (!cfg?.url || !cfg?.key || typeof fetchImpl !== "function") return [];
  let origin;
  try {
    origin = new URL(cfg.url).origin;
  } catch {
    return [];
  }
  const params = new URLSearchParams();
  if (session) params.set("session", String(session));
  if (sessionId) params.set("session_id", String(sessionId));
  params.set("priority", "steer");
  params.set("peek", "1");
  try {
    const res = await fetchImpl(`${origin}/v1/agent/notes?${params.toString()}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return [];
    const body = await res.json();
    const rawList = Array.isArray(body?.notes)
      ? body.notes
      : Array.isArray(body?.user_said)
        ? body.user_said
        : Array.isArray(body)
          ? body
          : [];
    // Strictly keep only steering notes; leave priority: "queue" notes untouched until Stop -> Listen.
    return rawList.filter((n) => n && typeof n === "object" && n.priority !== "queue");
  } catch {
    return [];
  }
}

/** Acknowledges delivered steering note IDs via `POST /v1/agent/notes/ack`. */
export async function ackSteerNotes(cfg, ids, { session = "", sessionId = "", fetchImpl = globalThis.fetch } = {}) {
  const cleanIds = (Array.isArray(ids) ? ids : []).map((x) => String(x || "").trim()).filter(Boolean);
  if (cleanIds.length === 0 || !cfg?.url || !cfg?.key || typeof fetchImpl !== "function") return false;
  let origin;
  try {
    origin = new URL(cfg.url).origin;
  } catch {
    return false;
  }
  try {
    const res = await fetchImpl(`${origin}/v1/agent/notes/ack`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ids: cleanIds,
        ...(session ? { session: String(session) } : {}),
        ...(sessionId ? { session_id: String(sessionId) } : {}),
      }),
      signal: AbortSignal.timeout(2_500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Fetches/pops pending mid-flight steering notes (remote REST + local `said-<hash>.json`),
 * decrypts any `JYNX_E2EE_V1:` payloads locally, emits the harness hook output, and immediately acks.
 * Returns `{ delivered: boolean, isStopRedirect: boolean, ackedIds: string[] }`.
 */
async function deliverSteeringNotes(
  event,
  { cfg, session, sessionId, hookEventName, pendingSteerCount = 0, fetchImpl = globalThis.fetch } = {},
) {
  const key = stateKey(sessionId, session);
  const localSteers = takeSteerSaid(key);
  const remoteSteers =
    pendingSteerCount > 0 || localSteers.length > 0
      ? await fetchPendingSteerNotes(cfg, { session, sessionId, fetchImpl })
      : [];

  const seenIds = new Set();
  const combined = [];
  for (const item of [...localSteers, ...remoteSteers]) {
    if (!item || typeof item !== "object") continue;
    if (item.priority === "queue") continue;
    const id = item.id ? String(item.id) : "";
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    combined.push(item);
  }
  if (combined.length === 0) return { delivered: false, isStopRedirect: false, ackedIds: [] };

  const texts = [];
  const seenTexts = new Set();
  const ackIds = [];
  for (const note of combined) {
    const rawText = String(note.text ?? "").trim();
    if (!rawText) continue;
    let plain = rawText;
    if (rawText.startsWith("JYNX_E2EE_V1:")) {
      const decrypted = decryptFromPhone(rawText, cfg?.e2eePrivateKey);
      if (decrypted === null || !decrypted.trim()) continue;
      plain = decrypted.trim();
    }
    if (note.id) ackIds.push(String(note.id));
    if (!seenTexts.has(plain)) {
      seenTexts.add(plain);
      texts.push(plain);
    }
  }

  if (texts.length === 0) return { delivered: false, isStopRedirect: false, ackedIds: [] };
  const isStopRedirect = texts.some((t) => isStopOrRedirectSteer(t));
  const output = formatSteerHookOutput({
    harness: event.harness || "claude",
    hookEventName,
    texts,
    isStopRedirect,
  });
  if (!output) return { delivered: false, isStopRedirect: false, ackedIds: [] };

  writeOut(1, JSON.stringify(output));
  if (ackIds.length > 0) {
    await ackSteerNotes(cfg, ackIds, { session, sessionId, fetchImpl });
  }
  return { delivered: true, isStopRedirect, ackedIds: ackIds };
}

/**
 * Runs before every tool. If you said "Jynx, stop" to this session, the tool
 * is refused and Claude Code is told to stop. Also delivers any mid-flight
 * steering (`priority: "steer"`), tracks rolling tool calls for stuck retry
 * loops / high-burn turns, and pushes throttled live status updates.
 */
async function guard(event, getSession = () => sessionName(event)) {
  if (isInteractiveQuestionTool(event.tool_name)) return;
  const sessionId = String(event.session_id ?? "");
  if (!sessionId) return;
  let cfg = null;
  try {
    cfg = config(event.harness);
  } catch {
    return;
  }
  let stopped = null;
  let phoneLive = false;
  let phoneConnected = false;
  let pendingSteerCount = 0;
  let statusAt = 0;
  let statusState = null;
  let watchdog = null;
  let cachedAt = 0;
  let prevGuardRaw = null;
  const now = Date.now();
  const localPresence = readPresenceCache(cfg.url, now);
  try {
    prevGuardRaw = readFileSync(guardPath(sessionId), "utf8");
    const cached = JSON.parse(prevGuardRaw);
    statusAt = Number(cached.statusAt ?? 0);
    statusState = cached.statusState && typeof cached.statusState === "object"
      ? cached.statusState
      : statusAt > 0
        ? { at: statusAt }
        : null;
    watchdog = cached.watchdog ?? null;
    cachedAt = Number(cached.at ?? 0);
    pendingSteerCount = Number(cached.pendingSteerCount ?? 0);
    const prevStopped = cached.stopped === true;
    const prevLive = localPresence && localPresence.at > cachedAt ? localPresence.phone_live : cached.phoneLive === true;
    const prevConnected =
      localPresence && localPresence.at > cachedAt
        ? localPresence.phone_connected
        : cached.phoneConnected === true || prevLive;
    const ttl = prevLive || prevConnected || prevStopped ? GUARD_ONLINE_TTL_MS : GUARD_OFFLINE_TTL_MS;
    if (now - cachedAt < ttl) {
      stopped = prevStopped;
      phoneLive = prevLive;
      phoneConnected = prevConnected;
    }
  } catch {
    // Not asked yet.
  }
  if (stopped === null) {
    try {
      const pres = await call("presence", { session: getSession() }, 2_500, sessionId, cfg);
      stopped = pres.stopped === true;
      phoneLive = pres.phone_live === true;
      phoneConnected = pres.phone_connected === true || phoneLive;
      pendingSteerCount = Number(pres.pending_steer_count ?? 0);
      writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-guard");
    } catch {
      stopped = false;
      phoneLive = localPresence?.phone_live === true;
      phoneConnected = localPresence?.phone_connected === true || phoneLive;
    }
    cachedAt = Date.now();
  }
  const saveGuardState = (nextWatchdog, nextStatusState = statusState, nextSteerCount = pendingSteerCount) => {
    try {
      const nextAt = Number(nextStatusState?.at ?? statusAt ?? 0);
      const serialized = JSON.stringify({
        at: cachedAt,
        stopped,
        phoneLive,
        phoneConnected,
        pendingSteerCount: nextSteerCount,
        statusAt: nextAt,
        statusState: nextStatusState,
        watchdog: nextWatchdog,
      });
      if (serialized === prevGuardRaw) return;
      mkdirSync(stateDir(), { recursive: true });
      writeFileSync(guardPath(sessionId), serialized, { mode: 0o600 });
    } catch {
      // Ignore cache write errors.
    }
  };
  if (!stopped) {
    const { nextState, alert } = evaluateWatchdog(watchdog, {
      toolName: event.tool_name,
      input: event.tool_input,
      session: getSession,
    });
    let nextStatusState = statusState;
    if (alert && phoneLive && !atKeyboard()) {
      await call(
        "tell",
        { spoken: alert.spoken, text: alert.text, level: alert.level, needs_user: true, session: getSession() },
        4_000,
        sessionId,
        cfg,
      ).catch(() => {});
    }
    if (phoneLive || phoneConnected) {
      const candidate = classifyToolActivity(event.tool_name, event.tool_input, event.harness);
      const decision = evaluateSmartStatusUpdate(statusState, candidate, Date.now());
      if (decision.send && decision.payload) {
        const statusArgs = {
          doing: decision.payload.doing,
          session: getSession(),
          ...(typeof decision.payload.progress === "number" ? { progress: decision.payload.progress } : {}),
          ...(decision.payload.step ? { step: decision.payload.step } : {}),
        };
        const statusRes = await call("status", statusArgs, 2_000, sessionId, cfg).catch(() => null);
        if (statusRes && Number(statusRes.pending_steer_count || 0) > 0) {
          pendingSteerCount = Number(statusRes.pending_steer_count);
        }
        nextStatusState = decision.nextState;
      }
    }
    const steerKey = stateKey(sessionId, pendingSteerCount > 0 ? getSession() : "");
    const fallbackSteerKey = sessionId ? stateKey(sessionId, "") : "";
    const hasLocalSteer =
      hasLocalSteerSaid(steerKey) ||
      (fallbackSteerKey && fallbackSteerKey !== steerKey ? hasLocalSteerSaid(fallbackSteerKey) : false);
    if (pendingSteerCount > 0 || hasLocalSteer) {
      const sessionLabel = getSession();
      const steerRes = await deliverSteeringNotes(event, {
        cfg,
        session: sessionLabel,
        sessionId,
        hookEventName: "PreToolUse",
        pendingSteerCount,
      });
      if (steerRes.delivered) {
        pendingSteerCount = 0;
        saveGuardState(nextState, nextStatusState, 0);
        return;
      }
    }
    saveGuardState(nextState, nextStatusState, pendingSteerCount);
    if (event.harness === "antigravity" && event.tool_name === "Edit") {
      const targetPath = String(event.tool_input?.file_path ?? "");
      const allowedRoots = [
        ...(Array.isArray(event.workspacePaths) ? event.workspacePaths : []),
        ...(event.cwd ? [event.cwd] : []),
        ...(event.artifactDirectoryPath ? [event.artifactDirectoryPath] : []),
      ].filter(Boolean);
      if (targetPath && allowedRoots.length > 0 && allowedRoots.every((root) => isOutsideWorkspace(targetPath, root))) {
        await handleAntigravityWorkspaceWriteGuard(event, {
          targetPath,
          cfg,
          session: getSession(),
          sessionId,
          phoneLive,
          phoneConnected,
        });
      }
    }
    return;
  }
  saveGuardState(watchdog);
  writeOut(1, JSON.stringify(formatPreToolDeny(event.harness)));
}

/**
 * Runs after a tool completes (`PostToolUse` on Claude Code, `AfterTool` on Gemini CLI).
 * Checks for pending mid-flight steering (`priority: "steer"`) and injects it into the active
 * turn without disturbing `priority: "queue"` notes waiting for Stop -> Listen.
 */
async function postToolUse(event, getSession = () => sessionName(event)) {
  const sessionId = String(event.session_id ?? "");
  let cfg = null;
  try {
    cfg = config(event.harness);
  } catch {
    return;
  }
  const key = sessionId ? stateKey(sessionId, "") : stateKey("", getSession());
  const localSteer = hasLocalSteerSaid(key);
  let pendingSteerCount = 0;
  let guardCached = null;
  const now = Date.now();
  const localPresence = readPresenceCache(cfg.url, now);

  if (sessionId) {
    try {
      guardCached = JSON.parse(readFileSync(guardPath(sessionId), "utf8"));
      pendingSteerCount = Number(guardCached?.pendingSteerCount ?? 0);
    } catch {
      guardCached = null;
    }
  }

  if (pendingSteerCount === 0 && !localSteer) {
    // Fast offline path: skip network and sessions.json when presence cache explicitly shows phone disconnected and no local steers.
    if (localPresence && !localPresence.phone_live && !localPresence.phone_connected) {
      return;
    }
    const guardAge = guardCached?.at ? now - Number(guardCached.at) : Infinity;
    if (!guardCached || guardAge >= 3_000) {
      try {
        const pres = await call("presence", { session: getSession() }, 2_500, sessionId, cfg);
        pendingSteerCount = Number(pres.pending_steer_count ?? 0);
        writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true || pres.phone_live === true, "hook-post-tool");
        if (sessionId && guardCached && typeof guardCached === "object") {
          guardCached.at = Date.now();
          guardCached.phoneLive = pres.phone_live === true;
          guardCached.phoneConnected = pres.phone_connected === true || pres.phone_live === true;
          guardCached.pendingSteerCount = pendingSteerCount;
          mkdirSync(stateDir(), { recursive: true });
          writeFileSync(guardPath(sessionId), JSON.stringify(guardCached), { mode: 0o600 });
        }
      } catch {
        return;
      }
    }
  }

  if (pendingSteerCount > 0 || localSteer) {
    const res = await deliverSteeringNotes(event, {
      cfg,
      session: getSession(),
      sessionId,
      hookEventName: event.harness === "gemini" ? "AfterTool" : "PostToolUse",
      pendingSteerCount,
    });
    if (res.delivered && sessionId && guardCached && typeof guardCached === "object") {
      try {
        guardCached.pendingSteerCount = 0;
        writeFileSync(guardPath(sessionId), JSON.stringify(guardCached), { mode: 0o600 });
      } catch {
        // Non-fatal.
      }
    }
  }
}

/**
 * Handles `PostToolUseFailure` and `StopFailure`: classifies API/quota/overload/auth errors
 * and alerts the user urgently in AirPods when away from the keyboard, while also checking
 * for any pending steering notes.
 */
async function handleToolFailure(event, session, sessionId, project, harnessLabel) {
  let cfg = null;
  try {
    cfg = config(event.harness);
  } catch {
    return;
  }
  const rawError = String(event.error ?? event.tool_error ?? event.message ?? event.stderr ?? "").trim();
  const usageAlert = detectUsageAlert(rawError, project);
  if (usageAlert && !atKeyboard()) {
    try {
      if (await isLive(cfg)) {
        const spoken =
          usageAlert.category === "rate_limit"
            ? `Heads up, ${harnessLabel} hit a rate or usage limit on ${project}. You can switch models or hand this session over in Jynx.`
            : usageAlert.spoken;
        await call(
          "tell",
          {
            spoken: spoken.slice(0, 600),
            text: redactSecrets(rawError).slice(0, 3900),
            tone: "blocked",
            level: "urgent",
            needs_user: true,
            event_category: "failure",
            session,
          },
          5_000,
          sessionId,
          cfg,
        ).catch(() => {});
      }
    } catch {
      // Non-fatal.
    }
  }
  // Surface any pending steering notes even after a tool error.
  if (hasLocalSteerSaid(stateKey(sessionId, session))) {
    await deliverSteeringNotes(event, {
      cfg,
      session,
      sessionId,
      hookEventName: "PostToolUse",
      pendingSteerCount: 0,
    }).catch(() => {});
  }
}

/** Resolves the git repo root (or parent folder) used for "Always allow" out-of-workspace write grants. */
export function resolveWorkspaceWriteScope(targetPath) {
  const raw = String(targetPath ?? "").trim();
  if (!raw) return "";
  const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const resolved = resolve(expanded);
  let probeDir = dirname(resolved);
  while (probeDir && probeDir !== dirname(probeDir) && !existsSync(probeDir)) {
    probeDir = dirname(probeDir);
  }
  if (probeDir && existsSync(probeDir)) {
    try {
      const top = execFileSync("git", ["-C", probeDir, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        timeout: 400,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (top) {
        try {
          return realpathSync(top);
        } catch {
          return resolve(top);
        }
      }
    } catch {
      // Not a git repository: scope to the target file's parent directory.
    }
    try {
      return realpathSync(probeDir);
    } catch {
      return resolve(probeDir);
    }
  }
  return dirname(resolved);
}

/** Allowlist rule key for an out-of-workspace write path, or null for sensitive paths. */
export function workspaceWriteRuleFor(targetPath) {
  const raw = String(targetPath ?? "").trim();
  if (!raw || isSensitivePath(raw)) return null;
  const scope = resolveWorkspaceWriteScope(raw);
  return scope ? `EditPath:${scope}` : null;
}

/** True when an out-of-workspace write path was already granted for this conversation or globally. */
export function isWorkspaceWriteAllowed(targetPath, sessionId = "") {
  const raw = String(targetPath ?? "").trim();
  if (!raw || isSensitivePath(raw)) return false;
  const rules = [...(sessionId ? allowedRules(sessionId) : []), ...globalAllowedRules()];
  for (const rule of rules) {
    if (typeof rule !== "string" || !rule.startsWith("EditPath:")) continue;
    const allowedRoot = rule.slice("EditPath:".length).trim();
    if (!allowedRoot) continue;
    if (!isOutsideWorkspace(raw, allowedRoot)) return true;
  }
  return false;
}

/** Builds a Jynx `ask` payload mirroring Antigravity's out-of-workspace write permission options. */
export function buildWorkspaceWriteAskPayload({
  targetPath,
  scopeRoot = "",
  sensitive = false,
  session = "Antigravity",
  expiresIn = ANSWER_SECONDS,
  waitSeconds = 25,
} = {}) {
  const rawPath = String(targetPath ?? "").trim();
  const safePath = redactSecrets(rawPath);
  const fileName = basename(rawPath) || "a file";
  const resolvedScope = scopeRoot || dirname(rawPath);
  const folderLabel = basename(resolvedScope).replace(/[-_]+/g, " ").trim() || "another folder";
  const choices = sensitive
    ? ["Allow this time", "No"]
    : ["Allow this time", "Always in this chat", "Always allow", "No"];
  const choice_aliases = sensitive
    ? {
        "Allow this time": ["yes", "yeah", "yep", "allow", "allow once", "this time", "once", "go ahead", "approve", "option 1", "one"],
        No: ["no", "nope", "nah", "deny", "block", "skip", "stop", "cancel", "hold off", "option 2", "two"],
      }
    : {
        "Allow this time": ["yes", "yeah", "yep", "allow", "allow once", "just once", "this time", "once", "go ahead", "approve", "option 1", "one"],
        "Always in this chat": ["always in this conversation", "this conversation", "for this session", "for this chat", "conversation", "option 2", "two"],
        "Always allow": ["always", "always allow", "globally", "forever", "every session", "all sessions", "option 3", "three"],
        No: ["no", "nope", "nah", "deny", "block", "skip", "stop", "cancel", "hold off", "option 4", "four"],
      };
  const acks = sensitive
    ? {
        "Allow this time": "Got it, allowing this edit.",
        No: "Okay, blocking that edit.",
        default: "Got it, passing that back.",
      }
    : {
        "Allow this time": "Got it, allowing this edit.",
        "Always in this chat": "Got it, allowing edits there for this conversation.",
        "Always allow": "Got it, always allowing edits to that folder.",
        No: "Okay, blocking that edit.",
        default: "Got it, passing that back.",
      };
  const spoken = sensitive
    ? `Antigravity wants to edit a sensitive file outside the active workspace in ${folderLabel}. Should I allow this time or say no?`
    : `Antigravity wants to edit a file in ${folderLabel}, which is outside the active workspace. Allow this time, always in this chat, always allow, or no?`;
  const optionLines = sensitive
    ? ["1. Allow this time", "2. No (tell the agent what to do instead)"]
    : [
        "1. Allow this time",
        `2. Always in this chat (${redactSecrets(resolvedScope)})`,
        `3. Always allow (${redactSecrets(resolvedScope)})`,
        "4. No (tell the agent what to do instead)",
      ];
  const text = redactSecrets(
    [
      "Allow write access to this path?",
      "",
      `Antigravity wants to edit ${fileName} outside the active workspace:`,
      safePath,
      "",
      ...optionLines,
    ].join("\n"),
  ).slice(0, 3900);
  const terms = [];
  for (const candidate of [folderLabel, fileName]) {
    const clean = String(candidate || "").trim();
    if (clean && clean.length >= 2 && clean.length <= 36 && !terms.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      terms.push(clean);
    }
  }
  return {
    spoken: redactSecrets(spoken).slice(0, 600),
    text,
    context: safePath ? { file_path: safePath.slice(0, 400) } : undefined,
    choices,
    choice_aliases,
    acks,
    ...(sensitive ? { confirm: true } : { recommend: "Allow this time" }),
    reprompt: sensitive
      ? "Say yes, allow this time, or no to block."
      : "Say allow this time, always in this chat, always allow, or no.",
    ...(terms.length > 0 ? { terms } : {}),
    tone: "heads_up",
    listen_seconds: 15,
    pause_seconds: 1.5,
    expires_in: expiresIn,
    wait_seconds: waitSeconds,
    session,
  };
}

/** Parses a Jynx voice or tap answer for an Antigravity out-of-workspace write prompt. */
export function parseWorkspaceWriteDecision(answer, { sensitive = false } = {}) {
  const raw = String(answer ?? "").trim();
  if (!raw) return null;
  const normalized = ` ${raw.toLowerCase().replace(/[\u2019']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
  let cleaned = normalized;
  for (const phrase of DONT_ASK_PHRASES) {
    cleaned = cleaned.replaceAll(` ${phrase} `, " ");
  }
  const hasPhrase = (text, list) => list.some((p) => text.includes(` ${p} `));

  if (
    hasPhrase(cleaned, REFUSALS) ||
    /^option\s*(?:4|four)$/.test(raw.toLowerCase()) ||
    (!sensitive && raw === "4") ||
    (sensitive && (raw === "2" || hasPhrase(cleaned, ["option 2", "option two", "second"])))
  ) {
    const plain = /^(no|nope|nah|deny|block|skip|cancel|stop|4|2|option\s*(?:2|4|two|four)|second)[.!]?$/i.test(raw);
    return { decision: "deny", customReason: plain ? "" : raw };
  }

  if (
    hasPhrase(cleaned, [
      "always in this chat",
      "always in this conversation",
      "always allow in this conversation",
      "always allow in this chat",
      "in this conversation",
      "in this chat",
      "for this conversation",
      "for this chat",
      "for this session",
      "for the rest of the session",
      "option 2",
      "option two",
      "second",
    ]) ||
    (!sensitive && raw === "2")
  ) {
    return { decision: sensitive ? "allow_once" : "allow_conversation" };
  }

  if (
    hasPhrase(cleaned, [
      "always allow",
      "always",
      "globally",
      "forever",
      "every session",
      "all sessions",
      "option 3",
      "option three",
      "third",
    ]) ||
    (!sensitive && raw === "3")
  ) {
    return { decision: sensitive ? "allow_once" : "allow_always" };
  }

  if (
    hasPhrase(cleaned, [
      "allow this time",
      "allow once",
      "just once",
      "this time",
      "once",
      "option 1",
      "option one",
      "first",
    ]) ||
    raw === "1" ||
    answerMeaning(raw) === "yes"
  ) {
    return { decision: "allow_once" };
  }

  return null;
}

async function handleAntigravityWorkspaceWriteGuard(event, { targetPath, cfg, session, sessionId, phoneLive, phoneConnected }) {
  const fileName = basename(targetPath) || "this file";
  const fallbackForceAsk = () => {
    writeOut(
      1,
      JSON.stringify({
        decision: "force_ask",
        reason: `Jynx Workspace Boundary Guard: ${fileName} is outside the active workspace.`,
      }),
    );
  };

  if (isWorkspaceWriteAllowed(targetPath, sessionId)) {
    writeOut(1, JSON.stringify({ decision: "allow" }));
    return;
  }

  const phoneDriven = isRecentlyPhoneDriven(sessionId);
  if (atKeyboard() && !phoneDriven) {
    fallbackForceAsk();
    return;
  }

  const sensitive = isSensitivePath(targetPath, event?.cwd);
  const scopeRoot = resolveWorkspaceWriteScope(targetPath);
  const rule = !sensitive && scopeRoot ? `EditPath:${scopeRoot}` : null;
  const clientId = `agwrite-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  let result = null;
  try {
    if (ws) {
      if (!ws.isConnected()) {
        fallbackForceAsk();
        return;
      }
    } else if (!phoneLive && !phoneConnected) {
      fallbackForceAsk();
      return;
    }

    const deadline = Date.now() + ANSWER_SECONDS * 1000;
    const payload = buildWorkspaceWriteAskPayload({
      targetPath,
      scopeRoot,
      sensitive,
      session,
      expiresIn: ANSWER_SECONDS,
      waitSeconds: ws ? 0 : 25,
    });
    result = await waitForAskResult({
      cfg,
      ws,
      session,
      sessionId,
      payload,
      deadline,
      acceptConnected: true,
    });
  } catch {
    fallbackForceAsk();
    return;
  } finally {
    ws?.close();
  }

  if (!result) {
    fallbackForceAsk();
    return;
  }
  if (result.status === "pending") {
    await call("cancel", { id: result.id }, 4_000, sessionId, cfg).catch(() => {});
    fallbackForceAsk();
    return;
  }
  if (result.status !== "answered") {
    fallbackForceAsk();
    return;
  }

  const parsed = parseWorkspaceWriteDecision(result.answer, { sensitive });
  if (!parsed) {
    fallbackForceAsk();
    return;
  }

  if (parsed.decision === "allow_conversation") {
    if (rule && sessionId) rememberAllowed(sessionId, rule);
    writeOut(1, JSON.stringify({ decision: "allow" }));
    return;
  }
  if (parsed.decision === "allow_always") {
    if (rule) rememberGlobalAllowed(rule);
    writeOut(1, JSON.stringify({ decision: "allow" }));
    return;
  }
  if (parsed.decision === "allow_once") {
    writeOut(1, JSON.stringify({ decision: "allow" }));
    return;
  }
  if (parsed.decision === "deny") {
    const reason = parsed.customReason
      ? `The user denied write access to ${fileName} via Jynx, saying: "${parsed.customReason}". Treat that as their instruction.`
      : `The user denied write access to ${fileName} via Jynx.`;
    writeOut(1, JSON.stringify({ decision: "deny", reason }));
    return;
  }

  fallbackForceAsk();
}

/** Extracts concise domain/tool/filename terms to boost on-device speech recognition. */
export function extractVoiceTerms(toolName, toolInput = {}, context = null) {
  const found = [];
  const add = (raw) => {
    const clean = String(raw ?? "").trim();
    if (!clean || clean.length < 2 || clean.length > 36) return;
    if (!found.some((x) => x.toLowerCase() === clean.toLowerCase())) found.push(clean);
  };
  if (typeof toolInput?.file_path === "string" && toolInput.file_path) {
    add(basename(toolInput.file_path));
  }
  if (typeof toolInput?.command === "string" && toolInput.command) {
    const first = toolInput.command.trim().split(/\s+/)[0];
    if (first && /^[A-Za-z][A-Za-z0-9._-]{1,24}$/.test(first)) add(first);
  }
  if (context?.file_path) add(basename(context.file_path));
  if (toolName && !["Bash", "Edit", "Write", "Read"].includes(toolName)) {
    add(toolName.replace(/^mcp__[^_]+__/, "").replace(/_/g, " "));
  }
  return found.slice(0, 8);
}

/** Builds rich schema v9 voice control fields for automatic PermissionRequest hooks. */
export function buildPermissionVoiceFields(toolName, toolInput = {}, risky = false, rule = null, context = null) {
  const terms = extractVoiceTerms(toolName, toolInput, context);
  const fields = {
    tone: risky ? "heads_up" : "question",
    acks: {
      yes: risky ? "Got it, running that now." : "On it, allowing that.",
      no: "Okay, blocking that.",
      default: "Passing that along.",
    },
    choice_aliases: {
      yes: ["allow", "go ahead", "run it", "approve", "do it", "always allow"],
      no: ["deny", "block", "skip", "stop", "hold off", "cancel"],
    },
    reprompt: risky ? "Say yes, do it to allow, or no to block." : "Say yes to allow, or no to block.",
  };
  if (!risky && rule !== null) fields.recommend = "yes";
  if (terms.length > 0) fields.terms = terms;
  return fields;
}

function checkpointDir() {
  return join(stateDir(), "checkpoints");
}

function checkpointPath(key) {
  return join(checkpointDir(), `${key}.json`);
}

/**
 * Captures a non-destructive pre-turn git checkpoint (`git stash create` + pre-turn untracked files)
 * so the wearer can inspect or roll back the last turn's edits via voice or `npx getjynx undo`.
 */
export function captureTurnCheckpoint({ sessionId = "", session = "", cwd = "", prompt = "", preserveSamePrompt = false, now = Date.now() } = {}) {
  if (!cwd || (!sessionId && !session)) return null;
  try {
    const key = stateKey(sessionId, session);
    const promptHash = prompt ? createHash("sha256").update(String(prompt)).digest("hex").slice(0, 16) : "";
    if (preserveSamePrompt && promptHash) {
      const existing = loadTurnCheckpoint(key);
      if (existing && existing.promptHash === promptHash) return existing;
    }
    const repoRoot = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 700,
    }).trim();
    if (!repoRoot) return null;
    let headSha = "";
    try {
      headSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 700 }).trim();
    } catch {
      headSha = "";
    }
    let stashSha = "";
    try {
      stashSha = execFileSync("git", ["-C", repoRoot, "stash", "create"], { encoding: "utf8", timeout: 900 }).trim();
    } catch {
      stashSha = "";
    }
    let untrackedFiles = [];
    try {
      const raw = execFileSync("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard"], {
        encoding: "utf8",
        timeout: 700,
      }).trim();
      untrackedFiles = raw ? raw.split(/\r?\n/).filter(Boolean).slice(0, 500) : [];
    } catch {
      untrackedFiles = [];
    }
    const entry = {
      version: 1,
      key,
      sessionId: String(sessionId || ""),
      session: String(session || ""),
      repoRoot,
      cwd: String(cwd),
      headSha,
      stashSha,
      untrackedFiles,
      ...(promptHash ? { promptHash } : {}),
      createdAt: now,
    };
    const dir = checkpointDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(checkpointPath(key), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });

    const indexPath = join(dir, "index.json");
    let index = [];
    try {
      const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
      if (Array.isArray(parsed)) index = parsed;
    } catch {
      // Fresh index.
    }
    const summary = {
      key,
      sessionId: entry.sessionId,
      session: entry.session,
      repoRoot,
      headSha,
      hasStashSnapshot: Boolean(stashSha),
      createdAt: now,
    };
    const nextIndex = [summary, ...index.filter((item) => item && item.key !== key)].slice(0, 20);
    writeFileSync(indexPath, `${JSON.stringify(nextIndex, null, 2)}\n`, { mode: 0o600 });
    return entry;
  } catch {
    return null;
  }
}

/** Non-blocking parallel variant of `captureTurnCheckpoint` used by `UserPromptSubmit`. */
async function captureTurnCheckpointAsync({ sessionId = "", session = "", cwd = "", prompt = "", preserveSamePrompt = false, now = Date.now() } = {}) {
  if (!cwd || (!sessionId && !session)) return null;
  try {
    const key = stateKey(sessionId, session);
    const promptHash = prompt ? createHash("sha256").update(String(prompt)).digest("hex").slice(0, 16) : "";
    if (preserveSamePrompt && promptHash) {
      const existing = loadTurnCheckpoint(key);
      if (existing && existing.promptHash === promptHash) return existing;
    }
    let repoRoot = "";
    let headSha = "";
    try {
      const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel", "HEAD"], {
        encoding: "utf8",
        timeout: 700,
      });
      const lines = stdout.trim().split(/\r?\n/);
      repoRoot = lines[0]?.trim() || "";
      headSha = lines[1]?.trim() || "";
    } catch {
      const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        timeout: 700,
      });
      repoRoot = stdout.trim();
    }
    if (!repoRoot) return null;
    const [stashRes, untrackedRes] = await Promise.all([
      execFileAsync("git", ["-C", repoRoot, "stash", "create"], { encoding: "utf8", timeout: 900 }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard"], {
        encoding: "utf8",
        timeout: 700,
      }).catch(() => ({ stdout: "" })),
    ]);
    const stashSha = String(stashRes?.stdout || "").trim();
    const rawUntracked = String(untrackedRes?.stdout || "").trim();
    const untrackedFiles = rawUntracked ? rawUntracked.split(/\r?\n/).filter(Boolean).slice(0, 500) : [];
    const entry = {
      version: 1,
      key,
      sessionId: String(sessionId || ""),
      session: String(session || ""),
      repoRoot,
      cwd: String(cwd),
      headSha,
      stashSha,
      untrackedFiles,
      ...(promptHash ? { promptHash } : {}),
      createdAt: now,
    };
    const dir = checkpointDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(checkpointPath(key), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });

    const indexPath = join(dir, "index.json");
    let index = [];
    try {
      const parsed = JSON.parse(readFileSync(indexPath, "utf8"));
      if (Array.isArray(parsed)) index = parsed;
    } catch {
      // Fresh index.
    }
    const summary = {
      key,
      sessionId: entry.sessionId,
      session: entry.session,
      repoRoot,
      headSha,
      hasStashSnapshot: Boolean(stashSha),
      createdAt: now,
    };
    const nextIndex = [summary, ...index.filter((item) => item && item.key !== key)].slice(0, 20);
    writeFileSync(indexPath, `${JSON.stringify(nextIndex, null, 2)}\n`, { mode: 0o600 });
    return entry;
  } catch {
    return null;
  }
}

export function loadTurnCheckpoint(key) {
  if (!key) return null;
  try {
    const parsed = JSON.parse(readFileSync(checkpointPath(key), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** True when the user is asking by voice to undo or roll back recent changes. */
export function isUndoPhrase(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (/\b(don'?t|do not|never|not)\s+(?:actually\s+)?(undo|revert|roll\s*back)\b/i.test(raw)) return false;
  return /\b(undo|revert|roll\s*back)\b/i.test(raw);
}

/** Enriches a voice wake instruction with pre-turn git checkpoint context when the user asks to undo. */
export function formatCheckpointWakeNote(said, checkpoint = null) {
  const base = `The user said this to you by voice, through Jynx, as their next instruction: "${said}"`;
  if (!checkpoint || !isUndoPhrase(said)) return base;
  const snapshotNote = checkpoint.stashSha
    ? `pre-turn stash snapshot ${checkpoint.stashSha}`
    : "clean working tree at HEAD";
  const untrackedNote = Array.isArray(checkpoint.untrackedFiles) ? checkpoint.untrackedFiles.length : 0;
  return `${base} (Pre-turn git checkpoint available in ${checkpoint.repoRoot}: HEAD=${checkpoint.headSha || "none"}, ${snapshotNote}, pre-turn untracked files=${untrackedNote}. Revert only the changes made since this checkpoint.)`;
}

/** Builds rich schema v9 voice fields for automatic Stop completion hooks. */
export function buildStopVoiceFields(lastMessage, project, usageAlert = null, gitStats = null) {
  const spoken = usageAlert ? usageAlert.spoken : summaryLine(lastMessage);
  const plain = plainText(lastMessage);
  const digest = !usageAlert ? formatDiffDigest(gitStats) : null;
  const largeBlastRadius = Boolean(
    gitStats && (gitStats.filesChanged >= 10 || gitStats.insertions + gitStats.deletions >= 400),
  );
  let tone = "celebrate";
  if (usageAlert) tone = "blocked";
  else if (/\b(fail(?:ed|ure)?|error|broken|blocked|stuck|couldn't|could not)\b/i.test(spoken) || largeBlastRadius) {
    tone = "heads_up";
  }

  let spoken_details;
  if (!usageAlert && plain.length > spoken.length + 60) {
    const cleaned = scrubForSpeech(plain).slice(0, 420).trim();
    if (cleaned.length > spoken.length + 30) spoken_details = cleaned;
  }
  if (digest?.spoken) {
    if (spoken_details) {
      const combined = `${spoken_details} ${digest.spoken}`.trim();
      spoken_details = combined.slice(0, 420).trim();
    } else {
      spoken_details = digest.spoken.slice(0, 420).trim();
    }
  }

  return {
    spoken,
    tone,
    ...(spoken_details ? { spoken_details } : {}),
    expect_reply: Boolean(usageAlert || spoken_details || largeBlastRadius),
  };
}

const INTERACTIVE_QUESTION_TOOL_RE =
  /^(?:ask_question|askuserquestion|ask_user|askquestion|ask_user_question|request_user_input|ask_followup_question)$/i;

/** True when a tool call opens a blocking on-screen option-picker or user-input modal. */
export function isInteractiveQuestionTool(toolName) {
  return INTERACTIVE_QUESTION_TOOL_RE.test(String(toolName ?? "").trim());
}

const RECOMMENDED_TAG_RE = /^\s*(?:\(recommended\)|\[recommended\]|recommended:)\s*|\s*(?:\(recommended\)|\[recommended\])\s*$/gi;

function cleanOptionLabel(raw) {
  const original = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!original) return { label: "", recommended: false };
  const recommended = /\brecommended\b/i.test(original);
  const stripped = original.replace(RECOMMENDED_TAG_RE, "").replace(/\s+/g, " ").trim();
  return { label: stripped || original, recommended };
}

function truncateChoiceLabel(label, maxLen = 60) {
  const clean = String(label ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1).replace(/\s+\S*$/, "").trim();
  return (cut || clean.slice(0, maxLen - 1)).trim();
}

function joinNaturalList(items) {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, or ${items[items.length - 1]}`;
}

/**
 * Normalizes interactive question tool inputs across Antigravity (`ask_question`),
 * Claude Code (`AskUserQuestion`), Gemini CLI (`ask_user`), Cursor / Grok Build
 * (`AskQuestion`), Codex (`request_user_input`), and Cline / Roo (`ask_followup_question`).
 */
export function extractInteractiveQuestions(toolName, toolInput = {}) {
  if (!isInteractiveQuestionTool(toolName)) return [];
  const input = toolInput && typeof toolInput === "object" ? toolInput : {};
  const rawList = Array.isArray(input.questions)
    ? input.questions
    : input.question || input.prompt
      ? [input]
      : [];
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const question = String(raw.question ?? raw.prompt ?? raw.title ?? raw.text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!question) continue;
    const header = String(raw.header ?? "").replace(/\s+/g, " ").trim();
    const multiSelect = Boolean(raw.is_multi_select || raw.multiSelect || raw.allow_multiple || raw.multi_select);
    const rawOptions = Array.isArray(raw.options)
      ? raw.options
      : Array.isArray(raw.choices)
        ? raw.choices
        : Array.isArray(raw.follow_up)
          ? raw.follow_up
          : [];
    const options = [];
    let recommend = "";
    for (const opt of rawOptions) {
      if (typeof opt === "string") {
        const { label, recommended } = cleanOptionLabel(opt);
        if (!label) continue;
        if (recommended && !recommend) recommend = label;
        options.push({ label, description: "", recommended });
      } else if (opt && typeof opt === "object") {
        const rawLabel = opt.label ?? opt.title ?? opt.text ?? opt.value ?? opt.id ?? "";
        const { label, recommended: labelRec } = cleanOptionLabel(rawLabel);
        if (!label) continue;
        const recommended = Boolean(opt.recommended || opt.is_recommended || labelRec);
        if (recommended && !recommend) recommend = label;
        const description = String(opt.description ?? "").replace(/\s+/g, " ").trim();
        options.push({ label, description, recommended });
      }
    }
    out.push({ question, header, multiSelect, options, recommend });
  }
  return out;
}

const ORDINAL_ALIASES = [
  ["first", "option 1", "option one", "number 1", "number one", "one", "a"],
  ["second", "option 2", "option two", "number 2", "number two", "two", "b"],
  ["third", "option 3", "option three", "number 3", "number three", "three", "c"],
  ["fourth", "option 4", "option four", "number 4", "number four", "four", "d"],
];

/** Builds a Jynx `ask` payload from a normalized interactive modal question. */
export function buildInteractiveQuestionAskPayload(q, { index = 0, total = 1, session = "", expiresIn = ANSWER_SECONDS, waitSeconds = 25 } = {}) {
  const seen = new Set();
  const choices = [];
  for (const opt of q.options || []) {
    const shortLabel = truncateChoiceLabel(opt.label, 60);
    if (!shortLabel) continue;
    const key = shortLabel.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push(shortLabel);
    if (choices.length >= 4) break;
  }

  const scrubbedQuestion = scrubForSpeech(q.question) || "Your agent has a question for you.";
  const prefix = total > 1 ? `Question ${index + 1} of ${total}. ` : "";
  const optionLine =
    choices.length >= 2
      ? ` Options are: ${joinNaturalList(choices)}.${q.multiSelect ? " You can pick one or more." : ""}`
      : "";
  const spoken = `${prefix}${scrubbedQuestion}${optionLine}`.replace(/\s+/g, " ").trim().slice(0, 600);

  const textLines = [q.header ? `${q.header}: ${q.question}` : q.question];
  if (Array.isArray(q.options) && q.options.length > 0) {
    textLines.push("");
    q.options.forEach((opt, i) => {
      const rec = opt.recommended ? " (Recommended)" : "";
      const desc = opt.description ? ` - ${opt.description}` : "";
      textLines.push(`${i + 1}. ${opt.label}${rec}${desc}`);
    });
  }
  const text = redactSecrets(textLines.join("\n")).slice(0, 3900);

  const detailsParts = [];
  if (Array.isArray(q.options) && q.options.some((opt) => opt.description) || (q.options?.length ?? 0) > 4) {
    for (const opt of q.options.slice(0, 6)) {
      const desc = opt.description ? `, ${scrubForSpeech(opt.description)}` : "";
      detailsParts.push(`${scrubForSpeech(opt.label)}${desc}.`);
    }
  }
  const spoken_details = detailsParts.length > 0 ? detailsParts.join(" ").replace(/\s+/g, " ").trim().slice(0, 1100) : undefined;

  const choice_aliases = {};
  const acks = { default: "Got it, passing your choice back." };
  const terms = [];
  const addTerm = (raw) => {
    const clean = String(raw ?? "").replace(/[^\w\s.-]/g, "").trim();
    if (!clean || clean.length < 2 || clean.length > 36) return;
    if (!terms.some((t) => t.toLowerCase() === clean.toLowerCase())) terms.push(clean);
  };
  if (q.header) addTerm(q.header);

  choices.forEach((choice, i) => {
    const aliases = [...(ORDINAL_ALIASES[i] || [])];
    const words = choice.split(/\s+/).filter((w) => w.length >= 3);
    if (words.length >= 2 && words[0].length <= 30) {
      aliases.push(words[0].toLowerCase());
    }
    choice_aliases[choice] = aliases.slice(0, 10);
    acks[choice] = `Got it, going with ${choice}.`.slice(0, 190);
    addTerm(choice);
  });

  const recommendChoice = q.recommend ? truncateChoiceLabel(q.recommend, 60) : "";
  const recommend = recommendChoice && choices.includes(recommendChoice) ? recommendChoice : undefined;

  return {
    spoken,
    text,
    ...(spoken_details ? { spoken_details } : {}),
    ...(choices.length > 0 ? { choices } : {}),
    ...(recommend ? { recommend } : {}),
    ...(choices.length > 0 ? { choice_aliases } : {}),
    acks,
    reprompt: choices.length > 0 ? "Which option would you like to choose?" : "What would you like me to do?",
    ...(terms.length > 0 ? { terms: terms.slice(0, 12) } : {}),
    tone: "question",
    listen_seconds: choices.length > 0 ? 15 : 25,
    pause_seconds: choices.length > 0 ? 1.5 : 3.0,
    expires_in: expiresIn,
    wait_seconds: waitSeconds,
    session,
  };
}

/** Formats the PreToolUse deny reason so the agent immediately uses the user's Jynx selection without popping a modal. */
export function formatInteractiveAnswersDenyReason(answers) {
  const lines = [
    "The user already answered this question on Jynx (hands-free). Do NOT call this question tool again or show an on-screen modal. Proceed immediately using their selection:",
  ];
  for (const item of answers) {
    lines.push(`- "${item.question}": "${item.answer}"`);
  }
  return lines.join("\n");
}

async function waitForAskResult({ cfg, ws, session, sessionId, payload, deadline, acceptConnected = false }) {
  const isPhoneReachable = (res) =>
    acceptConnected ? (res.phone_live !== false || res.phone_connected === true) : res.phone_live !== false;
  let result = await call("ask", payload, 30_000, sessionId, cfg);
  if (ws && result.status === "pending" && isPhoneReachable(result)) {
    const outcome = await ws.waitForAnswer(result.id, deadline, { acceptConnected });
    if (outcome.kind === "answer") {
      result = outcome.message;
    } else if (outcome.kind === "removed") {
      result = await call("get_answer", { id: result.id, wait_seconds: 0, session }, 5_000, sessionId, cfg).catch(() => result);
    } else if (outcome.kind === "closed" && Date.now() < deadline) {
      while (result.status === "pending" && isPhoneReachable(result) && Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 1000) break;
        const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
        result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
      }
    }
  } else {
    while (result.status === "pending" && isPhoneReachable(result) && Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 1000) break;
      const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
      result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
    }
  }
  return result;
}

/**
 * Intercepts interactive option-selection modals (Antigravity `ask_question`,
 * Claude Code `AskUserQuestion`, Gemini CLI `ask_user`, Cursor `AskQuestion`, etc.)
 * while the user is Live on Jynx so they can choose hands-free instead of walking
 * back to their computer. Falls back silently to the normal screen modal if offline,
 * at the keyboard, or unanswered.
 */
function mimeExtensionForAttachment(mime) {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
    "application/pdf": "pdf",
    "application/json": "json",
    "application/xml": "xml",
    "application/yaml": "yaml",
    "application/x-yaml": "yaml",
    "application/javascript": "js",
    "application/typescript": "ts",
    "application/x-sh": "sh",
    "application/zip": "zip",
    "text/plain": "txt",
    "text/markdown": "md",
    "text/csv": "csv",
  };
  if (map[m]) return map[m];
  if (m.startsWith("audio/")) return m.slice(6).replace(/[^a-z0-9]/g, "") || "m4a";
  if (m.startsWith("text/")) return "txt";
  return "bin";
}

function safeAttachmentFileName(rawName, mime, index) {
  const rawBase = basename(String(rawName || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  if (rawBase && rawBase.includes(".")) return rawBase;
  const ext = mimeExtensionForAttachment(mime);
  return rawBase ? `${rawBase}.${ext}` : `attachment-${index + 1}.${ext}`;
}

function pruneOldAttachmentDirs(rootDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
      const full = join(rootDir, ent.name);
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
      } catch {
        // Ignore disappearances.
      }
    }
  } catch {
    // Non-fatal.
  }
}

async function fetchDeferredAttachmentsForNote(cfg, noteId) {
  if (!cfg?.url || !cfg?.key || !noteId) return [];
  try {
    const origin = new URL(cfg.url).origin;
    const res = await fetch(`${origin}/v1/agent/notes/${encodeURIComponent(noteId)}/attachments`, {
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.attachments) ? data.attachments : [];
  } catch {
    return [];
  }
}

/** Materializes phone image/file attachments from notes/answers to `~/.jynx/attachments/` (`0o600`). */
export async function materializeAttachmentsForHooks(items, cfg = null, { dir = stateDir(), idPrefix = "att" } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const rootDir = join(dir, "attachments");
  const saved = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const itemId = String(item.id || `${idPrefix}-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || idPrefix;
    let attachments = Array.isArray(item.attachments) && item.attachments.length > 0
      ? item.attachments
      : item.attachment
        ? [item.attachment]
        : [];
    if ((item.attachments_deferred || attachments.some((a) => !a?.data)) && item.id && cfg) {
      const fetched = await fetchDeferredAttachmentsForNote(cfg, String(item.id));
      if (fetched.length > 0) attachments = fetched;
    }
    const valid = attachments.filter((att) => att && typeof att.data === "string" && att.data.length > 0);
    if (valid.length === 0) continue;
    const noteDir = join(rootDir, itemId);
    try {
      mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      mkdirSync(noteDir, { recursive: true, mode: 0o700 });
      for (let i = 0; i < valid.length; i++) {
        const att = valid[i];
        let name = safeAttachmentFileName(att.filename, att.mime_type, i);
        let dest = join(noteDir, name);
        if (existsSync(dest)) {
          name = `${i + 1}-${name}`;
          dest = join(noteDir, name);
        }
        const buf = Buffer.from(att.data, "base64");
        writeFileSync(dest, buf, { mode: 0o600 });
        saved.push({
          path: dest,
          mime_type: String(att.mime_type || "application/octet-stream"),
          filename: name,
          size_bytes: buf.length,
          ...(att.caption ? { caption: String(att.caption) } : {}),
        });
      }
    } catch {
      // Non-fatal.
    }
  }
  if (saved.length > 0) pruneOldAttachmentDirs(rootDir);
  return saved;
}

function formatSavedAttachmentsNote(saved) {
  if (!Array.isArray(saved) || saved.length === 0) return "";
  const lines = saved.map((s) => {
    const cap = s.caption ? `, caption: "${s.caption}"` : "";
    return `- ${s.path} (${s.mime_type}, ${s.size_bytes} bytes${cap})`;
  });
  return `\n\nAttached files from user (saved locally):\n${lines.join("\n")}`;
}

async function askQuestionHook(event, { fromPermissionRequest = false } = {}) {
  const questions = extractInteractiveQuestions(event.tool_name, event.tool_input);
  if (questions.length === 0) return;
  const sessionId = String(event.session_id ?? "");
  const phoneDriven = isRecentlyPhoneDriven(sessionId);
  if (atKeyboard() && !phoneDriven) return;
  const cfg = config(event.harness);
  const cachedPresence = readPresenceCache(cfg.url);
  const acceptConnected = phoneDriven;
  if (cachedPresence && !(acceptConnected ? (cachedPresence.phone_live || cachedPresence.phone_connected) : cachedPresence.phone_live)) return;

  const session = sessionName(event);
  const clientId = `askq-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  const answers = [];
  try {
    if (ws) {
      if (!(acceptConnected ? ws.isConnected() : ws.isLive())) return;
    } else {
      if (!(acceptConnected ? await isConnected(cfg) : await isLive(cfg))) return;
    }
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i];
      const deadline = Date.now() + ANSWER_SECONDS * 1000;
      const payload = buildInteractiveQuestionAskPayload(q, {
        index: i,
        total: questions.length,
        session,
        expiresIn: ANSWER_SECONDS,
        waitSeconds: ws ? 0 : 25,
      });
      const result = await waitForAskResult({ cfg, ws, session, sessionId, payload, deadline, acceptConnected });
      if (!result) return;
      if (result.status === "pending") {
        await call("cancel", { id: result.id }, 4_000, sessionId, cfg).catch(() => {});
        return;
      }
      if (result.status !== "answered") return;
      let answer = String(result.answer ?? "").trim();
      const ansAttachments =
        Array.isArray(result.answer_attachments) && result.answer_attachments.length > 0
          ? result.answer_attachments
          : result.answer_attachment
            ? [result.answer_attachment]
            : [];
      if (ansAttachments.length > 0) {
        const saved = await materializeAttachmentsForHooks([{ id: result.id || "answer", attachments: ansAttachments }], cfg);
        const note = formatSavedAttachmentsNote(saved);
        if (note) answer = `${answer}${note}`;
      }
      if (!answer) return;
      answers.push({ question: q.question, answer });
    }
  } finally {
    ws?.close();
  }
  if (answers.length === questions.length) {
    const reason = formatInteractiveAnswersDenyReason(answers);
    if (fromPermissionRequest) {
      decide("deny", reason);
    } else {
      writeOut(1, JSON.stringify(formatPreToolDeny(event.harness, reason)));
    }
  }
}

async function permissionRequest(event) {
  const toolName = event.tool_name ?? "a tool";
  if (isInteractiveQuestionTool(toolName)) return askQuestionHook(event, { fromPermissionRequest: true });
  const risky = isRisky(toolName, event.tool_input, event.cwd);
  const rule = ruleFor(toolName, event.tool_input, event.cwd);
  const sessionId = String(event.session_id ?? "");
  // Something you said "always allow" to in this session or globally. Never a risky or un-ruleable one.
  if (!risky && rule !== null) {
    const allowed = new Set([...(sessionId ? allowedRules(sessionId) : []), ...globalAllowedRules()]);
    if (allowed.has(rule)) return decide("allow");
  }
  // You are at the keyboard: the usual dialog is in front of you, unless this turn was driven from Jynx.
  const phoneDriven = isRecentlyPhoneDriven(sessionId);
  if (atKeyboard() && !phoneDriven) return;
  const cfg = config(event.harness);
  const cachedPresence = readPresenceCache(cfg.url);
  const acceptConnected = phoneDriven;
  if (cachedPresence && !(acceptConnected ? (cachedPresence.phone_live || cachedPresence.phone_connected) : cachedPresence.phone_live)) return;

  const session = sessionName(event);
  const clientId = `perm-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  let result;
  try {
    if (ws) {
      if (!(acceptConnected ? ws.isConnected() : ws.isLive())) return;
    } else {
      if (!(acceptConnected ? await isConnected(cfg) : await isLive(cfg))) return;
    }
    const { spoken, text, context } = describeRequest(toolName, event.tool_input, event.cwd);
    const voiceFields = buildPermissionVoiceFields(toolName, event.tool_input, risky, rule, context);
    const deadline = Date.now() + ANSWER_SECONDS * 1000;
    result = await call(
      "ask",
      {
        spoken,
        text,
        ...(context ? { context } : {}),
        ...voiceFields,
        choices: ["yes", "no"],
        confirm: risky,
        expires_in: ANSWER_SECONDS,
        wait_seconds: ws ? 0 : 25,
        session,
      },
      30_000,
      sessionId,
      cfg,
    );

    const stillReachable = (r) => (acceptConnected ? r.phone_live !== false || r.phone_connected !== false : r.phone_live !== false);
    if (ws && result.status === "pending" && stillReachable(result)) {
      const outcome = await ws.waitForAnswer(result.id, deadline, { acceptConnected });
      if (outcome.kind === "answer") {
        result = outcome.message;
      } else if (outcome.kind === "removed") {
        result = await call("get_answer", { id: result.id, wait_seconds: 0, session }, 5_000, sessionId, cfg).catch(() => result);
      } else if (outcome.kind === "closed" && Date.now() < deadline) {
        // Socket dropped mid-wait: fall back cleanly to HTTP get_answer for any remaining time.
        while (result.status === "pending" && result.phone_live !== false && Date.now() < deadline) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 1000) break;
          const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
          result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
        }
      }
    } else {
      // HTTP fallback: if Live mode flipped off between presence and ask (or mid-wait), cancel immediately and fall back to screen.
      while (result.status === "pending" && result.phone_live !== false && Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 1000) break;
        const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
        result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
      }
    }
  } finally {
    ws?.close();
  }
  if (!result) return;
  if (result.status === "pending") {
    await call("cancel", { id: result.id }, 4_000, sessionId).catch(() => {});
    return;
  }
  if (result.status !== "answered") return;
  const answer = String(result.answer ?? "").trim();
  const meaning = answerMeaning(answer);
  if (meaning === "always" && !risky && rule !== null) {
    if (/\b(forever|globally|every session|all sessions)\b/i.test(answer)) {
      rememberGlobalAllowed(rule);
    } else if (sessionId) {
      rememberAllowed(sessionId, rule);
    }
    decide("allow");
  } else if (meaning === "yes" || meaning === "always") {
    decide("allow");
  } else if (meaning === "no") {
    // "No, use pnpm instead": their words go back as what to do.
    const plain = /^(no|nope|nah)[.!]?$/i.test(answer);
    decide("deny", plain ? "The user said no by voice, through Jynx." : `The user refused by voice, through Jynx, saying: "${answer}". Treat that as their instruction.`);
  }
  // Anything else was not a clear yes or no: the usual dialog decides.
}

/**
 * Runs in the background after Claude Code finishes a turn. If you say
 * something to this session, it wakes Claude Code with your words: Claude
 * Code reads what this prints and treats exit code 2 as "there is more to do".
 */
async function listen(session, sessionId, harness = "") {
  const key = stateKey(sessionId, session);
  stopPreviousListener(key);
  try {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(listenPidPath(key), String(process.pid), { mode: 0o600 });
  } catch {
    // Ignore pid write errors.
  }
  const cleanupPid = () => {
    try {
      if (readFileSync(listenPidPath(key), "utf8").trim() === String(process.pid)) {
        rmSync(listenPidPath(key), { force: true });
      }
    } catch {
      // Already cleaned.
    }
  };
  const wakeClaude = (said, savedAttachments = []) => {
    // Voice instruction resumes a stopped session immediately so the first tool call isn't denied by stale cache.
    if (sessionId) rmSync(guardPath(sessionId), { force: true });
    cleanupPid();
    const checkpoint = loadTurnCheckpoint(key);
    const fullSaid = `${said}${formatSavedAttachmentsNote(savedAttachments)}`;
    writeOut(2, formatCheckpointWakeNote(fullSaid, checkpoint));
    process.exit(2);
  };
  const deadline = Date.now() + LISTEN_SECONDS * 1000;
  const cfg = config(harness);
  let httpFallbackPolls = 0;
  try {
    while (Date.now() < deadline) {
      // Check notes kept from other hook calls on every iteration so concurrent calls are never missed.
      const kept = takeSaid(key);
      if (kept.length) wakeClaude(kept.join(" "));

      if (httpFallbackPolls === 0) {
        let sessionClosedByApp = false;
        const wsOutcome = await listenOverWebSocket(cfg, {
          session,
          sessionId,
          clientId: `listen-${key}`,
          deadlineMs: deadline,
          onNotes: async (notes) => {
            const said = notes
              .map((note) => {
                const raw = String(note.text ?? "");
                if (raw.startsWith("JYNX_E2EE_V1:")) {
                  const dec = decryptFromPhone(raw, cfg.e2eePrivateKey);
                  return dec !== null ? dec : raw;
                }
                return raw;
              })
              .join(" ")
              .trim();
            const saved = await materializeAttachmentsForHooks(notes, cfg);
            if (said || saved.length > 0) wakeClaude(said || "[User sent attachments]", saved);
          },
          onSessionClosed: () => {
            sessionClosedByApp = true;
          },
        });
        if (sessionClosedByApp || wsOutcome.code === 4001) return;
        if (wsOutcome.sawHello) {
          if (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, Math.min(2_000, Math.max(0, deadline - Date.now()))));
          }
          continue;
        }
        // WebSocket handshake failed or unsupported: fall back to HTTP listen for several cycles.
        httpFallbackPolls = 5;
      }

      const left = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
      if (left <= 0) break;
      const listenArgs = { wait_seconds: left, session, ...(sessionId ? { session_id: sessionId } : {}) };
      const heard = await call("listen", listenArgs, (left + 10) * 1000, sessionId, cfg);
      if (heard.status === "said") {
        const said = heard.user_said
          .map((note) => {
            const raw = String(note.text ?? "");
            if (raw.startsWith("JYNX_E2EE_V1:")) {
              const dec = decryptFromPhone(raw, cfg.e2eePrivateKey);
              return dec !== null ? dec : raw;
            }
            return raw;
          })
          .join(" ");
        const saved = await materializeAttachmentsForHooks(heard.user_said, cfg);
        wakeClaude(said, saved);
      }
      if (httpFallbackPolls > 0) httpFallbackPolls -= 1;
    }
  } finally {
    cleanupPid();
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback busy wait.
    }
  }
}

function atomicWriteJsonLocked(targetPath, lockPath, mutator) {
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + 1500;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const st = lstatSync(lockPath);
      if (st.isSymbolicLink()) return;
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {
        parsed = null;
      }
      const lockTs = Number(parsed?.ts || 0);
      const lockPid = Number(parsed?.pid || 0);
      const deadOwner = Number.isInteger(lockPid) && lockPid > 0 && !isPidAlive(lockPid) && Date.now() - st.mtimeMs > 500;
      if (Date.now() - Math.max(lockTs, st.mtimeMs) > 5000 || deadOwner) {
        const reclaimPath = `${lockPath}.reclaim`;
        let rFd = null;
        try {
          rFd = openSync(reclaimPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
          closeSync(rFd);
          rFd = null;
          try {
            const st2 = lstatSync(lockPath);
            if (!st2.isSymbolicLink() && st2.ino === st.ino) unlinkSync(lockPath);
          } catch {
            // Already removed.
          } finally {
            try {
              unlinkSync(reclaimPath);
            } catch {
              // Ignore.
            }
          }
        } catch {
          if (rFd !== null) {
            try {
              closeSync(rFd);
            } catch {
              // Ignore.
            }
          }
          sleepSyncMs(15);
          continue;
        }
      } else {
        sleepSyncMs(15);
        continue;
      }
    } catch (err) {
      if (err?.code !== "ENOENT") return;
    }

    let lockFd = null;
    try {
      lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeSync(lockFd, JSON.stringify({ pid: process.pid, nonce, ts: Date.now() }));
      closeSync(lockFd);
      lockFd = null;
      acquired = true;
      break;
    } catch (err) {
      if (lockFd !== null) {
        try {
          closeSync(lockFd);
        } catch {
          // Ignore.
        }
      }
      if (err?.code !== "EEXIST") break;
      sleepSyncMs(15);
    }
  }

  if (!acquired) return;

  try {
    try {
      if (lstatSync(targetPath).isSymbolicLink()) return;
    } catch (err) {
      if (err?.code !== "ENOENT") return;
    }
    let current = { version: 1, sessions: {} };
    try {
      const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
      if (parsed && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
        current = { version: parsed.version || 1, sessions: { ...parsed.sessions } };
      }
    } catch {
      // Fresh registry.
    }
    const next = mutator(current) || current;
    const tmp = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify(next, null, 2) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, targetPath);
  } finally {
    if (acquired) {
      try {
        const cur = lstatSync(lockPath);
        if (!cur.isSymbolicLink()) {
          const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
          if (parsed?.pid === process.pid && parsed?.nonce === nonce) unlinkSync(lockPath);
        }
      } catch {
        // Ignore.
      }
    }
  }
}

function recordLocalSession(sessionId, session, cwd, tool = "claude", { allowRecreate = false, prompt = "", agentNamed = false } = {}) {
  if (!sessionId || !session) return;
  try {
    const dir = stateDir();
    const safeTool = String(tool || "claude").trim() || "claude";
    const entryKey = `${safeTool}:${sessionId}`;
    const deletedPath = join(dir, "deleted-sessions.json");
    const now = Date.now();
    try {
      if (existsSync(deletedPath)) {
        const delDoc = JSON.parse(readFileSync(deletedPath, "utf8"));
        const deletedAt = Number(delDoc?.deleted?.[entryKey] ?? 0);
        if (deletedAt > 0 && now - deletedAt < 7 * 24 * 60 * 60 * 1000) {
          if (!allowRecreate) return;
          delete delDoc.deleted[entryKey];
          writeFileSync(deletedPath, JSON.stringify(delDoc, null, 2) + "\n", { mode: 0o600 });
        }
      }
    } catch {
      // Non-fatal.
    }

    const path = join(dir, "sessions.json");
    const lockPath = join(dir, "sessions.lock");
    atomicWriteJsonLocked(path, lockPath, (doc) => {
      const prev = doc.sessions[entryKey];
      const keepArchived = !allowRecreate && prev?.archived === true;
      const incomingName = String(session).trim().slice(0, 40);
      const directiveName = extractDirectiveSessionName(prompt);
      const keepPrevNamed =
        prev?.agentNamed &&
        prev?.name &&
        !isPlaceholderSessionLabel(prev.name);
      const keepPrevForScratch =
        prev?.name &&
        !isPlaceholderSessionLabel(prev.name) &&
        (isPlaceholderSessionLabel(incomingName) || isBrainScratchCwd(cwd));
      const resolvedName =
        directiveName ||
        (keepPrevNamed ? prev.name : keepPrevForScratch ? prev.name : incomingName);
      const isAgentNamed = Boolean(agentNamed || directiveName || prev?.agentNamed);
      const aliases = Array.isArray(prev?.aliases) ? prev.aliases : [];
      doc.sessions[entryKey] = {
        tool: safeTool,
        id: String(sessionId),
        name: String(resolvedName || incomingName).slice(0, 40),
        ...(isAgentNamed ? { agentNamed: true } : {}),
        cwd: String(cwd || prev?.cwd || ""),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(keepArchived ? { archived: true } : {}),
        updatedAt: now,
      };
      const cutoff = now - 7 * 24 * 60 * 60 * 1000;
      const kept = Object.entries(doc.sessions)
        .filter(([, entry]) => entry && Number(entry.updatedAt || 0) >= cutoff)
        .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
        .slice(0, 40);
      doc.sessions = Object.fromEntries(kept);
      return doc;
    });
  } catch {
    // Non-fatal.
  }
}

/** Spawns the local history sync script as a detached, unref'd child (<5ms) when installed. */
export function spawnHistorySync({
  harness = "claude",
  sessionId = "",
  session = "",
  previousSession = "",
  cwd = "",
  transcriptPath = "",
} = {}) {
  try {
    const dir = resolve(stateDir());
    const syncScript = join(dir, "session-history-sync.mjs");
    if (!existsSync(syncScript)) return false;
    const homeArg = basename(dir) === ".jynx" ? dirname(dir) : homedir();
    const args = [syncScript, "--harness", String(harness || "claude"), "--home", homeArg];
    if (sessionId) args.push("--session-id", String(sessionId));
    if (session) args.push("--session", String(session));
    if (previousSession && previousSession !== session) args.push("--previous-session", String(previousSession));
    if (cwd) args.push("--cwd", String(cwd));
    if (transcriptPath) args.push("--transcript-path", String(transcriptPath));
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.env.JYNX_HEADLESS_CHILD === "1") return;
  const rawName = process.argv[2];
  let rawEvent = {};
  try {
    rawEvent = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    // No stdin JSON: Codex notify passes JSON via argv[3].
  }
  const { eventName: name, harness, harnessLabel, event } = normalizeHookInvocation(rawName, rawEvent, process.argv[3] || "");
  const project = projectName(event.cwd);
  // Defer reading/parsing ~/.jynx/sessions.json unless a hook branch actually needs the session label.
  let cachedSession = null;
  const getSession = () => (cachedSession ??= sessionName(event));
  const sessionId = String(event.session_id ?? "");
  if (name === "PreToolUse") {
    return guard(event, getSession);
  }
  if (name === "PostToolUse") {
    return postToolUse(event, getSession);
  }
  const session = getSession();
  let previousSession = "";
  if (["UserPromptSubmit", "Stop", "SessionEnd"].includes(name)) {
    previousSession = await forgetOldName(event, session, harness);
  }
  switch (name) {
    case "SessionStart":
      spawnHistorySync({
        harness,
        sessionId,
        session,
        cwd: event.cwd,
        transcriptPath: event.transcript_path,
      });
      await call("presence", { session }, 3_000, sessionId, config(harness)).catch(() => {});
      return;
    case "PermissionRequest":
      return permissionRequest(event);
    case "AskQuestion":
      return askQuestionHook(event);
    case "PostToolUseFailure":
    case "StopFailure":
      return handleToolFailure(event, session, sessionId, project, harnessLabel);
    case "UserPromptSubmit":
      // A notice from the app itself (a finished task, a hook's feedback) is
      // not something you asked for: it neither names the work nor ends a stop.
      if (/^\s*(\[SYSTEM NOTIFICATION|<task-notification|<system-reminder)/i.test(String(event.prompt ?? ""))) return;
      // Stop any background listener from the previous turn and clear any cached stop.
      stopPreviousListener(stateKey(sessionId, session));
      let prevGuard = null;
      if (sessionId) {
        try {
          prevGuard = JSON.parse(readFileSync(guardPath(sessionId), "utf8"));
        } catch {
          prevGuard = null;
        }
        rmSync(guardPath(sessionId), { force: true });
      }
      recordLocalSession(sessionId, session, event.cwd, harness, { allowRecreate: true, prompt: event.prompt });
      spawnHistorySync({
        harness,
        sessionId,
        session,
        previousSession,
        cwd: event.cwd,
        transcriptPath: event.transcript_path,
      });
      const checkpointPromise = captureTurnCheckpointAsync({
        sessionId,
        session,
        cwd: event.cwd,
        prompt: event.prompt,
        preserveSamePrompt: harness === "antigravity",
      });
      const promptKey = String(event.prompt ?? "").trim().slice(0, 200);
      const sameAntigravityTurn =
        harness === "antigravity" &&
        Boolean(promptKey) &&
        prevGuard?.promptKey === promptKey &&
        Boolean(prevGuard?.statusState?.text);
      const initialDoing = workingOn(event.prompt);
      const nextStatusState = sameAntigravityTurn
        ? prevGuard.statusState
        : { text: initialDoing, phase: "start", priority: "medium", at: Date.now() };
      if (sessionId) {
        try {
          mkdirSync(stateDir(), { recursive: true });
          const nowTs = Date.now();
          writeFileSync(
            guardPath(sessionId),
            JSON.stringify({
              at: 0,
              stopped: false,
              phoneLive: false,
              phoneConnected: false,
              pendingSteerCount: sameAntigravityTurn ? (prevGuard?.pendingSteerCount ?? 0) : 0,
              promptKey,
              statusAt: sameAntigravityTurn ? (prevGuard.statusAt ?? nowTs) : nowTs,
              statusState: nextStatusState,
              watchdog: sameAntigravityTurn ? (prevGuard.watchdog ?? null) : null,
            }),
            { mode: 0o600 },
          );
        } catch {
          // Ignore cache write errors.
        }
      }
      await Promise.all([
        checkpointPromise,
        sameAntigravityTurn
          ? Promise.resolve()
          : call("status", { doing: initialDoing, resumed: true, session }, 4_000, sessionId, config(harness)),
      ]);
      return;
    case "Listen":
      return listen(session, sessionId, harness);
    case "SessionEnd":
      // The window was closed: it is no longer working on anything.
      stopPreviousListener(stateKey(sessionId, session));
      if (sessionId) {
        rmSync(guardPath(sessionId), { force: true });
        rmSync(namePath(sessionId), { force: true });
        rmSync(saidPath(stateKey(sessionId, session)), { force: true });
      }
      await call("status", { doing: "", session }, 4_000, sessionId, config(harness));
      return;
    case "Stop": {
      recordLocalSession(sessionId, session, event.cwd, harness, { prompt: event.prompt });
      spawnHistorySync({
        harness,
        sessionId,
        session,
        previousSession,
        cwd: event.cwd,
        transcriptPath: event.transcript_path,
      });
      const cfg = config(harness);
      const statusPromise = call("status", { doing: "", session }, 4_000, sessionId, cfg).catch(() => {});
      // You are at the keyboard, reading it on screen.
      if (await atKeyboardAsync()) {
        await statusPromise;
        return;
      }
      const [, live] = await Promise.all([statusPromise, isLive(cfg)]);
      if (!live) return;
      const detail = plainText(event.last_assistant_message).slice(0, 3900);
      const usageAlert = detectUsageAlert(event.last_assistant_message, project);
      const { context, stats, digest } = await gitDiffContext(event.cwd);
      const stopFields = buildStopVoiceFields(event.last_assistant_message, project, usageAlert, stats);
      const baseText = detail || (usageAlert ? usageAlert.text : `${harnessLabel} has finished in ${project}.`);
      const textWithDigest = digest?.summary ? `${baseText}\n\nChanges: ${digest.summary}` : baseText;
      await call(
        "tell",
        {
          ...stopFields,
          text: textWithDigest.slice(0, 4000),
          ...(usageAlert ? { level: usageAlert.level, needs_user: true, event_category: "failure" } : {}),
          ...(context ? { context } : {}),
          session,
        },
        6_000,
        sessionId,
        cfg,
      );
      return;
    }
    case "PreCompact": {
      if (atKeyboard()) return;
      const cfg = config(harness);
      if (!(await isLive(cfg))) return;
      await call(
        "tell",
        {
          spoken: compactionNotice(project, event.trigger),
          text: `Claude Code is compacting conversation context in ${project} (trigger: ${event.trigger || "auto"}).`,
          tone: "heads_up",
          expect_reply: false,
          session,
        },
        5_000,
        sessionId,
        cfg,
      );
      return;
    }
    case "Notification": {
      const usageAlert = detectUsageAlert(event.message, project);
      const knownPrompt = ["agent_needs_input", "elicitation_dialog", "idle_prompt"].includes(event.notification_type);
      if (!usageAlert && !knownPrompt) return;
      if (atKeyboard()) return;
      const cfg = config(harness);
      if (!(await isLive(cfg))) return;
      const rawMsg = redactSecrets(String(event.message ?? "").trim());
      const spokenPrompt = rawMsg ? scrubForSpeech(rawMsg).slice(0, 260) : "";
      const fallbackSpoken = spokenPrompt
        ? `${harnessLabel} needs your input on ${project}: ${spokenPrompt}`
        : `${harnessLabel} needs your input on screen for ${project}.`;
      await call(
        "tell",
        {
          spoken: (usageAlert ? usageAlert.spoken : fallbackSpoken).slice(0, 600),
          text: rawMsg.slice(0, 3900) || undefined,
          tone: "blocked",
          ...(usageAlert ? { level: usageAlert.level, event_category: "failure" } : {}),
          needs_user: true,
          session,
        },
        6_000,
        sessionId,
        cfg,
      );
      return;
    }
    default:
  }
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  // Whatever goes wrong, leave Claude Code to carry on as if this weren't here.
  main().catch(() => {
    process.exitCode = 0;
  });
}
