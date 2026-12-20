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
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SIDECAR_ID = "jynx-voice-listener";
const FOLLOW_UP_WINDOW_MS = 4 * 60 * 1000;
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

/** Reads Antigravity's Jynx MCP connection (preferring Antigravity's own key so delivered_live matches Antigravity). */
export function loadConnection(home = homedir()) {
  if (process.env.JYNX_URL && process.env.JYNX_KEY) {
    return { url: process.env.JYNX_URL.trim(), key: process.env.JYNX_KEY.trim() };
  }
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
    // Fall through to ~/.jynx/config.json.
  }
  const jynxCfg = join(home, ".jynx", "config.json");
  try {
    if (existsSync(jynxCfg)) {
      const doc = JSON.parse(readFileSync(jynxCfg, "utf8"));
      if (doc?.url && doc?.key) return { url: String(doc.url).trim(), key: String(doc.key).trim() };
    }
  } catch {
    // No config yet.
  }
  return null;
}

/** Looks up a registered Antigravity conversation by alias or session name in ~/.jynx/sessions.json. */
export function findRegisteredSession(sessionName, home = homedir()) {
  const query = normalizeName(sessionName);
  if (!query || query === "voice" || query === "antigravity") return null;
  const regPath = join(home, ".jynx", "sessions.json");
  if (!existsSync(regPath)) return null;
  try {
    const doc = JSON.parse(readFileSync(regPath, "utf8"));
    const entries = Object.values(doc?.sessions || {})
      .filter((e) => e && e.tool === "antigravity" && e.id && (e.name || (Array.isArray(e.aliases) && e.aliases.length > 0)))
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
export function findConversationByTranscriptSession(sessionName, home = homedir()) {
  const raw = String(sessionName || "").trim();
  const query = normalizeName(raw);
  if (!query || query === "voice" || query === "antigravity") return null;
  const brainDir = join(home, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return null;
  try {
    const candidates = [];
    for (const dirent of readdirSync(brainDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !UUID_RE.test(dirent.name)) continue;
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
export function registerVoiceSession({ id, name, alias = "", home = homedir(), now = Date.now() }) {
  if (!id || !name) return;
  const regPath = join(home, ".jynx", "sessions.json");
  let doc = { version: 1, sessions: {} };
  try {
    if (existsSync(regPath)) {
      const parsed = JSON.parse(readFileSync(regPath, "utf8"));
      if (parsed && typeof parsed.sessions === "object") doc = parsed;
    }
  } catch {
    // Recreate cleanly.
  }
  const key = `antigravity:${id}`;
  const prev = doc.sessions[key];
  const aliases = [];
  const seen = new Set();
  for (const raw of [alias, ...(Array.isArray(prev?.aliases) ? prev.aliases : [])]) {
    const val = String(raw || "").trim().slice(0, 40);
    const low = val.toLowerCase();
    if (!val || low === "voice" || low === "antigravity" || seen.has(low)) continue;
    seen.add(low);
    aliases.push(val);
    if (aliases.length >= 12) break;
  }
  doc.sessions[key] = {
    tool: "antigravity",
    id: String(id),
    name: prev?.name || String(name).replace(/^Voice:\s*/i, "").trim().slice(0, 40) || "Voice Chat",
    cwd: prev?.cwd || "",
    ...(aliases.length > 0 ? { aliases } : {}),
    updatedAt: now,
  };
  const kept = Object.entries(doc.sessions)
    .filter(([, entry]) => entry && now - Number(entry.updatedAt || 0) < SESSION_TTL_MS)
    .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
    .slice(0, 40);
  doc.sessions = Object.fromEntries(kept);
  mkdirSync(join(home, ".jynx"), { recursive: true, mode: 0o700 });
  writeFileSync(regPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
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
export function buildVoicePrompt(rawText, sessionLabel = "", persona = null) {
  const cleaned = String(rawText || "").replace(/^\[NEW_SESSION\]\s*/i, "").trim();
  const sessionHint = sessionLabel ? `Pass \`session: "${sessionLabel}"\` on your Jynx tool calls so the user hears which session is replying.` : "";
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
  return [
    "Live voice request from the user via Jynx AirPods:",
    `"${cleaned}"`,
    "",
    "Instructions:",
    "1. Call `jynx.status` with a brief 3 to 5 word progress label while working.",
    "2. Complete the request thoroughly using your available tools (web search, browser, workspace files, MCP tools, or commands as needed).",
    `3. As soon as you have the answer or finish the task, clear \`jynx.status\` (empty string) and call \`jynx.tell\` with a concise 1 to 3 sentence spoken summary in natural plain prose (no markdown, backticks, bullet lists, raw URLs, or em-dashes) so the user hears your answer in their AirPods. Put any extra detail in the \`text\` field. ${sessionHint}`.trim(),
    "4. If you hit a genuine decision or approval gate, call `jynx.ask` followed by `jynx.get_answer`.",
    ...(personaLine ? [personaLine] : []),
  ].join("\n");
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
  return /^(start|open|create)\s+(a\s+)?new\b|\bnew\s+(chat|conversation|topic|session)\b/.test(lower);
}

/** True when a voice message is clearly a quick follow-up to an active voice conversation. */
export function shouldContinueConversation(rawText, lastState, now = Date.now()) {
  if (!lastState?.convId || !lastState?.at) return false;
  if (now - lastState.at > FOLLOW_UP_WINDOW_MS) return false;
  if (wantsNewSession(rawText)) return false;
  const lower = String(rawText || "").trim().toLowerCase();
  return /^(also|and|actually|wait|what about|how about|can you also|follow up|followup|yes|yeah|no|nope|okay|ok|do that|go ahead|tell me more|more details)\b/.test(
    lower,
  );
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

function stateFilePath() {
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (!dataDir) return null;
  return join(dataDir, "last-voice.json");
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
    mkdirSync(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, { recursive: true });
    writeFileSync(p, JSON.stringify(state, null, 2) + "\n");
  } catch {
    // Non-fatal.
  }
}

async function dispatchToAntigravity(rawText, targetSession, lastState, persona = null) {
  const forceNew = wantsNewSession(rawText);
  const title = shortTitle(rawText);
  const cleanSessionName = targetSession && targetSession !== "Voice" ? targetSession : "";

  let targetConvId = null;
  let sessionLabel = cleanSessionName || title.replace(/^Voice:\s*/i, "");

  if (!forceNew) {
    if (cleanSessionName) {
      const reg =
        findRegisteredSession(cleanSessionName) ||
        findConversationByTranscriptSession(cleanSessionName);
      if (reg?.id) {
        targetConvId = reg.id;
        sessionLabel = cleanSessionName;
        registerVoiceSession({ id: reg.id, name: reg.name || cleanSessionName, alias: cleanSessionName });
      } else {
        log(`Explicit session "${cleanSessionName}" did not match any registered conversation or recent transcript; refusing to spawn a blank chat.`);
        return { missedSession: cleanSessionName };
      }
    } else if (shouldContinueConversation(rawText, lastState)) {
      targetConvId = lastState.convId;
      sessionLabel = lastState.name || sessionLabel;
    }
  }

  const prompt = buildVoicePrompt(rawText, sessionLabel, persona);

  if (targetConvId) {
    try {
      const { stdout, stderr } = await execFileAsync(
        "agentapi",
        ["send-message", "--as-user", targetConvId, prompt],
        { timeout: 60_000 },
      );
      log(`Continued existing conversation ${targetConvId} (${sessionLabel})`);
      const resolvedId = extractConversationId(stdout) || extractConversationId(stderr) || targetConvId;
      registerVoiceSession({ id: resolvedId, name: sessionLabel });
      return { convId: resolvedId, name: sessionLabel };
    } catch (err) {
      log(`send-message to ${targetConvId} failed (${err.message}); creating a new conversation instead.`);
    }
  }

  const { stdout, stderr } = await execFileAsync(
    "agentapi",
    ["new-conversation", `--title=${title}`, "--", prompt],
    { timeout: 60_000 },
  );
  const convId = extractConversationId(stdout) || extractConversationId(stderr);
  const cleanName = title.replace(/^Voice:\s*/i, "").trim().slice(0, 40) || "Voice Chat";
  if (convId) {
    registerVoiceSession({ id: convId, name: cleanName });
  }
  log(`Started new Antigravity conversation ${convId || "(id-pending)"} (${title})`);
  return { convId, name: cleanName };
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
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (!dir) return new Set();
  const p = join(dir, "seen-note-ids.json");
  if (!existsSync(p)) return new Set();
  try {
    const arr = JSON.parse(readFileSync(p, "utf8"));
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch {
    return new Set();
  }
}

function saveSeenNoteIds(seenSet) {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const list = [...seenSet].slice(-500);
    writeFileSync(join(dir, "seen-note-ids.json"), JSON.stringify(list) + "\n");
  } catch {
    // Non-fatal.
  }
}

async function processNotes(conn, rawNotes, persona, seenNoteIds, stateRef) {
  const now = Date.now();
  for (const note of rawNotes) {
    const noteId = String(note?.id || "").trim();
    const saidAt = Number(note?.said_at || 0);
    const text = String(note?.text || "").trim();
    if (noteId && seenNoteIds.has(noteId)) continue;
    if (noteId) {
      seenNoteIds.add(noteId);
      saveSeenNoteIds(seenNoteIds);
    }
    // Never replay historical notes older than 2 minutes (e.g. after first-time sidecar attach or server rollout).
    if (saidAt > 0 && now - saidAt > MAX_NOTE_AGE_MS) {
      log(`Skipping stale historical note ${noteId} (age=${Math.round((now - saidAt) / 1000)}s)`);
      continue;
    }
    if (!text || text.toUpperCase().startsWith("[STATUS_QUERY]")) continue;
    const targetSession = typeof note?.session === "string" ? note.session.trim() : "";
    const statusSession = targetSession || "Voice";

    log(`Heard voice request (session=${targetSession || "default"}): "${text.slice(0, 120)}"`);
    await callJynx(conn, "status", { doing: shortStatus(text), session: statusSession }, 5_000).catch(() => {});

    try {
      const dispatched = await dispatchToAntigravity(text, targetSession, stateRef.lastState, persona);
      if (dispatched?.missedSession) {
        await callJynx(conn, "status", { doing: "", session: statusSession }, 5_000).catch(() => {});
        await callJynx(
          conn,
          "tell",
          {
            spoken: `I could not find an open Antigravity chat for ${dispatched.missedSession}, so I did not start a blank chat. Pick an active session in Jynx or say new chat to start fresh.`,
            text: `Unmapped session "${dispatched.missedSession}" for voice request "${text}".`,
            session: statusSession,
          },
          8_000,
        ).catch(() => {});
      } else {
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
}

function listenOverWebSocket(conn, { clientId, onNotes }) {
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
    let currentPersona = null;
    let lastActivity = Date.now();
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
      if (typeof event.data !== "string" || event.data === "pong") return;
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      if (frame.type === "hello") {
        sawHello = true;
        if (frame.persona && typeof frame.persona === "object") currentPersona = frame.persona;
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          const p = currentPersona;
          queue = queue.then(() => onNotes(frame.notes, p));
        }
      } else if (frame.type === "notes") {
        const p = frame.persona && typeof frame.persona === "object" ? frame.persona : currentPersona;
        if (Array.isArray(frame.notes) && frame.notes.length > 0) {
          queue = queue.then(() => onNotes(frame.notes, p));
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
  const stateRef = { lastState: loadLastState() };
  const seenNoteIds = loadSeenNoteIds();

  while (!stopRequested) {
    const conn = loadConnection();
    if (!conn) {
      log("No Jynx bearer key found in ~/.gemini/config/mcp_config.json or ~/.jynx/config.json; retrying in 15s.");
      await sleep(15_000);
      continue;
    }

    if (httpFallbackPolls === 0) {
      const wsOutcome = await listenOverWebSocket(conn, {
        clientId,
        onNotes: (notes, persona) => processNotes(conn, notes, persona, seenNoteIds, stateRef),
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
