#!/usr/bin/env node
// Jynx universal coding-agent hook: while you are live, permission prompts and
// option pickers from any hook-capable harness (Claude Code, Antigravity, Codex,
// Grok Build / Cursor, Gemini CLI, or generic MCP hooks) are asked in your AirPods
// and your spoken yes or no goes back, and you hear when it has finished. When
// you are not live it stays silent and the harness asks on screen as usual.
//
// Invoked as: node hook.mjs [--harness <id>] <event>, with the event JSON on stdin.
// It never approves by itself: no answer, an error, or a timeout all end with no
// output, which leaves the decision to the usual dialog.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  clearDeletedSession,
  isSessionDeleted,
  readJsonNoSymlink,
  updateSessionsRegistry,
} from "./core/fs-atomic.mjs";
import {
  nameFilePath,
  resolvePrincipalKey,
  SENSITIVE_PATH,
  stateDir,
  stopFilePath,
} from "./core/paths.mjs";
import {
  classifyFailure as classifyFailureCore,
  decryptFromPhone,
  encryptBoundedForPhone,
  encryptForPhone,
  redactSecrets,
  truncateUtf8Bytes,
} from "./core/security.mjs";
import {
  buildAgentSocketUrl,
  materializeAttachments,
  normalizedOrigin,
  readDeskPresenceCache as readDeskPresenceCacheCore,
  readPresenceCache as readPresenceCacheCore,
  writePresenceCache as writePresenceCacheCore,
} from "./core/transport.mjs";
import {
  formatPreToolDenyForHarness,
  formatSteerOutputForHarness,
  formatWorkspaceWriteDecisionForHarness,
} from "./harnesses/adapters.mjs";
import {
  canonicalHarnessId,
  GENERIC_MCP,
  getHarnessDisplayName,
  HARNESS_IDS,
  isPlaceholderSessionName,
  resolveHarnessId,
} from "./harnesses/registry.mjs";

export {
  buildAgentSocketUrl,
  decryptFromPhone,
  encryptBoundedForPhone,
  encryptForPhone,
  redactSecrets,
  truncateUtf8Bytes,
};

const execFileAsync = promisify(execFile);

/** Semantic version of the Jynx hook script, read by local capability reporters. */
export const HOOK_VERSION = "0.9.1";

/** How long a permission question waits for a spoken answer. */
const ANSWER_SECONDS = 90;

/** How long a finished session keeps listening for something said to it. */
const LISTEN_SECONDS = 560;

/** Cache TTL for PreToolUse stop/presence checks when Live (or stopped) vs offline. */
const GUARD_ONLINE_TTL_MS = 15_000;
const GUARD_OFFLINE_TTL_MS = 60_000;

/** Shell chaining, redirection, subshells, newlines, or inline-code execution that should not be auto-allowed by prefix. */
const COMPLEX_SHELL = /[\r\n&|;`<>()]|\$\(|\b(?:(?:ba|z)?sh|node|python3?|ruby|perl|osascript)\s+-[ce]\b/i;

/** Only benign formatting/locale/CI env prefixes may be stripped when deriving a Bash auto-allow rule. */
const SAFE_ENV_PREFIX = new Set(["CI", "NO_COLOR", "FORCE_COLOR", "TERM", "TZ", "LANG", "LC_ALL", "NODE_ENV"]);

export function projectName(cwd) {
  return cwd ? basename(cwd).replace(/[-_]+/g, " ") : "your project";
}

/** Concise notice when a harness compacts context so the wearer knows why memory reset. */
export function compactionNotice(project, trigger, harness = "") {
  const mode = String(trigger || "").toLowerCase() === "auto" ? "auto-compacting" : "compacting";
  const resolved = harness && harness !== GENERIC_MCP.id ? getHarnessDisplayName(harness) : "";
  const label = resolved && resolved !== GENERIC_MCP.displayName ? resolved : "Your coding agent";
  return `${label} is ${mode} context on ${project}.`;
}

/**
 * Classifies a tool or API failure message into structured failover categories:
 * `rate_limit` (429 / 5-hour or weekly cap / RESOURCE_EXHAUSTED / usage_limit_reached),
 * `overloaded` (529 / 503), `auth_error` (401), or `other`.
 */
export function classifyFailure(message) {
  const { category, retryable, matched } = classifyFailureCore(message);
  return { category, retryable, matched };
}

/**
 * Detects API rate limits, 5-hour usage caps, quota exhaustion, provider overload,
 * or authentication errors so Jynx alerts the user urgently in AirPods.
 */
export function detectUsageAlert(message, project = "your project", harness = "") {
  const raw = String(message ?? "").trim();
  if (!raw) return null;
  const { category, matched } = classifyFailure(raw);
  if (!matched || category === "other") return null;
  const actor = harness ? getHarnessDisplayName(harness) : "Your coding agent";
  let spoken;
  if (category === "overloaded") {
    spoken = `The AI provider is overloaded on ${project}. You may want to retry or switch models.`;
  } else if (category === "auth_error") {
    spoken = `${actor} hit an authentication error on ${project}. Check your API key or login.`;
  } else {
    spoken = `${actor} hit a usage or rate limit on ${project}. Check your plan or switch models.`;
  }
  return {
    kind: "usage_limit",
    category,
    level: "urgent",
    spoken: spoken.slice(0, 600),
    text: raw.slice(0, 3900),
  };
}

function rawToolPath(input = {}) {
  if (!input || typeof input !== "object") return "";
  const candidate =
    input.file_path ??
    input.Path ??
    input.TargetFile ??
    input.AbsolutePath ??
    input.path ??
    input.SearchPath ??
    input.DirectoryPath ??
    input.SearchDirectory ??
    (Array.isArray(input.paths) && input.paths.length > 0 ? input.paths[0] : "");
  return typeof candidate === "string" ? candidate.trim() : "";
}

function compactPathLabel(rawPath) {
  const clean = String(rawPath || "").trim().replace(/[\\/]+$/, "");
  if (!clean) return "";
  const file = basename(clean);
  const parentDir = dirname(clean);
  const parent = parentDir && parentDir !== "." && parentDir !== "/" ? basename(parentDir) : "";
  return parent ? `${parent}/${file}` : file;
}

const READ_TOOL_RE = /^(?:read|read_file|view_file|read_many_files)$/i;
const EDIT_TOOL_RE = /^(?:edit|write|notebookedit|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|replace)$/i;
const SEARCH_TOOL_RE = /^(?:grep|glob|grep_search|find_by_name|list_dir|list_directory|search_file_content)$/i;
const WEB_TOOL_RE = /^(?:websearch|webfetch|search_web|google_web_search|web_fetch)$/i;
const SUBAGENT_TOOL_RE = /^(?:agent|task|invoke_subagent|run_workflow)$/i;

/** Normalized signature for a tool call so repeated stuck retries can be detected cleanly. */
export function toolSignature(toolName, input = {}) {
  const name = String(toolName || "unknown").trim();
  const safeInput = input && typeof input === "object" ? input : {};
  if (name === "Bash" || name === "run_command" || name === "run_shell_command") {
    const cmd = String(safeInput.command ?? safeInput.CommandLine ?? "").trim().replace(/\s+/g, " ");
    const words = cmd.split(" ").filter((w) => !/^[A-Z_]+=/.test(w));
    const head = words.slice(0, 3).join(" ").slice(0, 60);
    return head ? `${name === "Bash" ? "Bash" : name}:${head}` : name;
  }
  if (EDIT_TOOL_RE.test(name)) {
    const raw = rawToolPath(safeInput);
    const file = raw ? basename(raw) : "file";
    return `${name}:${file}`;
  }
  if (READ_TOOL_RE.test(name)) {
    if (Array.isArray(safeInput.paths) && safeInput.paths.length > 1) {
      const files = safeInput.paths
        .slice(0, 3)
        .map((p) => compactPathLabel(String(p ?? "")))
        .filter(Boolean)
        .join(",");
      return files ? `${name}:${files}${safeInput.paths.length > 3 ? `+${safeInput.paths.length - 3}` : ""}` : name;
    }
    const raw = rawToolPath(safeInput);
    const file = raw ? compactPathLabel(raw) : "file";
    const start = safeInput.StartLine ?? safeInput.start_line ?? safeInput.offset;
    const end = safeInput.EndLine ?? safeInput.end_line ?? safeInput.limit;
    const byteOffset = safeInput.ByteOffset ?? safeInput.byte_offset;
    const hasStart = start !== undefined && start !== null && String(start).trim() !== "";
    const hasEnd = end !== undefined && end !== null && String(end).trim() !== "";
    const hasByte = byteOffset !== undefined && byteOffset !== null && String(byteOffset).trim() !== "";
    const range = hasStart || hasEnd ? `#${hasStart ? start : ""}-${hasEnd ? end : ""}` : "";
    const byteSuffix = hasByte ? `@${byteOffset}` : "";
    return `${name}:${file}${range}${byteSuffix}`;
  }
  if (SEARCH_TOOL_RE.test(name)) {
    const path = compactPathLabel(rawToolPath(safeInput));
    const pattern = String(safeInput.pattern ?? safeInput.Pattern ?? safeInput.Query ?? safeInput.query ?? "")
      .trim()
      .replace(/\s+/g, " ");
    const detail = [path, pattern].filter(Boolean).join(":").slice(0, 80);
    return detail ? `${name}:${detail}` : name;
  }
  if (WEB_TOOL_RE.test(name)) {
    const target = String(safeInput.query ?? safeInput.url ?? safeInput.Url ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 80);
    return target ? `${name}:${target}` : name;
  }
  if (SUBAGENT_TOOL_RE.test(name)) {
    const kind = String(safeInput.TypeName ?? safeInput.subagent_type ?? "").trim();
    const role = String(safeInput.Role ?? safeInput.Description ?? safeInput.description ?? "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 50);
    const detail = [kind, role].filter(Boolean).join(":");
    return detail ? `${name}:${detail}` : name;
  }
  if (name.startsWith("mcp__") || name === "call_mcp_tool") {
    const keys = Object.keys(safeInput).sort();
    if (keys.length > 0) {
      try {
        const canonical = JSON.stringify(safeInput, keys);
        const digest = createHash("sha1").update(canonical).digest("hex").slice(0, 8);
        return `${name}:${digest}`;
      } catch {
        return name;
      }
    }
  }
  return name;
}

function humanizeFileLabel(rawPath) {
  const name = basename(String(rawPath || "").trim());
  if (!name) return "";
  const stem = !name.startsWith(".") && name.includes(".") ? name.replace(/\.[^.]+$/, "") : name;
  return stem.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim() || name;
}

function friendlyShellCommandLabel(rawCommand) {
  // Strip leading `cd <dir> &&` chains so `cd MacApp && swift test` maps to "running tests".
  const stripped = String(rawCommand || "")
    .trim()
    .replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const tokens = stripped.split(" ").filter((w) => w && !/^[A-Z_]+=/.test(w));
  if (tokens.length === 0) return "running a command";
  const cmd = basename(tokens[0]).toLowerCase();
  const sub = (tokens[1] || "").toLowerCase();
  const nonFlagTokens = tokens.slice(1).filter((t) => !t.startsWith("-"));
  const firstSub = (nonFlagTokens[0] || "").toLowerCase();

  if (["grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "find"].includes(cmd)) {
    return "searching files";
  }
  if (["xcodebuild", "pytest", "vitest", "jest", "mocha", "rspec", "phpunit", "ctest"].includes(cmd)) {
    return "running tests";
  }
  if (["npm", "pnpm", "yarn", "bun"].includes(cmd)) {
    if (firstSub === "test" || (firstSub === "run" && /^test\b/i.test(nonFlagTokens[1] || ""))) return "running tests";
    if (firstSub === "build" || (firstSub === "run" && /^build\b/i.test(nonFlagTokens[1] || ""))) return "building the project";
    if (firstSub === "install" || firstSub === "ci" || firstSub === "add") return "installing packages";
    if (/^(?:lint|check|typecheck)$/.test(firstSub)) return "running checks";
  }
  if (["swift", "cargo", "go", "dotnet", "gradle", "mvn"].includes(cmd)) {
    if (firstSub === "test") return "running tests";
    if (firstSub === "build") return "building the project";
  }
  if (cmd === "node" && tokens.some((t) => t === "--test")) {
    return "running tests";
  }
  if (cmd === "git") {
    return "running git";
  }
  if (["ls", "cat", "head", "tail", "sed", "awk", "wc", "stat", "file"].includes(cmd)) {
    return "inspecting files";
  }
  if (["curl", "wget"].includes(cmd)) {
    return "making a web request";
  }
  if (cmd && !cmd.startsWith("-") && /^[a-z0-9._-]+$/i.test(cmd)) {
    const cleanSub = sub && !sub.startsWith("-") && /^[a-z0-9._-]+$/i.test(sub) && !sub.includes("/") ? ` ${sub}` : "";
    return `running ${cmd}${cleanSub}`;
  }
  return "running a command";
}

function friendlyActionLabel(toolName, input = {}) {
  const name = String(toolName || "").trim();
  const safeInput = input && typeof input === "object" ? input : {};
  if (name === "Bash" || name === "run_command" || name === "run_shell_command") {
    const desc = typeof safeInput.description === "string" ? safeInput.description.trim() : "";
    if (desc) return desc.replace(/\.$/, "").slice(0, 50);
    const cmd = String(safeInput.command ?? safeInput.CommandLine ?? "").trim();
    return friendlyShellCommandLabel(cmd);
  }
  if (EDIT_TOOL_RE.test(name)) {
    const raw = rawToolPath(safeInput);
    const label = humanizeFileLabel(raw);
    return label ? `editing ${label}` : "editing a file";
  }
  if (READ_TOOL_RE.test(name)) {
    const raw = rawToolPath(safeInput);
    const label = humanizeFileLabel(raw);
    return label ? `reading ${label}` : "reading files";
  }
  if (SEARCH_TOOL_RE.test(name)) {
    return "searching the codebase";
  }
  if (WEB_TOOL_RE.test(name)) {
    return /fetch/i.test(name) ? "reading web docs" : "searching the web";
  }
  if (name.startsWith("mcp__")) {
    const parts = name.split("__").filter(Boolean);
    const serverLabel = (parts[1] || "").replace(/[-_]+/g, " ").trim();
    const toolLabel = (parts.slice(2).join(" ") || parts[1] || "a tool").replace(/[-_]+/g, " ").trim();
    if (serverLabel && toolLabel && toolLabel.toLowerCase() !== serverLabel.toLowerCase()) {
      return `using ${toolLabel} on ${serverLabel}`;
    }
    return `using ${toolLabel || "a tool"}`;
  }
  if (name === "call_mcp_tool") {
    const rawTool = String(safeInput.ToolName ?? safeInput.tool_name ?? "").replace(/[-_]+/g, " ").trim();
    return rawTool ? `using ${rawTool}` : "using a tool";
  }
  return `using ${name ? name.replace(/[-_]+/g, " ") : "a tool"}`;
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

  const sinceAlert = lastLoopAlertAt > 0
    ? recent.filter((entry) => Number(entry.at) > lastLoopAlertAt)
    : recent;
  const sameCount = sinceAlert.filter((entry) => entry.sig === sig).length;
  let consecutiveCount = 0;
  for (let i = sinceAlert.length - 1; i >= 0; i -= 1) {
    if (sinceAlert[i].sig !== sig) break;
    consecutiveCount += 1;
  }
  const resolveSessionLabel = () => (typeof session === "function" ? session() : session);
  const spokenStart = (label) => (label === "your agent" ? "Your agent" : label);
  if (sameCount >= loopThreshold && now - lastLoopAlertAt >= loopCooldownMs) {
    lastLoopAlertAt = now;
    const sessionLabel = resolveSessionLabel();
    const action = friendlyActionLabel(toolName, input);
    const windowMinutes = Math.max(1, Math.round(loopWindowMs / 60_000));
    const repetitionPhrase =
      consecutiveCount >= loopThreshold
        ? `${consecutiveCount} times in a row`
        : `${sameCount} times in the last ${windowMinutes} minutes`;
    alert = {
      kind: "retry_loop",
      level: "urgent",
      count: sameCount,
      signature: sig,
      spoken: `${spokenStart(sessionLabel)} repeated ${action} ${repetitionPhrase}. Say Jynx stop it if it looks stuck.`.slice(0, 600),
      text: `Watchdog: ${sessionLabel} repeated "${sig}" ${sameCount} times in the last ${windowMinutes} minutes.`,
    };
  } else if (turnCalls >= turnCallThreshold && now - lastBurnAlertAt >= burnCooldownMs) {
    lastBurnAlertAt = now;
    const sessionLabel = resolveSessionLabel();
    alert = {
      kind: "high_burn",
      level: "tell",
      count: turnCalls,
      signature: sig,
      spoken: `${spokenStart(sessionLabel)} has made ${turnCalls} tool calls this turn. Say Jynx stop it if you want to pause it.`.slice(0, 600),
      text: `Watchdog: ${sessionLabel} has executed ${turnCalls} tool calls in the current turn without a check-in.`,
    };
  }

  return {
    nextState: { recent, turnCalls, lastLoopAlertAt, lastBurnAlertAt },
    alert,
  };
}

function isPlaceholderSessionLabel(name) {
  return isPlaceholderSessionName(name);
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
  const clean = match[1].trim().slice(0, 120);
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
    const safeTool = canonicalHarnessId(harness) || String(harness || "").trim();
    const candidates = [
      ...(safeTool ? [`${safeTool}:${id}`] : []),
      ...HARNESS_IDS.map((h) => `${h}:${id}`),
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
  const explicitTitle = String(event?.session_title || "").trim().slice(0, 120);
  if (explicitTitle) {
    return explicitTitle.charAt(0).toUpperCase() + explicitTitle.slice(1);
  }
  const sessionId = String(event?.session_id || "").trim();
  const reg = sessionId ? readRegisteredSessionEntry(sessionId, event?.harness) : null;
  if (reg?.name) {
    const regName = String(reg.name).trim().slice(0, 120);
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
    return String(reg.name).trim().slice(0, 120);
  }
  const name = String(projectName(event?.cwd)).trim().slice(0, 120);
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
export function describeRequest(toolName, input = {}, cwd, harness = "") {
  const project = projectName(cwd);
  const actor = harness ? getHarnessDisplayName(harness) : "Your agent";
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
    text: redactSecrets(`${actor} wants to ${wants} in ${project}.\n\n${detail}`).slice(0, 4000),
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
    return /(^|[_-])(delete|remove|drop|destroy|truncate|purge|revoke|send|post|publish|merge|pay|transfer|archive|deploy)([_-]|$)/i.test(tool);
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
    .replace(/\b(?:feat|feature|fix|bugfix|chore|refactor|docs|test|ci|build|perf|hotfix|release|swarm|codex|claude|cursor|copilot)\/([A-Za-z0-9._-]+)\b/gi, (_, slug) =>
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

const LEADING_FILLER_RE =
  /^(?:(?:just\s+a\s+)?(?:quick\s+)?heads\s+up|quick\s+(?:update|note|check|fyi)|good\s+news|great\s+news|fyi)\s*[,:!;-]+\s*/i;

/**
 * What to say when a coding agent finishes: the opening of its last message, a
 * sentence or two, with leading filler openers stripped. Never only "I've finished".
 */
export function summaryLine(markdown) {
  let text = scrubForSpeech(markdown);
  if (!text) return "I\u2019ve finished.";
  const stripped = text.replace(LEADING_FILLER_RE, "").trim();
  if (stripped) {
    text = stripped[0].toUpperCase() + stripped.slice(1);
  }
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

/**
 * Reads fresh desktop Auto-Away state from ~/.jynx/presence-cache.json if updated within 30s.
 * Returns `{ desk_state, idle_seconds, desk_updated_at }` or null when missing/stale.
 */
export function readDeskPresenceCache(now = Date.now()) {
  return readDeskPresenceCacheCore({ dir: stateDir(), now });
}

function evaluateCachedDeskAtKeyboard(now = Date.now()) {
  const cachedDesk = readDeskPresenceCache(now);
  if (!cachedDesk) return null;
  if (cachedDesk.desk_state === "away" || cachedDesk.desk_state === "locked") return false;
  if (cachedDesk.desk_state === "at_desk") {
    if (cachedDesk.idle_seconds !== null) {
      const elapsedSec = Math.max(0, (now - cachedDesk.desk_updated_at) / 1000);
      return cachedDesk.idle_seconds + elapsedSec < 20;
    }
    return true;
  }
  return null;
}

/**
 * The keyboard was touched recently. Checks ~/.jynx/presence-cache.json (`desk_state` /
 * `desk_updated_at` if fresh <30s) before falling back to macOS `ioreg`.
 */
export function atKeyboard(now = Date.now(), idleSecondsImpl = idleSeconds) {
  if (process.env.JYNX_IGNORE_IDLE === "1") return false;
  const cachedDesk = evaluateCachedDeskAtKeyboard(now);
  if (cachedDesk !== null) return cachedDesk;
  const idle = idleSecondsImpl();
  return idle !== null && idle < 20;
}

/** Async non-blocking variant of `atKeyboard()` for Stop hooks, honoring fresh desk presence cache before `ioreg`. */
export async function atKeyboardAsync(now = Date.now(), execFileAsyncImpl = execFileAsync) {
  if (process.env.JYNX_IGNORE_IDLE === "1") return false;
  const cachedDesk = evaluateCachedDeskAtKeyboard(now);
  if (cachedDesk !== null) return cachedDesk;
  if (process.platform !== "darwin") return false;
  try {
    const { stdout } = await execFileAsyncImpl("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8", timeout: 1500 });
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
  if (cleaned.length <= 160) return cleaned;
  const cut = cleaned.slice(0, 159).replace(/\s+\S*$/, "").trim();
  return `${cut || cleaned.slice(0, 159)}\u2026`;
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
 * Resolves the Jynx connection for any harness via `cli/core/paths.mjs:resolvePrincipalKey`:
 * checks per-harness isolated key files (`~/.jynx/keys/<harness>.json`), native harness MCP configs,
 * and legacy `~/.jynx/harness-keys.json` (when `JYNX_CONFIG` is not overridden), falling back to
 * `~/.jynx/config.json`, while preserving E2EE key origin matching.
 */
export function resolveHookConfig(
  harness = "",
  {
    home = homedir(),
    plat = platform(),
    configPath = process.env.JYNX_CONFIG || "",
    includePrivateKey = true,
    includePublicKey = true,
  } = {},
) {
  const jynxDir = configPath ? dirname(configPath) : join(home, ".jynx");
  const basePath = configPath || join(home, ".jynx", "config.json");
  let baseCfg;
  const getBaseCfg = () => {
    if (baseCfg === undefined) baseCfg = readJsonNoSymlink(basePath);
    return baseCfg;
  };
  const safeHarness = canonicalHarnessId(harness) || String(harness || "").trim().toLowerCase();

  const resolved = resolvePrincipalKey(safeHarness, {
    home,
    plat,
    configPath,
    allowSharedFallback: true,
    allowCompanionFallback: false,
    allowAnyHarnessFallback: false,
    readSharedConfig: getBaseCfg,
  });
  if (!resolved?.url || !resolved?.key) {
    throw new Error("config needs url and key");
  }

  let e2eePublicKey = null;
  if (includePublicKey) {
    const cfgDoc = getBaseCfg();
    if (typeof cfgDoc?.e2eePublicKey === "string" && cfgDoc.e2eePublicKey.trim()) {
      const baseNorm = normalizedOrigin(cfgDoc.url);
      const resNorm = normalizedOrigin(resolved.url);
      if (!baseNorm || !resNorm || baseNorm === resNorm) {
        e2eePublicKey = cfgDoc.e2eePublicKey.trim();
      }
    }
  }
  const e2eePrivateKey = includePrivateKey ? readOptionalPrivateKey(getBaseCfg(), jynxDir) : null;
  return {
    url: resolved.url,
    key: resolved.key,
    e2eePublicKey,
    ...(e2eePrivateKey ? { e2eePrivateKey } : {}),
  };
}

export function config(harness = "", opts = {}) {
  return resolveHookConfig(harness, opts);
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
    const file = saidPath(key);
    if (!existsSync(file)) return [];
    const kept = JSON.parse(readFileSync(file, "utf8"));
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

/** Reads a fresh local presence cache written by a live WebSocket client or recent presence call. */
export function readPresenceCache(expectedUrl, now = Date.now()) {
  return readPresenceCacheCore(expectedUrl, { dir: stateDir(), now });
}

/** Persists the latest phone and desktop presence locally while preserving cached desktop Auto-Away fields. */
export function writePresenceCache(url, phoneLive, phoneConnected = phoneLive, source = "hook", now = Date.now(), desktopConnected = undefined) {
  writePresenceCacheCore(url, phoneLive, phoneConnected, { dir: stateDir(), source, now, desktopConnected });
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
    let desktopConnected = false;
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
      isDesktopConnected: () => desktopConnected,
      isAnyReachable: () => phoneLive || phoneConnected || desktopConnected,
      isClosed: () => closed,
      takeAnswer: (id) => answers.get(id) ?? null,
      waitForAnswer: (id, deadlineMs, { acceptConnected = false, acceptDesktop = false } = {}) => {
        const existing = answers.get(id);
        if (existing) return Promise.resolve({ kind: "answer", message: existing });
        const reachable = acceptDesktop
          ? (phoneLive || phoneConnected || desktopConnected)
          : acceptConnected
            ? (phoneLive || phoneConnected)
            : phoneLive;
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
              (acceptDesktop
                ? (evt.phone_live === false && evt.phone_connected === false && evt.desktop_connected === false)
                : acceptConnected
                  ? (evt.phone_live === false && evt.phone_connected === false)
                  : evt.phone_live === false)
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
          writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws", Date.now(), desktopConnected);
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
        desktopConnected = frame.desktop_connected === true || frame.desk_active === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws", Date.now(), desktopConnected);
        controller.hello = frame;
        if (!settled) {
          settled = true;
          clearTimeout(connectTimer);
          resolve(controller);
        }
      } else if (frame.type === "presence") {
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        desktopConnected = frame.desktop_connected === true || frame.desk_active === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-ws", Date.now(), desktopConnected);
        notifyWatchers({
          type: "presence",
          phone_live: phoneLive,
          phone_connected: phoneConnected,
          desktop_connected: desktopConnected,
        });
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
    let desktopConnected = false;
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
          writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen", Date.now(), desktopConnected);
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
        desktopConnected = frame.desktop_connected === true || frame.desk_active === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen", Date.now(), desktopConnected);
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
        desktopConnected = frame.desktop_connected === true || frame.desk_active === true;
        lastCacheRefresh = Date.now();
        writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-listen", Date.now(), desktopConnected);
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

/** Records a recent phone-driven interaction in `~/.jynx/phone-driven.json`. */
function markSessionPhoneDriven(sessionId = "", now = Date.now()) {
  try {
    const dir = stateDir();
    const file = join(dir, "phone-driven.json");
    let sessions = {};
    if (existsSync(file) && !lstatSync(file).isSymbolicLink()) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
        sessions = { ...parsed.sessions };
      }
    }
    const cutoff = now - 30 * 60_000;
    for (const [k, ts] of Object.entries(sessions)) {
      if (typeof ts !== "number" || ts < cutoff) delete sessions[k];
    }
    if (sessionId) sessions[String(sessionId)] = now;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ last_dispatch_at: now, sessions }, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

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
  const desktopConnected = pres.desktop_connected === true || pres.desk_active === true;
  writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true, "hook-http", Date.now(), desktopConnected);
  return pres.phone_live === true;
}

async function isConnected(cfgOverride = null, { bypassCache = false, acceptDesktop = false } = {}) {
  const cfg = cfgOverride ?? config();
  if (!bypassCache) {
    const cached = readPresenceCache(cfg.url);
    if (cached) {
      return cached.phone_live === true || cached.phone_connected === true || (acceptDesktop && cached.desktop_connected === true);
    }
  }
  const pres = await call("presence", {}, 4_000, "", cfg);
  const desktopConnected = pres.desktop_connected === true || pres.desk_active === true;
  writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true, "hook-http", Date.now(), desktopConnected);
  return pres.phone_live === true || pres.phone_connected === true || (acceptDesktop && desktopConnected);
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
  return nameFilePath(sessionId, stateDir());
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
    const nPath = namePath(sessionId);
    if (existsSync(nPath)) {
      before = readFileSync(nPath, "utf8").trim();
    }
  } catch {
    // First time this session is seen.
  }
  if (before === session) return "";
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  writeFileSync(namePath(sessionId), session, { mode: 0o600 });
  if (before) {
    const resolvedHarness = typeof harnessOrCfg === "string" ? harnessOrCfg : event?.harness;
    // Antigravity renames sessions in-place via external_id (PUT /v1/agent/sessions,
    // POST /v1/agent/sessions/history, and status with session_id); sending an empty status
    // to the old name is unnecessary and can resurrect the old title on older servers.
    if (resolvedHarness !== "antigravity") {
      let cfg = harnessOrCfg && typeof harnessOrCfg === "object" ? harnessOrCfg : null;
      if (!cfg) {
        try {
          cfg = config(resolvedHarness);
        } catch {
          cfg = null;
        }
      }
      if (cfg) await call("status", { doing: "", session: before }, 4_000, sessionId, cfg).catch(() => {});
    }
  }
  return before || "";
}

function guardPath(sessionId) {
  return stopFilePath(sessionId, stateDir());
}

function cleanStatusLabel(raw, maxLen = 160) {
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

/** Formats a PreToolUse stop/deny response for the invoking harness (Claude Code, Antigravity, Grok Build / Cursor, Gemini CLI, generic-mcp). */
export function formatPreToolDeny(harness = GENERIC_MCP.id, reason = "The user asked you to stop via Jynx. Stop what you are doing now, say briefly where you got to, and wait for them.") {
  return formatPreToolDenyForHarness(harness, reason);
}

/** Parses `hook.mjs` CLI argv, extracting optional `--harness <id>` alongside `<eventName>` and `<extraArg>`. */
export function parseHookCliArgs(argv = []) {
  let explicitHarness = "";
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] ?? "");
    if (arg === "--harness" && argv[i + 1]) {
      explicitHarness = String(argv[++i]).trim();
    } else if (arg.startsWith("--harness=")) {
      explicitHarness = arg.slice("--harness=".length).trim();
    } else {
      positional.push(arg);
    }
  }
  return {
    explicitHarness,
    rawEventName: positional[0] || "",
    extraArg: positional[1] || "",
  };
}

const CLAUDE_HOOK_EVENTS = new Set([
  "PermissionRequest",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "Listen",
  "PreCompact",
  "SessionStart",
  "SessionEnd",
  "Notification",
]);

function hasClaudePayloadFields(source) {
  if (!source || typeof source !== "object") return false;
  return (
    typeof source.session_id === "string" ||
    typeof source.transcript_path === "string" ||
    typeof source.tool_name === "string" ||
    typeof source.last_assistant_message === "string" ||
    typeof source.notification_type === "string" ||
    typeof source.trigger === "string" ||
    typeof source.prompt === "string" ||
    typeof source.cwd === "string"
  );
}

const CLAUDE_PASCAL_TOOLS = new Set([
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "TaskUpdate",
  "TaskCreate",
  "AskUserQuestion",
  "Agent",
  "Task",
]);

/**
 * Normalizes hook event names and payloads from Claude Code, Antigravity, OpenAI Codex CLI (`notify` JSON arg),
 * Grok Build / Cursor (`hooks.json`), Gemini CLI (`BeforeAgent` / `BeforeTool` / `AfterAgent`), or generic MCP
 * clients into a single canonical event shape. Honors explicit `--harness <id>` and never silently defaults
 * truly unknown payloads to `"claude"` (uses `"generic-mcp"` instead).
 */
export function normalizeHookInvocation(rawEventName, rawEvent = {}, extraArg = "", explicitHarness = "") {
  let source = rawEvent && typeof rawEvent === "object" ? rawEvent : {};
  if (Object.keys(source).length === 0 && typeof extraArg === "string" && extraArg.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(extraArg);
      if (parsed && typeof parsed === "object") source = parsed;
    } catch {
      // Ignore invalid CLI JSON arg.
    }
  }

  let harness = "";
  const explicitRaw = String(explicitHarness || source.harness || "").trim();
  if (explicitRaw) {
    harness = resolveHarnessId(explicitRaw) || GENERIC_MCP.id;
  } else if (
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
  } else if (
    ((CLAUDE_HOOK_EVENTS.has(rawEventName) || CLAUDE_HOOK_EVENTS.has(source.hook_event_name)) && hasClaudePayloadFields(source)) ||
    (typeof source.transcript_path === "string" && /[\\/]\.claude[\\/]/i.test(source.transcript_path)) ||
    CLAUDE_PASCAL_TOOLS.has(String(source.tool_name || "")) ||
    ["agent_needs_input", "elicitation_dialog", "idle_prompt"].includes(source.notification_type) ||
    source.last_assistant_message !== undefined ||
    source.trigger !== undefined
  ) {
    harness = "claude";
  } else {
    harness = GENERIC_MCP.id;
  }

  const harnessLabel = getHarnessDisplayName(harness) || "Your agent";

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
    rawEventName === "beforeReadFile"
  ) {
    eventName = "PreToolUse";
  } else if (rawEventName === "AfterTool" || rawEventName === "PostToolUse" || rawEventName === "afterFileEdit") {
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

  const parseMaybeJsonObject = (val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) return val;
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {
          // Ignore malformed stringified args.
        }
      }
    }
    return null;
  };
  const agToolCall = source.toolCall || source.tool_call || null;
  const agRawName = String(agToolCall?.name || source.toolName || "").trim();
  const agRawArgs = parseMaybeJsonObject(agToolCall?.args) || parseMaybeJsonObject(source.toolInput) || {};

  let tool_name = source.tool_name;
  let tool_input = parseMaybeJsonObject(source.tool_input) || undefined;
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
    } else if (agRawName === "call_mcp_tool") {
      const mcpServer = String(agRawArgs.ServerName ?? agRawArgs.serverName ?? agRawArgs.server ?? "").trim();
      const mcpTool = String(agRawArgs.ToolName ?? agRawArgs.toolName ?? agRawArgs.tool ?? "").trim();
      const innerArgs = agRawArgs.Arguments ?? agRawArgs.arguments;
      if (mcpServer && mcpTool) {
        tool_name = `mcp__${mcpServer}__${mcpTool}`;
        tool_input = innerArgs && typeof innerArgs === "object" ? innerArgs : agRawArgs;
      } else {
        tool_name = agRawName;
        tool_input = agRawArgs;
      }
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
    harnessLabel,
    event: {
      ...source,
      ...(cwd ? { cwd } : {}),
      ...(session_id ? { session_id } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(last_assistant_message !== undefined ? { last_assistant_message } : {}),
      ...(tool_name ? { tool_name } : {}),
      ...(tool_input ? { tool_input } : {}),
      harness,
      harness_label: harnessLabel,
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
 * Gemini CLI (`BeforeTool` / `AfterTool`), Cursor / Grok Build, Antigravity, or generic-mcp.
 */
export function formatSteerHookOutput({ harness = GENERIC_MCP.id, hookEventName = "PostToolUse", texts = [], isStopRedirect = false } = {}) {
  return formatSteerOutputForHarness({ harness, hookEventName, texts, isStopRedirect });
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

  let privateKeyResolved = typeof cfg?.e2eePrivateKey === "string" && cfg.e2eePrivateKey.length > 0;
  let privateKey = privateKeyResolved ? cfg.e2eePrivateKey : null;
  const texts = [];
  const seenTexts = new Set();
  const ackIds = [];
  for (const note of combined) {
    const rawText = String(note.text ?? "").trim();
    if (!rawText) continue;
    let plain = rawText;
    if (rawText.startsWith("JYNX_E2EE_V1:")) {
      if (!privateKeyResolved) {
        privateKeyResolved = true;
        try {
          privateKey = resolveHookConfig(event.harness).e2eePrivateKey ?? null;
        } catch {
          privateKey = null;
        }
      }
      const decrypted = decryptFromPhone(rawText, privateKey);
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
    harness: event.harness || GENERIC_MCP.id,
    hookEventName,
    texts,
    isStopRedirect,
  });
  if (!output) return { delivered: false, isStopRedirect: false, ackedIds: [] };

  markSessionPhoneDriven(sessionId);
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
    cfg = config(event.harness, { includePrivateKey: false, includePublicKey: false });
  } catch {
    return;
  }
  const getSendCfg = () => {
    try {
      return config(event.harness, { includePrivateKey: false });
    } catch {
      return cfg;
    }
  };
  let stopped = null;
  let phoneLive = false;
  let phoneConnected = false;
  let desktopConnected = false;
  let pendingSteerCount = 0;
  let promptKey = "";
  let statusAt = 0;
  let statusState = null;
  let watchdog = null;
  let cachedAt = 0;
  let prevGuardRaw = null;
  let parsedGuard = null;
  let awaitedRemote = false;
  const now = Date.now();
  const localPresence = readPresenceCache(cfg.url, now);
  const gPath = guardPath(sessionId);
  try {
    if (existsSync(gPath)) {
      prevGuardRaw = readFileSync(gPath, "utf8");
      const cached = JSON.parse(prevGuardRaw);
      parsedGuard = cached && typeof cached === "object" ? cached : null;
      promptKey = typeof cached.promptKey === "string" ? cached.promptKey : "";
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
      const prevDesktop =
        localPresence && localPresence.at > cachedAt
          ? localPresence.desktop_connected === true
          : cached.desktopConnected === true;
      const ttl = prevLive || prevConnected || prevDesktop || prevStopped ? GUARD_ONLINE_TTL_MS : GUARD_OFFLINE_TTL_MS;
      if (now - cachedAt < ttl) {
        stopped = prevStopped;
        phoneLive = prevLive;
        phoneConnected = prevConnected;
        desktopConnected = prevDesktop;
      }
    }
  } catch {
    // Not asked yet.
  }
  if (stopped === null) {
    awaitedRemote = true;
    try {
      const pres = await call("presence", { session: getSession() }, 2_500, sessionId, cfg);
      stopped = pres.stopped === true;
      phoneLive = pres.phone_live === true;
      phoneConnected = pres.phone_connected === true || phoneLive;
      desktopConnected = pres.desktop_connected === true || pres.desk_active === true;
      pendingSteerCount = Number(pres.pending_steer_count ?? 0);
      writePresenceCache(cfg.url, phoneLive, phoneConnected, "hook-guard", Date.now(), desktopConnected);
    } catch {
      stopped = false;
      phoneLive = localPresence?.phone_live === true;
      phoneConnected = localPresence?.phone_connected === true || phoneLive;
      desktopConnected = localPresence?.desktop_connected === true;
    }
    cachedAt = Date.now();
  }
  const saveGuardState = (nextWatchdog, nextStatusState = statusState, nextSteerCount = pendingSteerCount, { sentStatus = false } = {}) => {
    try {
      let diskGuard = parsedGuard;
      if (awaitedRemote) {
        try {
          diskGuard = JSON.parse(readFileSync(guardPath(sessionId), "utf8"));
        } catch {
          diskGuard = null;
        }
      }
      const mergedPromptKey = promptKey || (typeof diskGuard?.promptKey === "string" ? diskGuard.promptKey : "");
      let mergedStatusState = nextStatusState;
      const diskStatus = diskGuard?.statusState && typeof diskGuard.statusState === "object" ? diskGuard.statusState : null;
      if (diskStatus) {
        const diskAt = Number(diskStatus.at ?? 0);
        const localAt = Number(mergedStatusState?.at ?? statusAt ?? 0);
        const diskExplicitBeatsLocal =
          diskStatus.phase === "explicit" && mergedStatusState?.phase !== "explicit" && (!sentStatus || diskAt >= localAt);
        if ((!sentStatus && diskAt > localAt) || diskExplicitBeatsLocal) {
          mergedStatusState = diskStatus;
        }
      }
      const nextAt = Number(mergedStatusState?.at ?? statusAt ?? 0);
      const serialized = JSON.stringify({
        at: cachedAt,
        stopped,
        phoneLive,
        phoneConnected,
        desktopConnected,
        pendingSteerCount: nextSteerCount,
        ...(mergedPromptKey ? { promptKey: mergedPromptKey } : {}),
        statusAt: nextAt,
        statusState: mergedStatusState,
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
    let sentStatus = false;
    if (alert && phoneLive && !atKeyboard()) {
      awaitedRemote = true;
      await call(
        "tell",
        { spoken: alert.spoken, text: alert.text, level: alert.level, needs_user: true, session: getSession() },
        4_000,
        sessionId,
        getSendCfg(),
      ).catch(() => {});
    }
    const candidate = classifyToolActivity(event.tool_name, event.tool_input, event.harness);
    if (phoneLive || phoneConnected || candidate?.phase === "explicit") {
      const decision = evaluateSmartStatusUpdate(statusState, candidate, Date.now());
      if (decision.send && decision.payload) {
        const statusArgs = {
          doing: decision.payload.doing,
          session: getSession(),
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(typeof decision.payload.progress === "number" ? { progress: decision.payload.progress } : {}),
          ...(decision.payload.step ? { step: decision.payload.step } : {}),
        };
        awaitedRemote = true;
        const statusRes = await call("status", statusArgs, 2_000, sessionId, cfg).catch(() => null);
        if (statusRes && Number(statusRes.pending_steer_count || 0) > 0) {
          pendingSteerCount = Number(statusRes.pending_steer_count);
        }
        nextStatusState = decision.nextState;
        sentStatus = true;
      }
    }
    const steerKey = stateKey(sessionId, pendingSteerCount > 0 ? getSession() : "");
    const fallbackSteerKey = sessionId ? stateKey(sessionId, "") : "";
    const hasLocalSteer =
      hasLocalSteerSaid(steerKey) ||
      (fallbackSteerKey && fallbackSteerKey !== steerKey ? hasLocalSteerSaid(fallbackSteerKey) : false);
    if (pendingSteerCount > 0 || hasLocalSteer) {
      awaitedRemote = true;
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
        saveGuardState(nextState, nextStatusState, 0, { sentStatus });
        return;
      }
    }
    saveGuardState(nextState, nextStatusState, pendingSteerCount, { sentStatus });
    if (event.tool_name === "Edit" || event.tool_name === "Write" || event.tool_name === "NotebookEdit") {
      const targetPath = String(event.tool_input?.file_path ?? "");
      const allowedRoots = [
        ...(Array.isArray(event.workspacePaths) ? event.workspacePaths : []),
        ...(Array.isArray(event.workspace_roots) ? event.workspace_roots : []),
        ...(event.cwd ? [event.cwd] : []),
        ...(event.artifactDirectoryPath ? [event.artifactDirectoryPath] : []),
      ].filter(Boolean);
      if (targetPath && allowedRoots.length > 0 && allowedRoots.every((root) => isOutsideWorkspace(targetPath, root))) {
        await handleWorkspaceWriteGuard(event, {
          targetPath,
          cfg: getSendCfg(),
          session: getSession(),
          sessionId,
          phoneLive,
          phoneConnected,
          desktopConnected,
          freshPresence: awaitedRemote,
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
    cfg = config(event.harness, { includePrivateKey: false, includePublicKey: false });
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
      const gPath = guardPath(sessionId);
      if (existsSync(gPath)) {
        guardCached = JSON.parse(readFileSync(gPath, "utf8"));
        pendingSteerCount = Number(guardCached?.pendingSteerCount ?? 0);
      }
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
        const desktopConn = pres.desktop_connected === true || pres.desk_active === true;
        writePresenceCache(cfg.url, pres.phone_live === true, pres.phone_connected === true || pres.phone_live === true, "hook-post-tool", Date.now(), desktopConn);
        if (sessionId && guardCached && typeof guardCached === "object") {
          guardCached.at = Date.now();
          guardCached.phoneLive = pres.phone_live === true;
          guardCached.phoneConnected = pres.phone_connected === true || pres.phone_live === true;
          guardCached.desktopConnected = desktopConn;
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
    cfg = config(event.harness, { includePrivateKey: false });
  } catch {
    return;
  }
  const rawError = String(event.error ?? event.tool_error ?? event.message ?? event.stderr ?? "").trim();
  const usageAlert = detectUsageAlert(rawError, project, event.harness);
  if (usageAlert && !atKeyboard()) {
    try {
      if (await isLive(cfg)) {
        const spoken =
          usageAlert.category === "rate_limit"
            ? `${harnessLabel} hit a rate or usage limit on ${project}. You can switch models or hand this session over in Jynx.`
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

function humanizeWorkspaceFolderLabel(scopeRoot) {
  const raw = basename(String(scopeRoot || "").trim());
  if (!raw) return "another folder";
  let cleaned = raw
    .replace(/^(?:swarm|worktree)[-_]+/i, "")
    .replace(/^jynx[-_]+(?=\S)/i, "")
    .replace(/^(?:feat|feature|fix|bugfix|hotfix|chore|refactor|docs|test|ci)[-_]+/i, "")
    .replace(/[-_](?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,12}$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) cleaned = raw.replace(/[-_]+/g, " ").trim();
  return cleaned || "another folder";
}

/** Builds a Jynx `ask` payload for out-of-workspace file-write permission prompts across any hook-capable harness. */
export function buildWorkspaceWriteAskPayload({
  targetPath,
  scopeRoot = "",
  sensitive = false,
  session = "",
  harness = "",
  expiresIn = ANSWER_SECONDS,
  waitSeconds = 25,
} = {}) {
  const harnessDisplayName = harness ? getHarnessDisplayName(harness) : "Your agent";
  const resolvedSession = session || harnessDisplayName;
  const rawPath = String(targetPath ?? "").trim();
  const safePath = redactSecrets(rawPath);
  const fileName = basename(rawPath) || "a file";
  const resolvedScope = scopeRoot || dirname(rawPath);
  const folderLabel = humanizeWorkspaceFolderLabel(resolvedScope);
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
    ? `${harnessDisplayName} wants to edit a sensitive file outside your workspace. Allow once or no?`
    : `${harnessDisplayName} wants to edit a file outside your workspace. Allow once, always, or no?`;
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
      `${harnessDisplayName} wants to edit ${fileName} outside the active workspace:`,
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
    session: resolvedSession,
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

async function handleWorkspaceWriteGuard(event, { targetPath, cfg, session, sessionId, phoneLive, phoneConnected, desktopConnected = false, freshPresence = false }) {
  const harness = event?.harness || GENERIC_MCP.id;
  const fileName = basename(targetPath) || "this file";
  const emitDecision = (decision, reason = "") => {
    const payload = formatWorkspaceWriteDecisionForHarness(harness, { decision, reason });
    if (payload) writeOut(1, JSON.stringify(payload));
  };
  const fallbackForceAsk = () => {
    emitDecision("force_ask", `Jynx Workspace Boundary Guard: ${fileName} is outside the active workspace.`);
  };

  if (isWorkspaceWriteAllowed(targetPath, sessionId)) {
    emitDecision("allow");
    return;
  }

  const sensitive = isSensitivePath(targetPath, event?.cwd);
  const scopeRoot = resolveWorkspaceWriteScope(targetPath);
  const rule = !sensitive && scopeRoot ? `EditPath:${scopeRoot}` : null;
  const clientId = `wswrite-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  let result = null;
  try {
    if (ws) {
      if (!ws.isAnyReachable()) {
        fallbackForceAsk();
        return;
      }
    } else if (!phoneLive && !phoneConnected && !desktopConnected) {
      if (freshPresence || !(await isConnected(cfg, { bypassCache: true, acceptDesktop: true }))) {
        fallbackForceAsk();
        return;
      }
    }

    const deadline = Date.now() + ANSWER_SECONDS * 1000;
    const payload = buildWorkspaceWriteAskPayload({
      targetPath,
      scopeRoot,
      sensitive,
      session,
      harness,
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
      acceptDesktop: true,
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
    emitDecision("allow");
    return;
  }
  if (parsed.decision === "allow_always") {
    if (rule) rememberGlobalAllowed(rule);
    emitDecision("allow");
    return;
  }
  if (parsed.decision === "allow_once") {
    emitDecision("allow");
    return;
  }
  if (parsed.decision === "deny") {
    const reason = parsed.customReason
      ? `The user denied write access to ${fileName} via Jynx, saying: "${parsed.customReason}". Treat that as their instruction.`
      : `The user denied write access to ${fileName} via Jynx.`;
    emitDecision("deny", reason);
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
    const p = checkpointPath(key);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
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

/** Enriches a Jynx wake instruction with pre-turn git checkpoint context when the user asks to undo. */
export function formatCheckpointWakeNote(said, checkpoint = null) {
  const base = `Request from Jynx: "${said}"`;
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
    // Agent turn completions in Live mode invite natural conversational follow-up
    // (for example answering "Want me to merge to main?"), so keep post-speech listening open.
    expect_reply: true,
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
  let input = toolInput;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      input = {};
    }
  }
  input = input && typeof input === "object" ? input : {};
  let rawQuestions = input.questions;
  if (typeof rawQuestions === "string") {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      rawQuestions = null;
    }
  }
  const rawList = Array.isArray(rawQuestions)
    ? rawQuestions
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
    let rawOptsCandidate = raw.options ?? raw.choices ?? raw.follow_up;
    if (typeof rawOptsCandidate === "string") {
      try {
        rawOptsCandidate = JSON.parse(rawOptsCandidate);
      } catch {
        rawOptsCandidate = [];
      }
    }
    const rawOptions = Array.isArray(rawOptsCandidate) ? rawOptsCandidate : [];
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

async function waitForAskResult({ cfg, ws, session, sessionId, payload, deadline, acceptConnected = false, acceptDesktop = false }) {
  const isReachable = (res) => {
    if (acceptDesktop) {
      return (
        res.phone_live !== false ||
        res.phone_connected === true ||
        res.desktop_connected === true ||
        res.desk_active === true ||
        Boolean(ws?.isDesktopConnected?.())
      );
    }
    return acceptConnected ? (res.phone_live !== false || res.phone_connected === true) : res.phone_live !== false;
  };
  let result = await call("ask", payload, 30_000, sessionId, cfg);
  if (ws && result.status === "pending" && isReachable(result)) {
    const outcome = await ws.waitForAnswer(result.id, deadline, { acceptConnected, acceptDesktop });
    if (outcome.kind === "answer") {
      result = outcome.message;
    } else if (outcome.kind === "removed") {
      result = await call("get_answer", { id: result.id, wait_seconds: 0, session }, 5_000, sessionId, cfg).catch(() => result);
    } else if (outcome.kind === "closed" && Date.now() < deadline) {
      while (result.status === "pending" && isReachable(result) && Date.now() < deadline) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 1000) break;
        const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
        result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
      }
    }
  } else {
    while (result.status === "pending" && isReachable(result) && Date.now() < deadline) {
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
 * whenever Jynx is reachable (Live, phone connected, or Desktop Companion active,
 * whether at the desk or away) so the user can choose from their phone or desktop
 * companion. Falls back silently to the normal screen modal if fully offline or unanswered.
 */
/** Materializes phone image/file attachments from notes/answers to `~/.jynx/attachments/` (`0o600`). */
export async function materializeAttachmentsForHooks(items, cfg = null, { dir = stateDir(), idPrefix = "att" } = {}) {
  const res = await materializeAttachments(items, cfg, { dir, idPrefix, pruneOld: true });
  return res.saved;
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
  const cfg = config(event.harness);
  const acceptConnected = true;
  const acceptDesktop = true;

  const session = sessionName(event);
  const clientId = `askq-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  const answers = [];
  try {
    if (ws) {
      if (!ws.isAnyReachable()) return;
    } else {
      if (!(await isConnected(cfg, { bypassCache: true, acceptDesktop }))) return;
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
      const result = await waitForAskResult({
        cfg,
        ws,
        session,
        sessionId,
        payload,
        deadline,
        acceptConnected,
        acceptDesktop,
      });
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
  // Route permission prompts to Jynx whenever the phone or Desktop Companion is reachable
  // (whether at the desk or away). Skip network calls only when a fresh cache explicitly confirms all channels are offline.
  const cfg = config(event.harness);
  const cachedPresence = readPresenceCache(cfg.url);
  const cachedReachable = cachedPresence
    ? (cachedPresence.phone_live || cachedPresence.phone_connected || cachedPresence.desktop_connected)
    : null;
  if (cachedReachable === false) return;
  const acceptConnected = true;
  const acceptDesktop = true;

  const session = sessionName(event);
  const clientId = `perm-${stateKey(sessionId, session)}`;
  const ws = await openAgentSocket(cfg, { session, clientId });
  let result;
  try {
    if (ws) {
      if (!ws.isAnyReachable()) return;
    } else {
      if (!(await isConnected(cfg, { bypassCache: true, acceptDesktop }))) return;
    }
    const { spoken, text, context } = describeRequest(toolName, event.tool_input, event.cwd, event.harness);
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

    const stillReachable = (r) =>
      r.phone_live !== false ||
      r.phone_connected === true ||
      r.desktop_connected === true ||
      r.desk_active === true ||
      Boolean(ws?.isDesktopConnected?.());
    if (ws && result.status === "pending" && stillReachable(result)) {
      const outcome = await ws.waitForAnswer(result.id, deadline, { acceptConnected, acceptDesktop });
      if (outcome.kind === "answer") {
        result = outcome.message;
      } else if (outcome.kind === "removed") {
        result = await call("get_answer", { id: result.id, wait_seconds: 0, session }, 5_000, sessionId, cfg).catch(() => result);
      } else if (outcome.kind === "closed" && Date.now() < deadline) {
        // Socket dropped mid-wait: fall back cleanly to HTTP get_answer for any remaining time.
        while (result.status === "pending" && stillReachable(result) && Date.now() < deadline) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 1000) break;
          const left = Math.max(1, Math.min(25, Math.floor(remainingMs / 1000)));
          result = await call("get_answer", { id: result.id, wait_seconds: left, session }, Math.min(30_000, remainingMs + 5_000), sessionId, cfg);
        }
      }
    } else {
      // HTTP fallback: if phone disconnects between presence and ask (or mid-wait), cancel immediately and fall back to screen.
      while (result.status === "pending" && stillReachable(result) && Date.now() < deadline) {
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
    await call("cancel", { id: result.id }, 4_000, sessionId, cfg).catch(() => {});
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
    decide("deny", plain ? "The user said no via Jynx." : `The user declined via Jynx, saying: "${answer}". Treat that as their instruction.`);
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

function recordLocalSession(sessionId, session, cwd, tool = GENERIC_MCP.id, { allowRecreate = false, prompt = "", agentNamed = false } = {}) {
  if (!sessionId || !session) return;
  try {
    const dir = stateDir();
    const safeTool = canonicalHarnessId(tool) || String(tool || GENERIC_MCP.id).trim() || GENERIC_MCP.id;
    const entryKey = `${safeTool}:${sessionId}`;
    const now = Date.now();
    if (isSessionDeleted(safeTool, sessionId, dir, now, { isDir: true })) {
      if (!allowRecreate) return;
      clearDeletedSession(safeTool, sessionId, dir, { isDir: true });
    }

    updateSessionsRegistry(
      homedir(),
      (doc) => {
        const prev = doc.sessions[entryKey];
        const keepArchived = !allowRecreate && prev?.archived === true;
        const incomingName = String(session).trim().slice(0, 120);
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
          name: String(resolvedName || incomingName).slice(0, 120),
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
      },
      { dir },
    );
  } catch {
    // Non-fatal.
  }
}

/** Spawns the local history sync script as a detached, unref'd child (<5ms) when installed. */
export function spawnHistorySync({
  harness = "",
  sessionId = "",
  session = "",
  previousSession = "",
  cwd = "",
  transcriptPath = "",
} = {}) {
  try {
    const canonical = canonicalHarnessId(harness);
    if (!canonical) return false;
    const dir = resolve(stateDir());
    const syncScript = join(dir, "session-history-sync.mjs");
    if (!existsSync(syncScript)) return false;
    const homeArg = basename(dir) === ".jynx" ? dirname(dir) : homedir();
    const args = [syncScript, "--harness", canonical, "--home", homeArg];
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
  const { explicitHarness, rawEventName: rawName, extraArg } = parseHookCliArgs(process.argv.slice(2));
  let rawEvent = {};
  try {
    rawEvent = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    // No stdin JSON: Codex notify passes JSON via extraArg.
  }
  const { eventName: name, harness, harnessLabel, event } = normalizeHookInvocation(rawName, rawEvent, extraArg, explicitHarness);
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
      await call("presence", { session }, 3_000, sessionId, config(harness, { includePrivateKey: false, includePublicKey: false })).catch(() => {});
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
      }
      const promptKey = String(event.prompt ?? "").trim().slice(0, 200);
      const sameAntigravityTurn =
        harness === "antigravity" &&
        Boolean(promptKey) &&
        prevGuard?.promptKey === promptKey &&
        Boolean(prevGuard?.statusState?.text);
      if (sessionId && !sameAntigravityTurn) {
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
      const initialDoing = "Thinking";
      if (sessionId && !sameAntigravityTurn) {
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
              pendingSteerCount: 0,
              promptKey,
              statusAt: nowTs,
              statusState: { text: initialDoing, phase: "start", priority: "low", at: nowTs },
              watchdog: null,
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
          : call(
              "status",
              { doing: initialDoing, resumed: true, session, ...(sessionId ? { session_id: sessionId } : {}) },
              4_000,
              sessionId,
              config(harness, { includePrivateKey: false, includePublicKey: false }),
            ),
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
      await call("status", { doing: "", session, ...(sessionId ? { session_id: sessionId } : {}) }, 4_000, sessionId, config(harness, { includePrivateKey: false, includePublicKey: false }));
      return;
    case "Stop": {
      if (sessionId) rmSync(guardPath(sessionId), { force: true });
      recordLocalSession(sessionId, session, event.cwd, harness, { prompt: event.prompt });
      spawnHistorySync({
        harness,
        sessionId,
        session,
        previousSession,
        cwd: event.cwd,
        transcriptPath: event.transcript_path,
      });
      const cfg = config(harness, { includePrivateKey: false });
      const statusPromise = call("status", { doing: "", session, ...(sessionId ? { session_id: sessionId } : {}) }, 4_000, sessionId, cfg).catch(() => {});
      // You are at the keyboard, reading it on screen.
      if (await atKeyboardAsync()) {
        await statusPromise;
        return;
      }
      const [, live] = await Promise.all([statusPromise, isLive(cfg)]);
      if (!live) return;
      const detail = plainText(event.last_assistant_message).slice(0, 3900);
      const usageAlert = detectUsageAlert(event.last_assistant_message, project, harness);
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
      const cfg = config(harness, { includePrivateKey: false });
      if (!(await isLive(cfg))) return;
      await call(
        "tell",
        {
          spoken: compactionNotice(project, event.trigger, harness),
          text: `${harnessLabel} is compacting conversation context in ${project} (trigger: ${event.trigger || "auto"}).`,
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
      const usageAlert = detectUsageAlert(event.message, project, harness);
      const knownPrompt = ["agent_needs_input", "elicitation_dialog", "idle_prompt"].includes(event.notification_type);
      if (!usageAlert && !knownPrompt) return;
      if (atKeyboard()) return;
      const cfg = config(harness, { includePrivateKey: false });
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
