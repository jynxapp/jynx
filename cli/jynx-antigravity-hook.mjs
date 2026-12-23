#!/usr/bin/env node
/**
 * Antigravity SessionStart / Stop hook for Jynx.
 *
 * Automatically records every Antigravity conversation (even ones started by
 * typing on your Mac) into ~/.jynx/sessions.json and pings `jynx.presence`
 * with its friendly session name so you can say "Jynx, tell the <name> session..."
 * from your AirPods and continue that exact conversation via `agentapi send-message`.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 40;

export function sessionsRegistryPath(home = homedir()) {
  return join(home, ".jynx", "sessions.json");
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
  return sess.slice(0, 40);
}

function mergeAliases(existing, added) {
  const out = [];
  const seen = new Set();
  for (const raw of [added, ...(Array.isArray(existing) ? existing : [])]) {
    const val = String(raw || "").trim().slice(0, 40);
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
      .replace(/^(?:pr|pull request|issue)\s*#?\d+\s*[:\-–—]?\s*/i, "")
      .replace(/^#\d+\s*[:\-–—]?\s*/i, "")
      .replace(/^[A-Z]{2,8}-\d+\s*[:\-–—]?\s*/, "")
      .replace(/^\([^)]{1,30}\)\s*[:\-–—]?\s*/, "")
      .replace(/^\[[^\]]{1,30}\]\s*[:\-–—]?\s*/, "")
      .replace(/^(?:feat|fix|chore|refactor|docs|test|ci|build|perf|style|revert)(?:\([^)]+\))?\s*[:/]\s*/i, "")
      .replace(/^[a-z0-9_-]+(?:\s*,\s*[a-z0-9_-]+){0,3}\s*:\s*/i, "")
      .trim();
    if (s === before) break;
  }
  // Convert branch/file slugs (auth-token-fix -> auth token fix)
  if (!s.includes(" ") && /[-_/]/.test(s)) {
    s = s.replace(/^[^/]+\//, "").replace(/[-_/]+/g, " ").trim();
  }
  // Drop trailing conjunctions/prepositions if we trim to 4 words
  let words = s.split(/\s+/).filter(Boolean);
  if (words.length > 4) {
    words = words.slice(0, 4);
    const trailingStop = new Set(["and", "or", "for", "to", "in", "on", "of", "the", "a", "an", "with", "across", "from", "into"]);
    while (words.length > 2 && trailingStop.has(words[words.length - 1].toLowerCase().replace(/[^a-z]/g, ""))) {
      words.pop();
    }
  }
  let clean = words.join(" ").replace(/[:,\-–—]+$/, "").trim();
  if (!clean) return "Antigravity Chat";
  clean = clean[0].toUpperCase() + clean.slice(1);
  if (clean.length <= 40) return clean;
  const cut = clean.slice(0, 40);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace >= 12 ? cut.slice(0, lastSpace) : cut).trim();
}

export function deriveSessionName(event, existingName = "") {
  const cwd = String(event?.cwd || (Array.isArray(event?.workspacePaths) ? event.workspacePaths[0] : "") || "").trim();
  const folderName = cwd ? basename(cwd).replace(/[-_]+/g, " ").trim() : "";
  const explicitTitle = String(event?.title || event?.conversationTitle || "").replace(/\s+/g, " ").trim();
  const prompt = String(event?.lastUserInput || "")
    .replace(/\s+/g, " ")
    .trim();

  if (explicitTitle && explicitTitle.length >= 2 && explicitTitle.toLowerCase() !== "antigravity") {
    return explicitTitle.slice(0, 40);
  }
  const existingLow = String(existingName || "").trim().toLowerCase();
  const existingIsPlaceholder =
    !existingLow || existingLow === "antigravity" || existingLow === "antigravity chat" || existingLow === "voice chat" || existingLow === "voice";
  const existingIsGenericFolder =
    folderName && existingName && existingLow === folderName.toLowerCase();
  if (!existingIsPlaceholder && existingName.length >= 2 && !existingIsGenericFolder) {
    return existingName;
  }
  if (prompt) {
    const clean = prompt
      .replace(/^live voice request from the user via jynx airpods:\s*"?/i, "")
      .replace(/["`#*_]/g, "")
      .trim();
    const words = clean.split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
    if (words && words.length >= 3) {
      const capped = words.length > 36 ? words.slice(0, 36).trim() : words;
      return capped.charAt(0).toUpperCase() + capped.slice(1);
    }
  }
  if (existingName && existingName.length >= 2 && existingName.toLowerCase() !== "antigravity") {
    return existingName;
  }
  if (folderName) {
    return (folderName.charAt(0).toUpperCase() + folderName.slice(1)).slice(0, 36);
  }
  return "Antigravity Chat";
}

export function upsertSessionRegistry({ tool, id, name, cwd = "", alias = "", home = homedir(), now = Date.now() }) {
  if (!tool || !id) return null;
  const path = sessionsRegistryPath(home);
  let doc = { version: 1, sessions: {} };
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed.sessions === "object") doc = parsed;
    }
  } catch {
    // Recreate cleanly on parse error.
  }

  const key = `${tool}:${id}`;
  const prev = doc.sessions[key];
  const incomingName = String(name || "").trim().slice(0, 40);
  const prevLow = String(prev?.name || "").trim().toLowerCase();
  const prevIsPlaceholder = !prevLow || prevLow === "voice chat" || prevLow === "antigravity chat" || prevLow === "session";
  const finalName =
    prev?.agentNamed && !prevIsPlaceholder && !alias
      ? prev.name
      : incomingName || prev?.name || "Session";
  const aliases = mergeAliases(prev?.aliases, alias);
  doc.sessions[key] = {
    tool,
    id: String(id),
    name: finalName,
    ...(prev?.agentNamed ? { agentNamed: true } : {}),
    cwd: String(cwd || prev?.cwd || ""),
    ...(aliases.length > 0 ? { aliases } : {}),
    updatedAt: now,
  };

  // Prune stale or excess entries, newest first.
  const kept = Object.entries(doc.sessions)
    .filter(([, entry]) => entry && now - Number(entry.updatedAt || 0) < SESSION_TTL_MS)
    .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
    .slice(0, MAX_SESSIONS);
  doc.sessions = Object.fromEntries(kept);

  mkdirSync(join(home, ".jynx"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
  return doc.sessions[key];
}

function loadAntigravityJynxConn(home = homedir()) {
  const mcpPath = join(home, ".gemini", "config", "mcp_config.json");
  try {
    if (existsSync(mcpPath)) {
      const doc = JSON.parse(readFileSync(mcpPath, "utf8"));
      const srv = doc?.mcpServers?.jynx;
      const url = srv?.serverUrl || srv?.url;
      const auth = srv?.headers?.Authorization || srv?.headers?.authorization || "";
      const m = /^bearer\s+(.+)$/i.exec(String(auth).trim());
      if (url && m) return { url: String(url).trim(), key: m[1].trim() };
    }
  } catch {
    // Non-fatal.
  }
  return null;
}

function apiOriginFromMcpUrl(mcpUrl) {
  try {
    const u = new URL(mcpUrl);
    return u.origin;
  } catch {
    return null;
  }
}

/** Returns true when a fallback presence ping has a real title (never a raw user prompt snippet). */
export function shouldPingPresenceName(event, prevEntry = null) {
  const explicitTitle = String(event?.title || event?.conversationTitle || "").replace(/\s+/g, " ").trim();
  if (explicitTitle && explicitTitle.length >= 2 && explicitTitle.toLowerCase() !== "antigravity") {
    return true;
  }
  const prevName = String(prevEntry?.name || "").trim().toLowerCase();
  if (prevEntry?.agentNamed && prevName && prevName !== "antigravity" && prevName !== "antigravity chat" && prevName !== "voice chat" && prevName !== "voice") {
    return true;
  }
  return false;
}

/** Fetches Antigravity's live unarchived conversations using sanctioned ConversationService env vars. */
export async function fetchLiveAntigravityConversations(env = process.env) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf) return null;
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ pageSize: 30, includeArchived: false }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const list = Array.isArray(body?.conversations) ? body.conversations : [];
    return list
      .filter((c) => c && c.id && c.annotations?.archived !== true)
      .map((c) => {
        const rawTitle = String(c.annotations?.title || c.state?.summary || "").replace(/\s+/g, " ").trim();
        const name = friendlySessionName(rawTitle || "Antigravity Chat");
        const updatedMs = Date.parse(String(c.state?.updateTime || c.metadata?.createTime || "")) || Date.now();
        const running = c.state?.runState === "RUN_STATE_RUNNING";
        return {
          id: String(c.metadata?.rootConversationId || c.id),
          name,
          rawTitle: rawTitle.slice(0, 40),
          updatedAt: updatedMs,
          running,
        };
      });
  } catch {
    return null;
  }
}

/** Replaces all antigravity:* entries in ~/.jynx/sessions.json with the live unarchived list and syncs to Jynx server. */
export async function syncLiveAntigravitySessions({ home = homedir(), env = process.env } = {}) {
  const live = await fetchLiveAntigravityConversations(env);
  if (!live) return false;

  const path = sessionsRegistryPath(home);
  let doc = { version: 1, sessions: {} };
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed.sessions === "object") doc = parsed;
    }
  } catch {
    // Recreate cleanly.
  }

  // Keep non-antigravity sessions (Claude, Codex, etc.) and replace antigravity:* with live unarchived ones.
  const nextSessions = {};
  for (const [k, v] of Object.entries(doc.sessions)) {
    if (!k.startsWith("antigravity:")) nextSessions[k] = v;
  }
  for (const conv of live) {
    const prev = doc.sessions[`antigravity:${conv.id}`];
    // Prefer an agent-chosen friendly session name (captured from jynx.* calls) over the raw chat title.
    const agentChosen = prev?.agentNamed && prev?.name ? prev.name : null;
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
  doc.sessions = nextSessions;
  mkdirSync(join(home, ".jynx"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });

  const conn = loadAntigravityJynxConn(home);
  const origin = conn ? apiOriginFromMcpUrl(conn.url) : null;
  if (conn && origin) {
    // Deduplicate display names (newest wins) before syncing to server.
    const seen = new Set();
    const payload = [];
    for (const conv of live) {
      const entry = nextSessions[`antigravity:${conv.id}`];
      const syncName = entry?.name || conv.name;
      if (seen.has(syncName)) continue;
      seen.add(syncName);
      payload.push({
        name: syncName,
        seen_at: conv.updatedAt,
        ...(conv.running ? {} : { status: null }),
      });
    }
    try {
      await fetch(`${origin}/v1/agent/sessions`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${conn.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessions: payload }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // Non-fatal.
    }
  }
  return true;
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
      const updated = upsertSessionRegistry({ tool: "antigravity", id: convId, name: friendly, cwd, alias: existingName || alias, home });
      if (updated) {
        try {
          const doc = JSON.parse(readFileSync(path, "utf8"));
          if (doc?.sessions?.[`antigravity:${convId}`]) {
            doc.sessions[`antigravity:${convId}`].agentNamed = true;
            writeFileSync(path, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
          }
        } catch {
          // Non-fatal.
        }
      }
    }
    process.stdout.write("{}");
    return;
  }

  // First try full live unarchived sync via ConversationService (removes archived chats immediately!).
  const syncedLive = await syncLiveAntigravitySessions({ home });
  if (!convId) return;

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

  // Never register raw user-prompt fragments ("Review this PR and fix anything") as sessions on
  // the Jynx server when live sync is unavailable; wait for an explicit title or agent-chosen session name.
  if (!syncedLive && shouldPingPresenceName(event, prevEntry)) {
    const conn = loadAntigravityJynxConn(home);
    await pingPresence(conn, name);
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
