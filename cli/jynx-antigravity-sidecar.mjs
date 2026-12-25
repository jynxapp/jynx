#!/usr/bin/env node
/**
 * Jynx Voice Listener for Antigravity (Native Sidecar).
 *
 * Runs persistently alongside Antigravity (zero LLM tokens while idle), holding
 * a live `jynx.listen` long-poll with `all_sessions: true` on Antigravity's Jynx
 * MCP key. Whenever you speak to Antigravity (or a specific Antigravity session)
 * through Jynx AirPods, it immediately wakes that exact conversation via
 * `agentapi send-message --as-user <convId>` or creates a new one via
 * `agentapi new-conversation` when requested.
 */

import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SIDECAR_ID = "jynx-voice-listener";
const FOLLOW_UP_WINDOW_MS = 15 * 60 * 1000;
const MAX_NOTE_AGE_MS = 2 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/;

let stopRequested = false;

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${SIDECAR_ID}] ${msg}`);
}

function normalizeName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Reads Antigravity's Jynx MCP connection strictly from Antigravity's own config or harness-keys.json (never ~/.jynx/config.json). */
export function loadConnection(home = homedir()) {
  if (process.env.JYNX_URL && process.env.JYNX_KEY) {
    return { url: process.env.JYNX_URL.trim(), key: process.env.JYNX_KEY.trim() };
  }
  const mcpPath = join(home, ".gemini", "config", "mcp_config.json");
  try {
    if (existsSync(mcpPath) && !lstatSync(mcpPath).isSymbolicLink()) {
      const doc = JSON.parse(readFileSync(mcpPath, "utf8"));
      const srv = doc?.mcpServers?.jynx;
      const url = srv?.serverUrl || srv?.url;
      const auth = srv?.headers?.Authorization || srv?.headers?.authorization || "";
      const m = /^bearer\s+(.+)$/i.exec(String(auth).trim());
      if (url && m) return { url: String(url).trim(), key: m[1].trim() };
    }
  } catch {
    // Ignore parse error; check harness-keys.json only.
  }
  const hkPath = join(home, ".jynx", "harness-keys.json");
  try {
    if (existsSync(hkPath) && !lstatSync(hkPath).isSymbolicLink()) {
      const parsed = JSON.parse(readFileSync(hkPath, "utf8"));
      const entry = parsed?.harnesses?.antigravity || parsed?.keys?.antigravity || parsed?.antigravity;
      if (entry?.url && entry?.key) {
        return { url: String(entry.url).trim(), key: String(entry.key).trim() };
      }
    }
  } catch {
    // Ignore corrupt harness-keys.json.
  }
  return null;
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
      // Busy fallback.
    }
  }
}

function updateSessionsRegistryLocked(home, mutator) {
  const jynxDir = join(home, ".jynx");
  const regPath = join(jynxDir, "sessions.json");
  const lockPath = join(jynxDir, "sessions.lock");
  mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + 1500;
  let acquired = false;

  while (Date.now() < deadline) {
    try {
      const st = lstatSync(lockPath);
      if (st.isSymbolicLink()) return null;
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
            // Already gone.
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
      if (err?.code !== "ENOENT") return null;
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

  if (!acquired) return null;

  try {
    try {
      if (lstatSync(regPath).isSymbolicLink()) return null;
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
    }
    let doc = { version: 1, sessions: {} };
    let hasExisting = false;
    try {
      if (existsSync(regPath)) {
        hasExisting = true;
        const parsed = JSON.parse(readFileSync(regPath, "utf8"));
        if (parsed && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
          doc = { version: parsed.version || 1, sessions: { ...parsed.sessions } };
        }
      }
    } catch {
      doc = { version: 1, sessions: {} };
    }
    const beforeSerialized = hasExisting ? JSON.stringify(doc) : null;
    const next = mutator(doc) || doc;
    const afterSerialized = JSON.stringify(next);
    if (beforeSerialized !== null && beforeSerialized === afterSerialized) {
      return next;
    }
    const tmp = `${regPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      writeSync(fd, JSON.stringify(next, null, 2) + "\n");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, regPath);
    return next;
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

/** Turns noisy PR/branch/chat titles into a crisp 2-4 word speakable session name for AirPods. */
function friendlyLiveSessionName(raw) {
  let s = String(raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "Antigravity Chat";
  s = s.replace(/(\.\.\.|…)+$/g, "").trim();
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
  if (!s.includes(" ") && /[-_/]/.test(s)) {
    s = s.replace(/^[^/]+\//, "").replace(/[-_/]+/g, " ").trim();
  }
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

/** Fetches Antigravity's live conversations using sanctioned ConversationService env vars. */
export async function fetchLiveAntigravityConversations(
  env = process.env,
  fetchImpl = fetch,
  { includeArchived = false } = {},
) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf) return null;
  try {
    const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ pageSize: 30, includeArchived }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const list = Array.isArray(body?.conversations) ? body.conversations : [];
    return list
      .filter((c) => c && c.id && (includeArchived || c.annotations?.archived !== true))
      .map((c) => {
        const cleanedSummary = String(c.state?.summary || "")
          .replace(/^live voice request from the user via jynx(?:\s+airpods)?:\s*"?/i, "")
          .replace(/^\[NEW_SESSION\]\s*/i, "");
        const rawTitle = String(c.annotations?.title || cleanedSummary || "").replace(/\s+/g, " ").trim();
        const name = friendlyLiveSessionName(rawTitle || "Antigravity Chat");
        const updatedMs = Date.parse(String(c.state?.updateTime || c.metadata?.createTime || "")) || Date.now();
        const running = c.state?.runState === "RUN_STATE_RUNNING";
        return {
          id: String(c.metadata?.rootConversationId || c.id),
          name,
          rawTitle: rawTitle.slice(0, 40),
          summary: String(c.state?.summary || ""),
          projectId: String(c.metadata?.projectId || ""),
          environmentId: String(c.metadata?.environmentId || ""),
          archived: c.annotations?.archived === true,
          updatedAt: updatedMs,
          running,
        };
      });
  } catch {
    return null;
  }
}

function isRealWorkspaceCwd(cwd) {
  const s = String(cwd || "").trim();
  if (!s) return false;
  return !s.includes("/.gemini/antigravity/brain/");
}

function isVoiceSpawnedSummary(summary) {
  return /^live voice request from the user via jynx/i.test(String(summary || "").trim());
}

/**
 * Resolves the active workspace-backed Antigravity `projectId` so Jynx-created chats
 * inherit the user's open project workspace and file-edit permissions instead of landing
 * in the workspace-less Playground project.
 */
export async function resolveActiveProjectTarget(
  liveConvs = null,
  { home = homedir(), env = process.env, fetchImpl = fetch } = {},
) {
  const envProj = String(env?.ANTIGRAVITY_PROJECT_ID || "").trim();
  if (envProj) {
    return {
      projectId: envProj,
      environmentId: String(env?.ANTIGRAVITY_ENVIRONMENT_ID || "").trim(),
    };
  }

  let sessionsById = {};
  const regPath = join(home, ".jynx", "sessions.json");
  try {
    if (existsSync(regPath)) {
      const parsed = JSON.parse(readFileSync(regPath, "utf8"));
      if (parsed && typeof parsed.sessions === "object") {
        for (const entry of Object.values(parsed.sessions)) {
          if (entry?.tool === "antigravity" && entry?.id) {
            sessionsById[String(entry.id)] = entry;
          }
        }
      }
    }
  } catch {
    // Non-fatal.
  }

  const pickFrom = (list) => {
    if (!Array.isArray(list) || list.length === 0) return null;
    const withProject = list
      .filter((c) => c && c.projectId)
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    if (withProject.length === 0) return null;

    // 1. Prefer a conversation known to have a real workspace cwd (outside ~/.gemini/antigravity/brain/).
    const workspaceBacked = withProject.find((c) => isRealWorkspaceCwd(sessionsById[c.id]?.cwd));
    if (workspaceBacked) {
      return { projectId: workspaceBacked.projectId, environmentId: workspaceBacked.environmentId || "" };
    }
    // 2. Next prefer a conversation started directly in the Antigravity UI (not a voice-spawned playground chat).
    const ideStarted = withProject.find((c) => !isVoiceSpawnedSummary(c.summary));
    if (ideStarted) {
      return { projectId: ideStarted.projectId, environmentId: ideStarted.environmentId || "" };
    }
    return null;
  };

  const fromLive = pickFrom(liveConvs);
  if (fromLive) return fromLive;

  const allRecent = await fetchLiveAntigravityConversations(env, fetchImpl, { includeArchived: true });
  const fromAll = pickFrom(allRecent);
  if (fromAll) return fromAll;

  const fallback = (Array.isArray(liveConvs) ? liveConvs : allRecent || []).find((c) => c && c.projectId);
  return fallback ? { projectId: fallback.projectId, environmentId: fallback.environmentId || "" } : null;
}

/** Creates a new Antigravity conversation via ConversationService so it inherits projectId and canonical title. */
export async function createAntigravityConversation({
  prompt,
  title = "",
  projectId = "",
  environmentId = "",
  env = process.env,
  fetchImpl = fetch,
}) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf) return null;
  const body = {
    prompt: [{ text: String(prompt || "") }],
  };
  if (projectId) {
    body.projectId = String(projectId);
    if (environmentId) body.environmentId = String(environmentId);
  }
  if (title) body.title = String(title);

  try {
    const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const conv = data?.conversation;
    const convId = String(conv?.metadata?.rootConversationId || conv?.id || "").trim();
    if (!convId) return null;
    return {
      convId,
      title: String(conv?.annotations?.title || title || "").trim(),
      projectId: String(conv?.metadata?.projectId || projectId || "").trim(),
    };
  } catch {
    return null;
  }
}

/** Fetches a single Antigravity conversation's annotations via ConversationService. */
export async function getAntigravityConversation(convId, { env = process.env, fetchImpl = fetch } = {}) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf || !convId) return null;
  try {
    const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ conversationId: String(convId) }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Archives or unarchives an Antigravity conversation natively via ConversationService/UpdateConversation. */
export async function setAntigravityConversationArchived(
  convId,
  archived = true,
  { env = process.env, fetchImpl = fetch } = {},
) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf || !convId) return false;
  const existing = await getAntigravityConversation(convId, { env, fetchImpl });
  const prevAnnotations =
    existing?.annotations && typeof existing.annotations === "object" ? existing.annotations : {};
  try {
    const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({
        conversationId: String(convId),
        annotations: {
          ...prevAnnotations,
          archived: Boolean(archived),
        },
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Permanently deletes an Antigravity conversation natively via ConversationService/DeleteConversation. */
export async function deleteAntigravityConversation(convId, { env = process.env, fetchImpl = fetch } = {}) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf || !convId) return false;
  try {
    const res = await fetchImpl(`http://${addr}/product.v1.ConversationService/DeleteConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf,
      },
      body: JSON.stringify({ conversationId: String(convId) }),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

function removeAntigravitySessionEntry(convId, home = homedir()) {
  if (!convId) return;
  const regPath = join(home, ".jynx", "sessions.json");
  try {
    if (!existsSync(regPath)) return;
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    if (doc?.sessions && typeof doc.sessions === "object" && doc.sessions[`antigravity:${convId}`]) {
      delete doc.sessions[`antigravity:${convId}`];
      writeFileSync(regPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
    }
  } catch {
    // Non-fatal.
  }
}

/** Executes delete/archive/unarchive session commands sent from the Jynx app against Antigravity. */
export async function handleAntigravitySessionCommands(
  conn,
  commands,
  { home = homedir(), env = process.env, fetchImpl = fetch, stateRef = null } = {},
) {
  if (!Array.isArray(commands) || commands.length === 0) return { ackedIds: [] };
  const allConvs = await fetchLiveAntigravityConversations(env, fetchImpl, { includeArchived: true });
  if (!allConvs) return { ackedIds: [] };

  const ackedIds = [];
  let changed = false;

  for (const cmd of commands) {
    const cmdId = String(cmd?.id || "").trim();
    const action = String(cmd?.action || "").trim().toLowerCase();
    const sessionName = String(cmd?.session_name || "").trim();
    if (!cmdId || !sessionName || !["delete", "archive", "unarchive"].includes(action)) continue;

    const query = normalizeName(sessionName);
    const matchedIds = new Set();

    // 1. Match directly against live/archived Antigravity conversations by friendly title or raw title.
    for (const c of allConvs) {
      if (normalizeName(c.name) === query || normalizeName(c.rawTitle) === query) {
        matchedIds.add(String(c.id));
      }
    }

    // 2. Also check registered aliases / session names in ~/.jynx/sessions.json and transcripts.
    if (matchedIds.size === 0) {
      const reg =
        findRegisteredSession(sessionName, home) ||
        (action !== "unarchive" ? findConversationByTranscriptSession(sessionName, home) : null);
      if (reg?.id) matchedIds.add(String(reg.id));
    }

    let ok = true;
    for (const convId of matchedIds) {
      if (action === "delete") {
        const deleted = await deleteAntigravityConversation(convId, { env, fetchImpl });
        if (!deleted) {
          ok = false;
        } else {
          changed = true;
          removeAntigravitySessionEntry(convId, home);
          if (stateRef?.lastState?.convId === convId) {
            stateRef.lastState = null;
            saveLastState(null);
          }
          log(`Deleted Antigravity conversation ${convId} ("${sessionName}") from Jynx command.`);
        }
      } else if (action === "archive") {
        const archived = await setAntigravityConversationArchived(convId, true, { env, fetchImpl });
        if (!archived) {
          ok = false;
        } else {
          changed = true;
          removeAntigravitySessionEntry(convId, home);
          if (stateRef?.lastState?.convId === convId) {
            stateRef.lastState = null;
            saveLastState(null);
          }
          log(`Archived Antigravity conversation ${convId} ("${sessionName}") from Jynx command.`);
        }
      } else if (action === "unarchive") {
        const unarchived = await setAntigravityConversationArchived(convId, false, { env, fetchImpl });
        if (!unarchived) {
          ok = false;
        } else {
          changed = true;
          log(`Restored Antigravity conversation ${convId} ("${sessionName}") from Jynx command.`);
        }
      }
    }

    if (ok) {
      ackedIds.push(cmdId);
    }
  }

  if (ackedIds.length > 0 && conn?.url && conn?.key) {
    try {
      const origin = new URL(conn.url).origin;
      await fetchImpl(`${origin}/v1/agent/session-commands/ack`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${conn.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: ackedIds }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Non-fatal.
    }
  }

  if (changed && conn?.url && conn?.key) {
    await syncLiveAntigravitySessions(conn, { home, env, force: true, fetchImpl }).catch(() => {});
  }

  return { ackedIds };
}

/**
 * Prunes archived Antigravity conversations from ~/.jynx/sessions.json and syncs the
 * authoritative unarchived session list to the Jynx server (`PUT /v1/agent/sessions`).
 */
export async function syncLiveAntigravitySessions(
  conn,
  { home = homedir(), env = process.env, force = false, prevSignature = "", fetchImpl = fetch } = {},
) {
  const live = await fetchLiveAntigravityConversations(env, fetchImpl);
  if (!live) return { synced: false, live: null, signature: prevSignature };

  const doc = updateSessionsRegistryLocked(home, (current) => {
    const nextSessions = {};
    for (const [k, v] of Object.entries(current.sessions)) {
      if (!k.startsWith("antigravity:")) nextSessions[k] = v;
    }
    const mergeAliases = (existing, added) => {
      const out = [];
      const seen = new Set();
      for (const raw of [added, ...(Array.isArray(existing) ? existing : [])]) {
        const val = String(raw || "").trim().slice(0, 40);
        const low = val.toLowerCase();
        if (!val || isPlaceholderSessionName(low) || seen.has(low)) continue;
        seen.add(low);
        out.push(val);
        if (out.length >= 12) break;
      }
      return out;
    };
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
  const seen = new Set();
  const payload = [];
  for (const conv of live) {
    const entry = nextSessions[`antigravity:${conv.id}`];
    const syncName = entry?.name || conv.name;
    if (seen.has(syncName)) continue;
    seen.add(syncName);
    payload.push({
      name: syncName,
      external_id: conv.id,
      seen_at: conv.updatedAt,
      meta: { harness: "antigravity" },
      ...(conv.running ? {} : { status: null }),
    });
  }
  const signature = JSON.stringify(payload.map((p) => [p.name, p.status ?? "running"]));
  if (conn?.url && conn?.key && (force || signature !== prevSignature)) {
    try {
      const origin = new URL(conn.url).origin;
      await fetchImpl(`${origin}/v1/agent/sessions`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${conn.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessions: payload }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Non-fatal.
    }
  }
  return { synced: true, live, signature };
}

/** Looks up a registered Antigravity conversation by alias or session name in ~/.jynx/sessions.json. */
export function findRegisteredSession(sessionName, home = homedir(), { allowedIds = null } = {}) {
  const query = normalizeName(sessionName);
  if (!query || query === "voice" || query === "antigravity") return null;
  const regPath = join(home, ".jynx", "sessions.json");
  if (!existsSync(regPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    const entries = Object.values(doc?.sessions || {})
      .filter(
        (e) =>
          e &&
          e.tool === "antigravity" &&
          e.id &&
          (!allowedIds || allowedIds.has(String(e.id))) &&
          (e.name || (Array.isArray(e.aliases) && e.aliases.length > 0)),
      )
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));

    const entryAliases = (e) => (Array.isArray(e.aliases) ? e.aliases.map(normalizeName).filter(Boolean) : []);

    // 1. Exact alias match (highest priority: matches whatever session string the agent actually passed to Jynx)
    const exactAlias = entries.find((e) => entryAliases(e).includes(query));
    if (exactAlias) return exactAlias;
    // 2. Exact normalized name match
    const exact = entries.find((e) => normalizeName(e.name) === query);
    if (exact) return exact;
    // 3. Substring match on aliases or name
    const sub = entries.find((e) => {
      const candidates = [normalizeName(e.name), ...entryAliases(e)].filter(Boolean);
      return candidates.some((norm) => norm.includes(query) || query.includes(norm));
    });
    if (sub) return sub;
    // 4. Token overlap match across name + aliases (most distinctive tokens win)
    const qTokens = query.split(" ").filter((t) => t.length >= 3);
    if (qTokens.length > 0) {
      let best = null;
      let bestScore = 0;
      for (const e of entries) {
        const allText = [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])].map(normalizeName).join(" ");
        const eTokens = new Set(allText.split(" ").filter((t) => t.length >= 3));
        const overlap = qTokens.filter((t) => eTokens.has(t)).length;
        if (overlap > bestScore) {
          bestScore = overlap;
          best = e;
        }
      }
      if (best) return best;
    }
  } catch {
    // Non-fatal.
  }
  return null;
}

/**
 * Fallback lookup when an agent passed a custom `session` string on a Jynx MCP call
 * before the alias hook recorded it: scans the tail of the 12 most recently active
 * Antigravity transcripts (<20ms) for that exact session string.
 */
export function findConversationByTranscriptSession(sessionName, home = homedir(), { allowedIds = null } = {}) {
  const raw = String(sessionName || "").trim();
  const query = normalizeName(raw);
  if (!query || query === "voice" || query === "antigravity") return null;
  const brainDir = join(home, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return null;
  try {
    const candidates = [];
    for (const dirent of readdirSync(brainDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !UUID_RE.test(dirent.name)) continue;
      if (allowedIds && !allowedIds.has(dirent.name)) continue;
      const logPath = join(brainDir, dirent.name, ".system_generated", "logs", "transcript.jsonl");
      if (!existsSync(logPath)) continue;
      try {
        const st = statSync(logPath);
        candidates.push({ id: dirent.name, logPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Ignore inaccessible log.
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const sessionRe = new RegExp(`\\\\?"session\\\\?"\\s*:\\s*\\\\?"${escaped}\\\\?"`, "i");
    const MAX_TAIL = 96 * 1024;
    for (const item of candidates.slice(0, 12)) {
      let tail = "";
      try {
        const start = Math.max(0, item.size - MAX_TAIL);
        const len = Math.min(item.size, MAX_TAIL);
        const fd = openSync(item.logPath, "r");
        try {
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, start);
          tail = buf.toString("utf8");
        } finally {
          closeSync(fd);
        }
      } catch {
        continue;
      }
      if (sessionRe.test(tail)) {
        return { id: item.id, name: raw, updatedAt: item.mtimeMs };
      }
    }
  } catch {
    // Non-fatal.
  }
  return null;
}

/** Saves a newly created or touched voice conversation (and optional alias) into ~/.jynx/sessions.json. */
const PLACEHOLDER_SESSION_NAMES = new Set(["voice", "voice chat", "antigravity", "antigravity chat", "session", "scratch"]);

function isPlaceholderSessionName(name) {
  const norm = String(name || "").trim().toLowerCase();
  return !norm || PLACEHOLDER_SESSION_NAMES.has(norm);
}

/** Looks up a registered Antigravity conversation by exact conversation ID in ~/.jynx/sessions.json. */
export function findRegisteredSessionById(convId, home = homedir()) {
  const id = String(convId || "").trim();
  if (!id) return null;
  const regPath = join(home, ".jynx", "sessions.json");
  if (!existsSync(regPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    return doc?.sessions?.[`antigravity:${id}`] || null;
  } catch {
    return null;
  }
}

/** Registers a voice-created Antigravity conversation in ~/.jynx/sessions.json for future routing. */
export function registerVoiceSession({ id, name = "", alias = "", agentNamed = false, home = homedir(), now = Date.now() }) {
  if (!id) return;
  const key = `antigravity:${id}`;
  updateSessionsRegistryLocked(home, (doc) => {
    const prev = doc.sessions[key];
    const aliases = [];
    const seen = new Set();
    for (const raw of [alias, ...(Array.isArray(prev?.aliases) ? prev.aliases : [])]) {
      const val = String(raw || "").trim().slice(0, 40);
      const low = val.toLowerCase();
      if (!val || isPlaceholderSessionName(low) || seen.has(low)) continue;
      seen.add(low);
      aliases.push(val);
      if (aliases.length >= 12) break;
    }
    const incomingName = String(name || "").replace(/^Voice:\s*/i, "").trim().slice(0, 40);
    const prevName = String(prev?.name || "").trim();
    let resolvedName;
    if (prev?.agentNamed && !isPlaceholderSessionName(prevName)) {
      resolvedName = prevName;
    } else if (!isPlaceholderSessionName(prevName)) {
      resolvedName = prevName;
    } else if (!isPlaceholderSessionName(incomingName)) {
      resolvedName = incomingName;
    } else {
      resolvedName = "Voice Chat";
    }
    const shouldLockNamed = Boolean((agentNamed && !isPlaceholderSessionName(resolvedName)) || prev?.agentNamed);
    doc.sessions[key] = {
      tool: "antigravity",
      id: String(id),
      name: resolvedName,
      ...(shouldLockNamed ? { agentNamed: true } : {}),
      cwd: prev?.cwd || "",
      ...(aliases.length > 0 ? { aliases } : {}),
      updatedAt: now,
    };
    const kept = Object.entries(doc.sessions)
      .filter(([, entry]) => entry && now - Number(entry.updatedAt || 0) < SESSION_TTL_MS)
      .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
      .slice(0, 40);
    doc.sessions = Object.fromEntries(kept);
    return doc;
  });
}

/** Concise conversation title for the Antigravity sidebar. */
export function shortTitle(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^\[NEW_SESSION\]\s*/i, "")
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
    .replace(/\s*\(Heard by voice[^)]*\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Jynx Voice Request";
  const words = cleaned.split(" ").slice(0, 8).join(" ");
  const capped = words.length > 52 ? `${words.slice(0, 49).trim()}...` : words;
  return `Voice: ${capped}`;
}

/** Short status label shown in Jynx while Antigravity works. */
export function shortStatus(rawText) {
  const cleaned = String(rawText || "")
    .replace(/^\[NEW_SESSION\]\s*/i, "")
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
    .replace(/\s*\(Heard by voice[^)]*\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(" ").slice(0, 7).join(" ");
  if (!words) return "working on voice request";
  const capped = words.length > 48 ? `${words.slice(0, 45).trim()}...` : words;
  return `working on ${capped}`;
}

/** Wraps the user's spoken words into a crisp prompt that guarantees a spoken Jynx reply back to AirPods. */
export function buildVoicePrompt(rawText, sessionLabel = "", persona = null, attachmentLines = []) {
  const cleaned = String(rawText || "").replace(/^\[NEW_SESSION\]\s*/i, "").trim();
  const effectiveLabel = !isPlaceholderSessionName(sessionLabel) ? String(sessionLabel).trim() : "";
  const sessionHint = effectiveLabel
    ? `Pass \`session: "${effectiveLabel}"\` on your Jynx tool calls so the user hears which session is replying.`
    : 'Pick a concise, speakable 2 to 4 word topic title summarizing the user\'s request (for example "Monthly User Cost", "Auth Login Fix", or "App Store Release"; never copy the raw opening words or add a "Voice:" prefix) and pass that exact title as `session` on all your `jynx.status`, `jynx.tell`, and `jynx.ask` calls.';
  const personaParts = [];
  if (persona?.personality) {
    personaParts.push(
      persona.style_hint
        ? `Match the "${persona.personality}" personality (${persona.style_hint}).`
        : `Match the "${persona.personality}" personality.`,
    );
  } else if (persona?.style_hint) {
    personaParts.push(`Speaking style: ${persona.style_hint}.`);
  }
  if (persona?.call_me) {
    personaParts.push(`Address the user as "${persona.call_me}".`);
  }
  const personaLine = personaParts.length > 0 ? `5. Persona: ${personaParts.join(" ")}` : null;
  const attachmentSection =
    Array.isArray(attachmentLines) && attachmentLines.length > 0
      ? ["", "Attached images/files from user (saved locally, inspect via read_file):", ...attachmentLines]
      : [];
  return [
    "Live voice request from the user via Jynx AirPods:",
    `"${cleaned}"`,
    ...attachmentSection,
    "",
    "Instructions:",
    "1. Call `jynx.status` with a brief 3 to 5 word progress label only on meaningful milestones or phase shifts (for example researching, editing files, building, or running tests), not on every rapid tool call. Status updates stay visual on the user's phone by default so they know what is happening without being interrupted.",
    "2. Complete the request thoroughly using your available tools (web search, browser, workspace files, MCP tools, or commands as needed).",
    `3. As soon as you have the answer or finish the task, clear \`jynx.status\` (empty string) and call \`jynx.tell\` with a concise 1 to 3 sentence spoken summary in natural plain prose (no markdown, backticks, bullet lists, raw URLs, or em-dashes) so the user hears your answer in their AirPods. Put any extra detail in the \`text\` field. ${sessionHint}`.trim(),
    "4. If you hit a genuine decision or approval gate, call `jynx.ask` followed by `jynx.get_answer`.",
    ...(personaLine ? [personaLine] : []),
  ].join("\n");
}

/** Derives a single canonical 2-4 word title shared by Antigravity and Jynx so one chat never splits into two sessions. */
export function deriveCanonicalSessionTitle(rawText) {
  let cleaned = String(rawText || "")
    .replace(/^\[NEW_SESSION\]\s*/i, "")
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
    .replace(/\s*\(Heard by voice[^)]*\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  cleaned = cleaned
    .replace(/^(?:hey|hi|hello)\s+(?:jynx|antigravity)[,!\s]+/i, "")
    .replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^(?:help\s+me\s+|i\s+want\s+you\s+to\s+)/i, "")
    .trim();
  const title = friendlyLiveSessionName(cleaned || "Antigravity Chat");
  return isPlaceholderSessionName(title) ? "Voice Request" : title;
}

/** Builds `agentapi new-conversation` args, optionally pinning `--title` and `--model`. */
export function buildNewConversationArgs(prompt, title = "", dispatchCtx = {}) {
  const args = ["new-conversation"];
  const modelArg = typeof dispatchCtx?.modelArg === "string" ? dispatchCtx.modelArg.trim() : "";
  if (modelArg && !modelArg.startsWith("-") && !modelArg.includes("..") && CONTROL_TOKEN_RE.test(modelArg)) {
    args.push(`--model=${modelArg}`);
  }
  const cleanTitle = String(title || "").trim();
  if (cleanTitle) {
    args.push(`--title=${cleanTitle}`);
  }
  args.push("--", prompt);
  return args;
}

/** Builds `agentapi send-message --as-user` args with optional validated `--model`. */
export function buildSendMessageArgs(convId, prompt, dispatchCtx = {}) {
  const args = ["send-message", "--as-user"];
  const modelArg = typeof dispatchCtx?.modelArg === "string" ? dispatchCtx.modelArg.trim() : "";
  if (modelArg && !modelArg.startsWith("-") && !modelArg.includes("..") && CONTROL_TOKEN_RE.test(modelArg)) {
    args.push(`--model=${modelArg}`);
  }
  args.push("--", convId, prompt);
  return args;
}

/** Extracts a conversation UUID from `agentapi` stdout/stderr. */
export function extractConversationId(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const id = parsed?.conversation?.id || parsed?.conversationId || parsed?.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {
    // Plain text output.
  }
  const m = UUID_RE.exec(trimmed);
  return m ? m[0] : null;
}

/** True when the user explicitly asked for a brand-new session. */
export function wantsNewSession(rawText) {
  const trimmed = String(rawText || "").trim();
  if (/^\[NEW_SESSION\]/i.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  return /^(start|open|create)\s+(a\s+)?(new|fresh)\b|\b(new|fresh|separate)\s+(chat|conversation|topic|session)\b|\bstart\s+fresh\b/.test(
    lower,
  );
}

/**
 * True when an unaddressed voice message should continue the active voice conversation.
 * Defaults to staying in the active conversation within the 15-minute continuity window unless
 * the user explicitly asked for a brand-new session, avoiding orphaned "Voice: build it" sprawl.
 */
export function shouldContinueConversation(rawText, lastState, now = Date.now()) {
  if (!lastState?.convId || !lastState?.at) return false;
  if (now - lastState.at > FOLLOW_UP_WINDOW_MS) return false;
  if (wantsNewSession(rawText)) return false;
  return String(rawText || "").trim().length > 0;
}

async function callJynx(conn, toolName, args, timeoutMs = 35_000) {
  const res = await fetch(conn.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${conn.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error(`unauthorized (${res.status})`);
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`http ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const body = await res.json();
  if (!body?.result || body.result.isError) {
    throw new Error(`jynx ${toolName} returned error`);
  }
  return body.result.structuredContent ?? {};
}

function sidecarRuntimeDataDir(home = homedir()) {
  return process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(home, ".jynx");
}

function stateFilePath(home = homedir()) {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  return dataDir ? join(dataDir, "last-voice.json") : join(home, ".jynx", "antigravity-last-voice.json");
}

function loadLastState() {
  const p = stateFilePath();
  if (!p || !existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function saveLastState(state) {
  const p = stateFilePath();
  if (!p) return;
  try {
    if (!state) {
      rmSync(p, { force: true });
      return;
    }
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    writeFileSync(p, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

const CONTROL_TOKEN_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const EFFORT_TOKEN_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Strictly validates `control_meta.effort` (`^[a-zA-Z0-9._-]{1,32}$`, rejecting leading `-` and `..`). */
export function isValidSidecarEffort(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !trimmed.includes("..") && EFFORT_TOKEN_RE.test(trimmed);
}

/** Resolves validated `model` + lowercased `effort` into safe Antigravity dispatch context. */
export function resolveAntigravityDispatchContext(controlMeta) {
  if (!controlMeta || typeof controlMeta !== "object") {
    return { model: null, effort: null, modelArg: null };
  }
  const rawModel = typeof controlMeta.model === "string" ? controlMeta.model.trim() : "";
  const safeModel =
    rawModel && !rawModel.startsWith("-") && !rawModel.includes("..") && CONTROL_TOKEN_RE.test(rawModel)
      ? rawModel
      : null;

  const rawEffort =
    controlMeta.effort ??
    controlMeta.mode_values?.effort ??
    controlMeta.mode_values?.reasoning_effort ??
    controlMeta.mode_values?.["reasoning.effort"];
  const safeEffort = typeof rawEffort === "string" && isValidSidecarEffort(rawEffort) ? rawEffort.trim().toLowerCase() : null;

  let modelArg = safeModel;
  if (safeModel && safeEffort && !safeModel.toLowerCase().includes("orchestrator")) {
    if (/^gemini-/i.test(safeModel)) {
      const stripped = safeModel.replace(/-(?:low|medium|high|xhigh|extra)$/i, "");
      modelArg = `${stripped}-${safeEffort}`;
    }
  }
  return { model: safeModel, effort: safeEffort, modelArg };
}
const UNSAFE_REMOTE_MODE_KEYS = new Set([
  "sandbox_mode",
  "sandbox",
  "permission_mode",
  "approval_policy",
  "auto_approve",
  "dangerously_skip_permissions",
  "bypass_permissions",
]);

function loadApprovedProjectsForSidecar(home = homedir()) {
  for (const file of [join(home, ".jynx", "bridge-projects.json"), join(home, ".jynx", "mac-projects.json")]) {
    try {
      if (!existsSync(file) || lstatSync(file).isSymbolicLink()) continue;
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) {
        return parsed.filter((p) => p && typeof p.name === "string" && typeof p.path === "string");
      }
    } catch {
      // Ignore corrupt file.
    }
  }
  return [];
}

/** Validates Phase 2 control_meta strictly against allowlist regexes and user-approved projects. */
export function validateSidecarControlMeta(rawMeta, { home = homedir() } = {}) {
  if (!rawMeta) return { ok: true, value: null };
  let meta = rawMeta;
  if (typeof meta === "string") {
    if (meta.length > 4096) return { ok: false, reason: "control_meta_too_large" };
    try {
      meta = JSON.parse(meta);
    } catch {
      return { ok: false, reason: "invalid_control_meta_json" };
    }
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return { ok: false, reason: "invalid_control_meta" };
  }
  const out = {};
  for (const field of ["model", "plugin", "command"]) {
    if (meta[field] !== undefined && meta[field] !== null && meta[field] !== "") {
      const v = String(meta[field]).trim();
      if (v.startsWith("-") || !CONTROL_TOKEN_RE.test(v)) {
        return { ok: false, reason: `invalid_${field}` };
      }
      out[field] = v;
    }
  }
  if (meta.effort !== undefined && meta.effort !== null && meta.effort !== "") {
    const eff = String(meta.effort).trim();
    if (!isValidSidecarEffort(eff)) {
      return { ok: false, reason: "invalid_effort" };
    }
    out.effort = eff;
  }
  if (meta.project_id !== undefined && meta.project_id !== null && meta.project_id !== "") {
    const pid = String(meta.project_id).trim();
    if (!PROJECT_ID_RE.test(pid)) {
      return { ok: false, reason: "invalid_project_id" };
    }
    const approved = loadApprovedProjectsForSidecar(home);
    const match = approved.find((p) => {
      if (p.id === pid) return true;
      try {
        const real = realpathSync(p.path);
        const hash = createHash("sha256").update(real).digest("hex").slice(0, 16);
        return hash === pid;
      } catch {
        return false;
      }
    });
    if (!match || !existsSync(match.path)) {
      return { ok: false, reason: "unapproved_project" };
    }
    try {
      out.project = { id: pid, name: match.name.trim(), path: realpathSync(match.path) };
      out.project_id = pid;
    } catch {
      return { ok: false, reason: "unapproved_project" };
    }
  }
  if (meta.mode_values && typeof meta.mode_values === "object" && !Array.isArray(meta.mode_values)) {
    const safeModes = {};
    for (const [k, v] of Object.entries(meta.mode_values).slice(0, 20)) {
      if (!/^[a-zA-Z0-9._-]{1,60}$/.test(k)) return { ok: false, reason: "invalid_mode_key" };
      if (UNSAFE_REMOTE_MODE_KEYS.has(k.toLowerCase())) {
        return { ok: false, reason: "unsafe_mode_override" };
      }
      if (typeof v === "boolean") safeModes[k] = v;
      else if (typeof v === "string" && !v.startsWith("-") && CONTROL_TOKEN_RE.test(v)) safeModes[k] = v;
      else return { ok: false, reason: "invalid_mode_value" };
    }
    if (Object.keys(safeModes).length > 0) out.mode_values = safeModes;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

function sidecarAttachmentExt(mime) {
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

function safeSidecarAttachmentFilename(rawName, mime, idx) {
  const rawBase = basename(String(rawName || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  if (rawBase && rawBase.includes(".")) return rawBase;
  const ext = sidecarAttachmentExt(mime);
  return rawBase ? `${rawBase}.${ext}` : `attachment-${idx + 1}.${ext}`;
}

export async function materializeSidecarNoteAttachments(note, conn, { home = homedir(), fetchImpl = fetch } = {}) {
  if (!note || typeof note !== "object") return [];
  let list = Array.isArray(note.attachments) && note.attachments.length > 0
    ? note.attachments
    : note.attachment
      ? [note.attachment]
      : [];
  const noteId = String(note.id || `note-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  if ((note.attachments_deferred || list.some((a) => !a?.data)) && note.id && conn?.url && conn?.key) {
    try {
      const origin = new URL(conn.url).origin;
      const res = await fetchImpl(`${origin}/v1/agent/notes/${encodeURIComponent(String(note.id))}/attachments`, {
        headers: { Authorization: `Bearer ${conn.key}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const body = await res.json();
        if (Array.isArray(body?.attachments) && body.attachments.length > 0) {
          list = body.attachments;
        }
      }
    } catch {
      // Non-fatal.
    }
  }
  const valid = list.filter((att) => att && typeof att.data === "string" && att.data.length > 0);
  if (valid.length === 0) return [];
  const rootDir = join(home, ".jynx", "attachments");
  const noteDir = join(rootDir, noteId);
  const lines = [];
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    mkdirSync(noteDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < valid.length; i++) {
      const att = valid[i];
      let fname = safeSidecarAttachmentFilename(att.filename, att.mime_type, i);
      let dest = join(noteDir, fname);
      if (existsSync(dest)) {
        fname = `${i + 1}-${fname}`;
        dest = join(noteDir, fname);
      }
      const buf = Buffer.from(att.data, "base64");
      writeFileSync(dest, buf, { mode: 0o600 });
      const cap = att.caption ? `, caption: "${String(att.caption)}"` : "";
      lines.push(`- ${dest} (${att.mime_type || "application/octet-stream"}, ${buf.length} bytes${cap})`);
    }
  } catch {
    // Non-fatal.
  }
  return lines;
}

async function dispatchToAntigravity(rawText, targetSession, lastState, persona = null, conn = null, controlMeta = null, attachmentLines = []) {
  const forceNew = wantsNewSession(rawText);
  const cleanSessionName = targetSession && !isPlaceholderSessionName(targetSession) ? targetSession : "";
  const dispatchCtx = resolveAntigravityDispatchContext(controlMeta);

  // Query Antigravity's live unarchived conversation list when available so archived chats
  // can never be woken by stale aliases or an old continuity target.
  const liveConvs = await fetchLiveAntigravityConversations();
  const allowedIds = liveConvs ? new Set(liveConvs.map((c) => c.id)) : null;

  let targetConvId = null;
  let sessionLabel = cleanSessionName;

  if (!forceNew) {
    if (cleanSessionName) {
      const reg =
        findRegisteredSession(cleanSessionName, homedir(), { allowedIds }) ||
        findConversationByTranscriptSession(cleanSessionName, homedir(), { allowedIds });
      if (reg?.id) {
        targetConvId = reg.id;
        sessionLabel = !isPlaceholderSessionName(reg.name) ? reg.name : cleanSessionName;
        registerVoiceSession({ id: reg.id, name: sessionLabel, alias: cleanSessionName });
      } else {
        const archivedMatch = allowedIds ? findRegisteredSession(cleanSessionName) : null;
        if (archivedMatch?.id) {
          log(`Explicit session "${cleanSessionName}" only matched archived conversation ${archivedMatch.id} (${archivedMatch.name}); refusing to wake archived chat.`);
          if (conn) {
            syncLiveAntigravitySessions(conn, { force: true }).catch(() => {});
          }
          return { missedSession: cleanSessionName, archived: true };
        }
        log(`Explicit session "${cleanSessionName}" did not match any active conversation or recent transcript; refusing to spawn a blank chat.`);
        return { missedSession: cleanSessionName };
      }
    } else if (shouldContinueConversation(rawText, lastState)) {
      if (allowedIds && !allowedIds.has(lastState.convId)) {
        log(`Last voice conversation ${lastState.convId} is archived; starting a fresh conversation instead.`);
      } else {
        targetConvId = lastState.convId;
        const latestReg = findRegisteredSessionById(targetConvId);
        const registeredName = latestReg?.name && !isPlaceholderSessionName(latestReg.name) ? latestReg.name : "";
        const prevName = lastState.name && !isPlaceholderSessionName(lastState.name) ? lastState.name : "";
        sessionLabel = registeredName || prevName || "";
      }
    }
  }

  if (targetConvId) {
    const promptPrefix = controlMeta?.command ? `/${controlMeta.command} ` : "";
    const prompt = buildVoicePrompt(`${promptPrefix}${rawText}`, sessionLabel, persona, attachmentLines);
    try {
      const { stdout, stderr } = await execFileAsync(
        "agentapi",
        buildSendMessageArgs(targetConvId, prompt, dispatchCtx),
        { timeout: 60_000 },
      );
      const modelNote = dispatchCtx.modelArg ? ` model=${dispatchCtx.modelArg}` : "";
      const effortNote = dispatchCtx.effort ? ` effort=${dispatchCtx.effort}` : "";
      log(`Continued existing conversation ${targetConvId} (${sessionLabel || "agent-named"}${modelNote}${effortNote})`);
      const resolvedId = extractConversationId(stdout) || extractConversationId(stderr) || targetConvId;
      registerVoiceSession({ id: resolvedId, name: sessionLabel });
      if (conn && cleanSessionName && sessionLabel && normalizeName(cleanSessionName) !== normalizeName(sessionLabel)) {
        syncLiveAntigravitySessions(conn, { force: true }).catch(() => {});
      }
      return {
        convId: resolvedId,
        name: sessionLabel,
        ...(dispatchCtx.model ? { model: dispatchCtx.model } : {}),
        ...(dispatchCtx.effort ? { effort: dispatchCtx.effort } : {}),
      };
    } catch (err) {
      log(`send-message to ${targetConvId} failed (${err.message}); creating a new conversation instead.`);
    }
  }

  // Brand-new conversation: lock a single canonical title across Antigravity and Jynx tool calls
  // so one conversation never splits into two differently named sessions, and inherit the active
  // Antigravity workspace projectId so the new chat has full workspace permissions.
  const canonicalTitle = deriveCanonicalSessionTitle(rawText);
  const promptPrefix = controlMeta?.command ? `/${controlMeta.command} ` : "";
  const newPrompt = buildVoicePrompt(`${promptPrefix}${rawText}`, canonicalTitle, persona, attachmentLines);
  let projectTarget = null;
  if (controlMeta?.project?.path && Array.isArray(liveConvs)) {
    const targetPath = controlMeta.project.path;
    const regPath = join(homedir(), ".jynx", "sessions.json");
    let sessionsById = {};
    try {
      if (existsSync(regPath)) {
        const parsed = JSON.parse(readFileSync(regPath, "utf8"));
        for (const e of Object.values(parsed?.sessions || {})) {
          if (e?.tool === "antigravity" && e?.id) sessionsById[String(e.id)] = e;
        }
      }
    } catch {
      // Ignore.
    }
    const matchConv = liveConvs.find((c) => {
      if (!c?.projectId) return false;
      const eCwd = sessionsById[c.id]?.cwd;
      if (!eCwd) return false;
      try {
        return realpathSync(eCwd) === targetPath;
      } catch {
        return eCwd === targetPath;
      }
    });
    if (matchConv) {
      projectTarget = { projectId: matchConv.projectId, environmentId: matchConv.environmentId || "" };
    }
  }
  if (!projectTarget) {
    projectTarget = await resolveActiveProjectTarget(liveConvs).catch(() => null);
  }
  let convId = null;
  let finalTitle = canonicalTitle;

  const created = await createAntigravityConversation({
    prompt: newPrompt,
    title: canonicalTitle,
    projectId: projectTarget?.projectId || "",
    environmentId: projectTarget?.environmentId || "",
  });
  if (created?.convId) {
    convId = created.convId;
    if (created.title && !isPlaceholderSessionName(created.title)) {
      finalTitle = friendlyLiveSessionName(created.title);
    }
    log(
      `Started new Antigravity conversation ${convId} ("${finalTitle}", project=${created.projectId || "default"}${dispatchCtx.effort ? `, effort=${dispatchCtx.effort}` : ""}) via ConversationService`,
    );
  } else {
    const { stdout, stderr } = await execFileAsync(
      "agentapi",
      buildNewConversationArgs(newPrompt, canonicalTitle, dispatchCtx),
      { timeout: 60_000 },
    );
    convId = extractConversationId(stdout) || extractConversationId(stderr);
    log(`Started new Antigravity conversation ${convId || "(id-pending)"} ("${finalTitle}") via agentapi fallback`);
  }

  if (!convId) {
    const refreshed = await fetchLiveAntigravityConversations().catch(() => null);
    if (Array.isArray(refreshed)) {
      const targetNorm = normalizeName(finalTitle);
      const hit = refreshed.find((c) => c && (normalizeName(c.name) === targetNorm || normalizeName(c.rawTitle) === targetNorm));
      if (hit?.id) convId = hit.id;
    }
  }

  if (convId) {
    registerVoiceSession({ id: convId, name: finalTitle, agentNamed: true });
  }
  if (conn) {
    syncLiveAntigravitySessions(conn, { force: true }).catch(() => {});
  }
  return {
    convId,
    name: finalTitle,
    ...(dispatchCtx.model ? { model: dispatchCtx.model } : {}),
    ...(dispatchCtx.effort ? { effort: dispatchCtx.effort } : {}),
  };
}

/** Builds the `/v1/agent/socket` WebSocket URL from an MCP endpoint URL. */
export function buildAgentSocketUrl(mcpUrl, { session = "Voice", allSessions = true, clientId = "" } = {}) {
  const url = new URL(mcpUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = "/v1/agent/socket";
  url.search = "";
  if (session) url.searchParams.set("session", session);
  if (allSessions) url.searchParams.set("all_sessions", "1");
  if (clientId) url.searchParams.set("client", clientId);
  return url.toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadSeenNoteIds() {
  const dir = sidecarRuntimeDataDir();
  const p = join(dir, process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ? "seen-note-ids.json" : "antigravity-seen-note-ids.json");
  if (!existsSync(p)) return new Set();
  try {
    const arr = JSON.parse(readFileSync(p, "utf8"));
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

function saveSeenNoteIds(seenSet) {
  const dir = sidecarRuntimeDataDir();
  const p = join(dir, process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ? "seen-note-ids.json" : "antigravity-seen-note-ids.json");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const list = [...seenSet].slice(-500);
    writeFileSync(p, JSON.stringify(list) + "\n", { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

async function processNotes(conn, rawNotes, persona, seenNoteIds, stateRef) {
  const now = Date.now();
  let seenChanged = false;
  try {
    for (const note of rawNotes) {
      const noteId = String(note?.id || "").trim();
      const saidAt = Number(note?.said_at || 0);
      const text = String(note?.text || "").trim();
      if (noteId && seenNoteIds.has(noteId)) continue;
      if (noteId) {
        seenNoteIds.add(noteId);
        seenChanged = true;
      }
    // Never replay historical notes older than 2 minutes (e.g. after first-time sidecar attach or server rollout).
    if (saidAt > 0 && now - saidAt > MAX_NOTE_AGE_MS) {
      log(`Skipping stale historical note ${noteId} (age=${Math.round((now - saidAt) / 1000)}s)`);
      continue;
    }
    if (!text || text.toUpperCase().startsWith("[STATUS_QUERY]")) continue;
    const targetSession = typeof note?.session === "string" ? note.session.trim() : "";
    const forceNewNote = wantsNewSession(text);
    const continuedSession =
      !targetSession && !forceNewNote && shouldContinueConversation(text, stateRef.lastState)
        ? String(stateRef.lastState?.name || "").trim()
        : "";
    const plannedTitle =
      targetSession && !isPlaceholderSessionName(targetSession)
        ? targetSession
        : continuedSession && !isPlaceholderSessionName(continuedSession)
          ? continuedSession
          : deriveCanonicalSessionTitle(text);
    const statusSession = plannedTitle || "Voice Request";
    const metaCheck = validateSidecarControlMeta(note?.control_meta);
    if (!metaCheck.ok) {
      log(`Rejected unsafe control_meta (${metaCheck.reason}) on note ${noteId}`);
      await callJynx(
        conn,
        "tell",
        {
          spoken: "I blocked that remote launch because the project or option is not approved on your computer.",
          text: `Rejected control_meta (${metaCheck.reason}) for note ${noteId}.`,
          session: statusSession,
        },
        8_000,
      ).catch(() => {});
      continue;
    }

    const attachmentLines = await materializeSidecarNoteAttachments(note, conn).catch(() => []);
    log(`Heard voice request (session=${targetSession || statusSession}): "${text.slice(0, 120)}"${attachmentLines.length > 0 ? ` [${attachmentLines.length} attachments]` : ""}`);
    await callJynx(conn, "status", { doing: shortStatus(text), session: statusSession }, 5_000).catch(() => {});

    try {
      const dispatched = await dispatchToAntigravity(text, targetSession, stateRef.lastState, persona, conn, metaCheck.value, attachmentLines);
      if (dispatched?.missedSession) {
        await callJynx(conn, "status", { doing: "", session: statusSession }, 5_000).catch(() => {});
        const spokenMiss = dispatched.archived
          ? `That ${dispatched.missedSession} chat is archived in Antigravity, so I did not wake it. Pick an active session in Jynx or say new chat to start fresh.`
          : `I could not find an open Antigravity chat for ${dispatched.missedSession}, so I did not start a blank chat. Pick an active session in Jynx or say new chat to start fresh.`;
        await callJynx(
          conn,
          "tell",
          {
            spoken: spokenMiss,
            text: `${dispatched.archived ? "Archived" : "Unmapped"} session "${dispatched.missedSession}" for voice request "${text}".`,
            session: statusSession,
          },
          8_000,
        ).catch(() => {});
      } else {
        if (dispatched?.name && normalizeName(statusSession) !== normalizeName(dispatched.name)) {
          if (normalizeName(statusSession) === "voice") {
            await callJynx(conn, "status", { doing: "", session: statusSession }, 5_000).catch(() => {});
          } else {
            await syncLiveAntigravitySessions(conn, { force: true }).catch(() => {});
          }
        }
        stateRef.lastState = { convId: dispatched.convId, name: dispatched.name, at: Date.now() };
        saveLastState(stateRef.lastState);
      }
    } catch (err) {
      log(`agentapi dispatch failed: ${err.message}`);
      await callJynx(conn, "status", { doing: "", session: statusSession }, 5_000).catch(() => {});
      await callJynx(
        conn,
        "tell",
        {
          spoken: "I heard you on Antigravity, but couldn't deliver that to your conversation right now. Check the Jynx Voice Listener sidecar in Antigravity.",
          text: `Jynx Voice Listener failed to dispatch "${text}": ${err.message}`,
          session: statusSession,
        },
        8_000,
      ).catch(() => {});
    }
    }
  } finally {
    if (seenChanged) {
      saveSeenNoteIds(seenNoteIds);
    }
  }
}

function writeSharedPresenceCache(url, phoneLive, phoneConnected = phoneLive, home = homedir()) {
  if (!url) return;
  try {
    const dir = join(home, ".jynx");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, "presence-cache.json"),
      JSON.stringify({
        url: String(url),
        phone_live: phoneLive === true,
        phone_connected: phoneConnected === true,
        at: Date.now(),
        source: "antigravity-sidecar",
      }),
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal.
  }
}

function listenOverWebSocket(conn, { clientId, onNotes, onSessionCommands }) {
  if (typeof globalThis.WebSocket !== "function") {
    return Promise.resolve({ supported: false, sawHello: false, code: 0 });
  }
  const wsUrl = buildAgentSocketUrl(conn.url, { session: "Voice", allSessions: true, clientId });
  return new Promise((resolve) => {
    let socket;
    try {
      socket = new globalThis.WebSocket(wsUrl, {
        headers: { Authorization: `Bearer ${conn.key}` },
      });
    } catch {
      resolve({ supported: false, sawHello: false, code: 0 });
      return;
    }

    let settled = false;
    let sawHello = false;
    let phoneLive = false;
    let phoneConnected = false;
    let currentPersona = null;
    let lastActivity = Date.now();
    let lastPresenceWrite = 0;
    let queue = Promise.resolve();

    const stopWatch = setInterval(() => {
      if (stopRequested) {
        try {
          socket.close(1000, "stopping");
        } catch {
          // Ignore.
        }
      }
    }, 1_000);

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

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearInterval(pingTimer);
      clearInterval(stopWatch);
      queue.finally(() => resolve({ supported: sawHello, sawHello, code }));
    };

    socket.addEventListener("open", () => {
      lastActivity = Date.now();
    });

    socket.addEventListener("message", (event) => {
      lastActivity = Date.now();
      if (typeof event.data !== "string") return;
      if (event.data === "pong") {
        if (sawHello && Date.now() - lastPresenceWrite > 40_000) {
          lastPresenceWrite = Date.now();
          writeSharedPresenceCache(conn.url, phoneLive, phoneConnected);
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
        lastPresenceWrite = Date.now();
        writeSharedPresenceCache(conn.url, phoneLive, phoneConnected);
        if (frame.persona && typeof frame.persona === "object") currentPersona = frame.persona;
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          const p = currentPersona;
          queue = queue.then(() => onNotes(frame.notes, p));
        }
        if (Array.isArray(frame.session_commands) && frame.session_commands.length > 0 && onSessionCommands) {
          queue = queue.then(() => onSessionCommands(frame.session_commands));
        }
      } else if (frame.type === "presence") {
        phoneLive = frame.phone_live === true;
        phoneConnected = frame.phone_connected === true;
        lastPresenceWrite = Date.now();
        writeSharedPresenceCache(conn.url, phoneLive, phoneConnected);
      } else if (frame.type === "notes") {
        const p = frame.persona && typeof frame.persona === "object" ? frame.persona : currentPersona;
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          queue = queue.then(() => onNotes(frame.notes, p));
        }
      } else if (frame.type === "session_commands") {
        if (Array.isArray(frame.commands) && frame.commands.length > 0 && onSessionCommands) {
          queue = queue.then(() => onSessionCommands(frame.commands));
        }
      } else if (frame.type === "persona") {
        currentPersona = frame.persona && typeof frame.persona === "object" ? frame.persona : null;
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

let historySweepInFlight = false;
async function runInProcessHistorySweep(home = homedir()) {
  if (historySweepInFlight) return;
  historySweepInFlight = true;
  try {
    const installedSync = join(home, ".jynx", "session-history-sync.mjs");
    const bundledSync = join(dirname(fileURLToPath(import.meta.url)), "session-history-sync.mjs");
    const syncPath = existsSync(installedSync) ? installedSync : existsSync(bundledSync) ? bundledSync : null;
    if (!syncPath) return;
    const mod = await import(pathToFileURL(syncPath).href);
    if (typeof mod?.runHistorySyncSweep === "function") {
      await mod.runHistorySyncSweep({ home });
    }
  } catch {
    // Non-fatal.
  } finally {
    historySweepInFlight = false;
  }
}

async function runLoop() {
  process.on("SIGTERM", () => {
    stopRequested = true;
    log("Received SIGTERM; stopping cleanly.");
  });
  process.on("SIGINT", () => {
    stopRequested = true;
    log("Received SIGINT; stopping cleanly.");
  });

  log("Starting Jynx Voice Listener sidecar for Antigravity (hibernatable WebSocket with HTTP fallback).");
  const clientId = randomUUID();
  let backoffMs = 2_000;
  let httpFallbackPolls = 0;
  let lastSyncSignature = "";
  const stateRef = { lastState: loadLastState() };
  const seenNoteIds = loadSeenNoteIds();

  // Periodically sync unarchived Antigravity sessions and run lease-guarded history sweep.
  const syncTimer = setInterval(() => {
    if (stopRequested) return;
    runInProcessHistorySweep().catch(() => {});
    const c = loadConnection();
    if (!c) return;
    syncLiveAntigravitySessions(c, { prevSignature: lastSyncSignature })
      .then((res) => {
        if (res?.synced) lastSyncSignature = res.signature;
      })
      .catch(() => {});
  }, 60_000);
  syncTimer.unref?.();

  runInProcessHistorySweep().catch(() => {});

  try {
    while (!stopRequested) {
      const conn = loadConnection();
      if (!conn) {
        log("No Jynx bearer key found in ~/.gemini/config/mcp_config.json or ~/.jynx/config.json; retrying in 15s.");
        await sleep(15_000);
        continue;
      }

      if (!lastSyncSignature) {
        const initialSync = await syncLiveAntigravitySessions(conn, { force: true }).catch(() => null);
        if (initialSync?.synced) lastSyncSignature = initialSync.signature;
      }

      if (httpFallbackPolls === 0) {
        const wsOutcome = await listenOverWebSocket(conn, {
          clientId,
          onNotes: (notes, persona) => processNotes(conn, notes, persona, seenNoteIds, stateRef),
          onSessionCommands: (cmds) => handleAntigravitySessionCommands(conn, cmds, { stateRef }),
        });
        if (stopRequested) break;
        if (wsOutcome.code === 4001) {
          log("Jynx key revoked or rekeyed (4001). Waiting 30s before retrying.");
          await sleep(30_000);
          continue;
        }
        if (wsOutcome.sawHello) {
          backoffMs = 2_000;
          await sleep(1_500);
          continue;
        }
        // WebSocket handshake failed or blocked: fall back to HTTP `listen` for a few cycles before retrying WS.
        httpFallbackPolls = 5;
      }

      try {
        try {
          const origin = new URL(conn.url).origin;
          const cmdRes = await fetch(`${origin}/v1/agent/session-commands`, {
            headers: { Authorization: `Bearer ${conn.key}` },
            signal: AbortSignal.timeout(4000),
          });
          if (cmdRes.ok) {
            const cmdBody = await cmdRes.json();
            if (Array.isArray(cmdBody?.commands) && cmdBody.commands.length > 0) {
              await handleAntigravitySessionCommands(conn, cmdBody.commands, { stateRef });
            }
          }
        } catch {
          // Non-fatal.
        }
        const heard = await callJynx(conn, "listen", { wait_seconds: 25, session: "Voice", all_sessions: true }, 35_000);
        backoffMs = 2_000;
        if (httpFallbackPolls > 0) httpFallbackPolls--;
        if (heard.status === "said" && Array.isArray(heard.user_said) && heard.user_said.length > 0) {
          const persona = heard.persona && typeof heard.persona === "object" ? heard.persona : null;
          await processNotes(conn, heard.user_said, persona, seenNoteIds, stateRef);
        }
      } catch (err) {
        if (httpFallbackPolls > 0) httpFallbackPolls--;
        if (err.status === 401 || err.status === 403) {
          log("Jynx key rejected (401/403). Waiting 30s before retrying.");
          await sleep(30_000);
        } else {
          log(`Poll error (${err.message}); retrying in ${Math.round(backoffMs / 1000)}s.`);
          await sleep(backoffMs);
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    }
  } finally {
    clearInterval(syncTimer);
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
  runLoop().catch((err) => {
    log(`Fatal error: ${err.message}`);
    process.exit(1);
  });
}
