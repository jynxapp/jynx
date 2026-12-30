#!/usr/bin/env node
/**
 * Antigravity SessionStart / Stop hook for Jynx.
 *
 * Automatically records every Antigravity conversation (even ones started by
 * typing on your Mac) into ~/.jynx/sessions.json and pings `jynx.presence`
 * with its friendly session name so you can say "Jynx, tell the <name> session..."
 * from your AirPods and continue that exact conversation via `agentapi send-message`.
 */

import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { updateSessionsRegistry } from "./core/fs-atomic.mjs";
import {
  resolvePrincipalKey,
  sanitizeSessionId,
  sessionsRegistryPath as coreSessionsRegistryPath,
  stopFilePath,
} from "./core/paths.mjs";
import { apiOriginFromMcpUrl } from "./core/transport.mjs";
import { isPlaceholderSessionName } from "./harnesses/registry.mjs";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 40;

export function sessionsRegistryPath(home = homedir()) {
  return coreSessionsRegistryPath(join(home, ".jynx"));
}

function updateSessionsRegistryLocked(home, mutator) {
  return updateSessionsRegistry(home, mutator);
}

export function extractJynxSessionAlias(event) {
  const tc = event?.toolCall || event?.tool_call || null;
  const args = tc?.args || event?.toolInput || event?.tool_input || null;
  if (!args || typeof args !== "object") return null;
  const server = String(args.ServerName || args.serverName || args.server || "").toLowerCase();
  const toolName = String(tc?.name || event?.toolName || event?.tool_name || "").toLowerCase();
  const isJynx = server === "jynx" || toolName.includes("jynx");
  if (!isJynx) return null;
  const inner = args.Arguments && typeof args.Arguments === "object"
    ? args.Arguments
    : args.arguments && typeof args.arguments === "object"
      ? args.arguments
      : args;
  const sess = typeof inner?.session === "string" ? inner.session.trim() : "";
  if (!sess) return null;
  const low = sess.toLowerCase();
  if (low === "voice" || low === "antigravity") return null;
  return sess.slice(0, 120);
}

function mergeAliases(existing, added) {
  const out = [];
  const seen = new Set();
  for (const raw of [added, ...(Array.isArray(existing) ? existing : [])]) {
    const val = String(raw || "").trim().slice(0, 120);
    if (!val) continue;
    const key = val.toLowerCase();
    if (key === "voice" || key === "antigravity" || seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= 12) break;
  }
  return out;
}

/** Turns noisy PR/branch/chat titles into a crisp 2-4 word speakable session name for AirPods. */
export function friendlySessionName(raw) {
  let s = String(raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "Antigravity Chat";
  // Strip trailing ellipsis / truncation artifacts
  s = s.replace(/(\.\.\.|…)+$/g, "").trim();
  // Strip leading "Voice:" or "PR #12345" / "#12345" / "KIN-123" / "(monorepo)" / "[wip]" / "feat(scope):" prefixes
  for (let i = 0; i < 5; i++) {
    const before = s;
    s = s
      .replace(/^voice\s*:\s*/i, "")
      .replace(/^(?:pr|pull request|issue)\s*#?\d+\s*[:\-\u2013\u2014]?\s*/i, "")
      .replace(/^#\d+\s*[:\-\u2013\u2014]?\s*/i, "")
      .replace(/^[A-Z]{2,8}-\d+\s*[:\-\u2013\u2014]?\s*/, "")
      .replace(/^\([^)]{1,30}\)\s*[:\-\u2013\u2014]?\s*/, "")
      .replace(/^\[[^\]]{1,30}\]\s*[:\-\u2013\u2014]?\s*/, "")
      .replace(/^(?:feat|fix|chore|refactor|docs|test|ci|build|perf|style|revert)(?:\([^)]+\))?\s*[:/]\s*/i, "")
      .replace(/^[a-z0-9_-]+(?:\s*,\s*[a-z0-9_-]+){0,3}\s*:\s*/i, "")
      .trim();
    if (s === before) break;
  }
  // Convert branch/file slugs (auth-token-fix -> auth token fix)
  if (!s.includes(" ") && /[-_/]/.test(s)) {
    s = s.replace(/^[^/]+\//, "").replace(/[-_/]+/g, " ").trim();
  }
  let clean = s.replace(/[:,\-\u2013\u2014]+$/, "").trim();
  if (!clean) return "Antigravity Chat";
  if (!/^[a-z][A-Z]/.test(clean)) {
    clean = clean[0].toUpperCase() + clean.slice(1);
  }
  if (clean.length <= 120) return clean;
  const cut = clean.slice(0, 120);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= 20 ? cut.slice(0, lastSpace) : cut).trim();
}

export function deriveSessionName(event, existingName = "") {
  const cwd = String(event?.cwd || (Array.isArray(event?.workspacePaths) ? event.workspacePaths[0] : "") || "").trim();
  const folderName = cwd ? basename(cwd).replace(/[-_]+/g, " ").trim() : "";
  const explicitTitle = String(event?.title || event?.conversationTitle || "").replace(/\s+/g, " ").trim();
  const rawInput = String(event?.lastUserInput || "").trim();
  const jynxPrefixRe =
    /^(?:request from jynx|mid-flight steering from jynx(?:\s*\([^)]*\))?|mid-flight steering from (?:the )?user via jynx(?:\s+airpods)?(?:\s*\([^)]*\))?|live voice request from the user via jynx(?:\s+airpods)?):\s*/i;
  const unwrappedInput = jynxPrefixRe.test(rawInput)
    ? rawInput
        .replace(jynxPrefixRe, "")
        .replace(/\n+(?:Session handoff context:|Attached (?:images\/)?files from user|Instructions:)[\s\S]*$/i, "")
    : rawInput;
  const prompt = unwrappedInput.replace(/\s+/g, " ").trim();

  if (explicitTitle && explicitTitle.length >= 2 && explicitTitle.toLowerCase() !== "antigravity") {
    return explicitTitle.slice(0, 120);
  }
  const existingLow = String(existingName || "").trim().toLowerCase();
  const existingIsPlaceholder = isPlaceholderSessionName(existingLow);
  const existingIsGenericFolder =
    folderName && existingName && existingLow === folderName.toLowerCase();
  if (!existingIsPlaceholder && existingName.length >= 2 && !existingIsGenericFolder) {
    return existingName;
  }
  if (prompt) {
    const clean = prompt
      .replace(/^\[NEW_SESSION\]\s*/i, "")
      .replace(/["`#*_]/g, "")
      .trim();
    if (clean && clean.length >= 3) {
      const capped = clean.length > 120 ? clean.slice(0, 120).replace(/\s+\S*$/, "").trim() : clean;
      return capped.charAt(0).toUpperCase() + capped.slice(1);
    }
  }
  if (existingName && existingName.length >= 2 && existingName.toLowerCase() !== "antigravity") {
    return existingName;
  }
  if (folderName && folderName.toLowerCase() !== "scratch") {
    return (folderName.charAt(0).toUpperCase() + folderName.slice(1)).slice(0, 120);
  }
  return "Antigravity Chat";
}

export function upsertSessionRegistry({ tool, id, name, cwd = "", alias = "", agentNamed = false, home = homedir(), now = Date.now() }) {
  if (!tool || !id) return null;
  const key = `${tool}:${id}`;
  const doc = updateSessionsRegistryLocked(home, (current) => {
    const prev = current.sessions[key];
    const incomingName = String(name || "").trim().slice(0, 120);
    const prevLow = String(prev?.name || "").trim().toLowerCase();
    const prevIsPlaceholder = isPlaceholderSessionName(prevLow);
    const finalName =
      prev?.agentNamed && !prevIsPlaceholder && !alias
        ? prev.name
        : incomingName || prev?.name || "Session";
    const aliases = mergeAliases(prev?.aliases, alias);
    const isAgentNamed = Boolean(agentNamed || prev?.agentNamed);
    current.sessions[key] = {
      tool,
      id: String(id),
      name: finalName,
      ...(isAgentNamed ? { agentNamed: true } : {}),
      cwd: String(cwd || prev?.cwd || ""),
      ...(aliases.length > 0 ? { aliases } : {}),
      updatedAt: now,
    };

    const kept = Object.entries(current.sessions)
      .filter(([, entry]) => entry && now - Number(entry.updatedAt || 0) < SESSION_TTL_MS)
      .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
      .slice(0, MAX_SESSIONS);
    current.sessions = Object.fromEntries(kept);
    return current;
  });
  return doc?.sessions?.[key] ?? null;
}

function loadAntigravityJynxConn(home = homedir()) {
  const resolved = resolvePrincipalKey("antigravity", {
    home,
    allowCompanionFallback: false,
    allowSharedFallback: false,
  });
  return resolved ? { url: resolved.url, key: resolved.key } : null;
}

/** Returns true when a fallback presence ping has a real title (never a raw user prompt snippet). */
export function shouldPingPresenceName(event, prevEntry = null) {
  const explicitTitle = String(event?.title || event?.conversationTitle || "").replace(/\s+/g, " ").trim();
  if (explicitTitle && explicitTitle.length >= 2 && explicitTitle.toLowerCase() !== "antigravity") {
    return true;
  }
  const prevName = String(prevEntry?.name || "").trim().toLowerCase();
  if (prevEntry?.agentNamed && prevName && !isPlaceholderSessionName(prevName)) {
    return true;
  }
  return false;
}

/** Fetches Antigravity's live conversations (optionally including archived) using sanctioned ConversationService env vars. */
export async function fetchLiveAntigravityConversations(env = process.env, { includeArchived = false } = {}) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf) return null;
  try {
    const pageSize = includeArchived ? 50 : 30;
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ pageSize, includeArchived }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const list = Array.isArray(body?.conversations) ? body.conversations : [];
    return list
      .filter((c) => c && c.id && (includeArchived || c.annotations?.archived !== true))
      .map((c) => {
        const rawTitle = String(c.annotations?.title || c.state?.summary || "").replace(/\s+/g, " ").trim();
        const name = friendlySessionName(rawTitle || "Antigravity Chat");
        const updatedMs = Date.parse(String(c.state?.updateTime || c.metadata?.createTime || "")) || Date.now();
        const running = c.state?.runState === "RUN_STATE_RUNNING";
        return {
          id: String(c.metadata?.rootConversationId || c.id),
          name,
          rawTitle: rawTitle.slice(0, 120),
          archived: c.annotations?.archived === true,
          updatedAt: updatedMs,
          running,
        };
      });
  } catch {
    return null;
  }
}

function normalizeSessionNameKey(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function readKnownAntigravitySessions(home = homedir()) {
  const knownPath = join(home, ".jynx", "antigravity-known-sessions.json");
  try {
    if (!existsSync(knownPath) || lstatSync(knownPath).isSymbolicLink()) return {};
    const parsed = JSON.parse(readFileSync(knownPath, "utf8"));
    return parsed && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions) ? parsed.sessions : {};
  } catch {
    return {};
  }
}

function writeKnownAntigravitySessions(home = homedir(), sessionsMap = {}) {
  const knownPath = join(home, ".jynx", "antigravity-known-sessions.json");
  const nextRaw = `${JSON.stringify({ version: 1, sessions: sessionsMap }, null, 2)}\n`;
  try {
    if (existsSync(knownPath) && !lstatSync(knownPath).isSymbolicLink()) {
      const prevRaw = readFileSync(knownPath, "utf8");
      if (prevRaw === nextRaw) return;
    }
    mkdirSync(dirname(knownPath), { recursive: true, mode: 0o700 });
    writeFileSync(knownPath, nextRaw, { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

/** Replaces all antigravity:* entries in ~/.jynx/sessions.json with the live unarchived list and syncs active/archived/deleted states to Jynx server. */
export async function syncLiveAntigravitySessions({ home = homedir(), env = process.env, stoppedConversationId = "" } = {}) {
  const allConvs = await fetchLiveAntigravityConversations(env, { includeArchived: true });
  if (!allConvs) return false;
  const live = allConvs.filter((c) => !c.archived);
  const archived = allConvs.filter((c) => c.archived);
  const prevKnown = readKnownAntigravitySessions(home);

  const prevEntries = {};
  const doc = updateSessionsRegistryLocked(home, (current) => {
    const nextSessions = {};
    for (const [k, v] of Object.entries(current.sessions)) {
      if (!k.startsWith("antigravity:")) {
        nextSessions[k] = v;
      } else if (v && typeof v === "object") {
        const id = String(v.id || k.slice("antigravity:".length));
        if (id) prevEntries[id] = v;
      }
    }
    for (const conv of live) {
      const prev = current.sessions[`antigravity:${conv.id}`];
      const agentChosen = prev?.agentNamed && prev?.name && !isPlaceholderSessionName(prev.name) ? prev.name : null;
      const displayName = agentChosen || conv.name;
      let aliases = mergeAliases(prev?.aliases, conv.rawTitle && conv.rawTitle !== displayName ? conv.rawTitle : "");
      if (conv.name !== displayName) aliases = mergeAliases(aliases, conv.name);
      nextSessions[`antigravity:${conv.id}`] = {
        tool: "antigravity",
        id: conv.id,
        name: displayName,
        ...(agentChosen ? { agentNamed: true } : {}),
        cwd: prev?.cwd || "",
        ...(aliases.length > 0 ? { aliases } : {}),
        updatedAt: conv.updatedAt,
      };
    }
    current.sessions = nextSessions;
    return current;
  });

  const nextSessions = doc?.sessions || {};
  const nextKnown = { ...prevKnown };
  // Deduplicate display names by normalized key (newest wins) before syncing to server.
  const seen = new Set();
  const payload = [];
  for (const conv of live) {
    const entry = nextSessions[`antigravity:${conv.id}`];
    const syncName = entry?.name || conv.name;
    const syncKey = normalizeSessionNameKey(syncName);
    nextKnown[conv.id] = { name: syncName, archived: false, updatedAt: conv.updatedAt };
    if (!syncKey || seen.has(syncKey)) continue;
    seen.add(syncKey);
    const forceIdle = Boolean(stoppedConversationId && conv.id === stoppedConversationId);
    payload.push({
      name: syncName,
      external_id: conv.id,
      seen_at: conv.updatedAt,
      ...(conv.running && !forceIdle ? {} : { status: null }),
    });
  }
  const archivedSeen = new Set();
  const archivedPayload = [];
  for (const conv of archived) {
    const prev = prevEntries[conv.id];
    const prevK = prevKnown[conv.id];
    const agentChosen = prev?.agentNamed && prev?.name && !isPlaceholderSessionName(prev.name) ? prev.name : null;
    const syncName = agentChosen || (prevK?.name && !isPlaceholderSessionName(prevK.name) ? prevK.name : null) || conv.name;
    const syncKey = normalizeSessionNameKey(syncName);
    nextKnown[conv.id] = { name: syncName, archived: true, updatedAt: conv.updatedAt };
    if (!syncKey || seen.has(syncKey) || archivedSeen.has(syncKey)) continue;
    archivedSeen.add(syncKey);
    archivedPayload.push({
      name: syncName,
      external_id: conv.id,
      archived_at: conv.updatedAt,
    });
  }
  const deletedPayload = [];
  if (allConvs.length < 50) {
    const presentIds = new Set(allConvs.map((c) => c.id));
    const now = Date.now();
    const deletedSeen = new Set();
    const candidates = [
      ...Object.entries(prevEntries).map(([id, e]) => [id, String(e?.name || "")]),
      ...Object.entries(prevKnown).map(([id, e]) => [id, String(e?.name || "")]),
    ];
    for (const [id, name] of candidates) {
      if (!id || presentIds.has(id) || deletedSeen.has(id)) continue;
      deletedSeen.add(id);
      delete nextKnown[id];
      deletedPayload.push({
        ...(name && !isPlaceholderSessionName(name) ? { name } : {}),
        external_id: id,
        deleted_at: now,
      });
    }
  }
  writeKnownAntigravitySessions(home, nextKnown);

  const conn = loadAntigravityJynxConn(home);
  const origin = conn ? apiOriginFromMcpUrl(conn.url) : null;
  if (conn && origin) {
    try {
      await fetch(`${origin}/v1/agent/sessions`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${conn.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sessions: payload,
          archived_sessions: archivedPayload,
          ...(deletedPayload.length > 0 ? { deleted_sessions: deletedPayload } : {}),
        }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // Non-fatal.
    }
  }
  return true;
}

async function clearSessionStatus(conn, sessionName) {
  if (!conn || !sessionName) return;
  try {
    await fetch(conn.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "status", arguments: { doing: "", session: sessionName } },
      }),
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    // Never slow down or fail Antigravity hook execution.
  }
}

async function pingPresence(conn, sessionName) {
  if (!conn || !sessionName) return;
  try {
    await fetch(conn.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "presence", arguments: { session: sessionName } },
      }),
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    // Never slow down or fail Antigravity hook execution.
  }
}

export function spawnHistorySync({ home = homedir(), sessionId = "", session = "", cwd = "" } = {}) {
  try {
    const syncScript = join(home, ".jynx", "session-history-sync.mjs");
    if (!existsSync(syncScript)) return false;
    const args = [syncScript, "--harness", "antigravity", "--home", home];
    if (sessionId) args.push("--session-id", String(sessionId));
    if (session) args.push("--session", String(session));
    if (cwd) args.push("--cwd", String(cwd));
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
  const home = homedir();
  let event = {};
  try {
    event = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return;
  }

  const isToolHook = Boolean(event?.toolCall || event?.tool_call || event?.hookEventName === "PostToolUse" || event?.hookEventName === "PreToolUse");
  const convId = String(event.rootConversationId || event.conversationId || "").trim();

  if (isToolHook) {
    const alias = extractJynxSessionAlias(event);
    if (convId && alias) {
      const path = sessionsRegistryPath(home);
      let existingName = "";
      try {
        if (existsSync(path)) {
          const doc = JSON.parse(readFileSync(path, "utf8"));
          existingName = String(doc?.sessions?.[`antigravity:${convId}`]?.name || "");
        }
      } catch {
        // Ignore.
      }
      const cwd = String(event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : "") || "");
      const friendly = friendlySessionName(alias);
      upsertSessionRegistry({ tool: "antigravity", id: convId, name: friendly, cwd, alias: existingName || alias, agentNamed: true, home });
      if (normalizeSessionNameKey(friendly) !== normalizeSessionNameKey(existingName)) {
        await syncLiveAntigravitySessions({ home }).catch(() => {});
      }
    }
    process.stdout.write("{}");
    return;
  }

  const isStopHook = event?.hookEventName === "Stop" || (!isToolHook && event?.hookEventName !== "SessionStart");

  if (isStopHook && convId) {
    const jynxDir = join(home, ".jynx");
    const safeId = sanitizeSessionId(convId);
    for (const candidate of [stopFilePath(convId, jynxDir), join(jynxDir, `guard-${safeId}.json`)]) {
      try {
        unlinkSync(candidate);
      } catch {
        // Non-fatal: guard state may not exist yet.
      }
    }
  }

  // First try full live unarchived sync via ConversationService (removes archived chats immediately!).
  // On Stop, force status: null for the stopping conversation even if ListConversations still
  // reports RUN_STATE_RUNNING while this hook is executing.
  const syncedLive = await syncLiveAntigravitySessions({
    home,
    stoppedConversationId: isStopHook ? convId : "",
  });
  if (!convId) {
    spawnHistorySync({ home });
    return;
  }
  if (syncedLive && readKnownAntigravitySessions(home)[convId]?.archived === true) {
    return;
  }

  const path = sessionsRegistryPath(home);
  let prevEntry = null;
  try {
    if (existsSync(path)) {
      const doc = JSON.parse(readFileSync(path, "utf8"));
      prevEntry = doc?.sessions?.[`antigravity:${convId}`] || null;
    }
  } catch {
    // Ignore.
  }
  const existingName = String(prevEntry?.name || "");

  const cwd = String(event.cwd || (Array.isArray(event.workspacePaths) ? event.workspacePaths[0] : "") || "");
  const name = deriveSessionName(event, existingName);
  upsertSessionRegistry({ tool: "antigravity", id: convId, name, cwd, home });
  spawnHistorySync({ home, sessionId: convId, session: name, cwd });

  // Never register raw user-prompt fragments ("Review this PR and fix anything") as sessions on
  // the Jynx server when live sync is unavailable; wait for an explicit title or agent-chosen session name.
  if (!syncedLive) {
    const conn = loadAntigravityJynxConn(home);
    if (isStopHook && name) {
      await clearSessionStatus(conn, name);
    } else if (shouldPingPresenceName(event, prevEntry)) {
      await pingPresence(conn, name);
    }
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectExecution()) {
  main().catch(() => {
    process.exitCode = 0;
  });
}
