#!/usr/bin/env node
/**
 * Jynx Voice Listener for Antigravity (Native Sidecar).
 *
 * Runs persistently alongside Antigravity (zero LLM tokens while idle), holding
 * a live `jynx.listen` long-poll on Antigravity's Jynx MCP key. Whenever you
 * speak to Antigravity through Jynx AirPods, it immediately wakes Antigravity
 * via `agentapi new-conversation` (or `agentapi send-message` for quick
 * follow-ups) so a real Antigravity agent handles the request and speaks the
 * answer straight back to your AirPods via `jynx.tell`.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SIDECAR_ID = "jynx-voice-listener";
const FOLLOW_UP_WINDOW_MS = 4 * 60 * 1000;
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/;

let stopRequested = false;

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${SIDECAR_ID}] ${msg}`);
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

/** Concise conversation title for the Antigravity sidebar. */
export function shortTitle(rawText) {
  const cleaned = String(rawText || "")
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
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
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = cleaned.split(" ").slice(0, 7).join(" ");
  if (!words) return "working on voice request";
  const capped = words.length > 48 ? `${words.slice(0, 45).trim()}...` : words;
  return `working on ${capped}`;
}

/** Wraps the user's spoken words into a crisp prompt that guarantees a spoken Jynx reply back to AirPods. */
export function buildVoicePrompt(rawText) {
  const cleaned = String(rawText || "").trim();
  return [
    "Live voice request from the user via Jynx AirPods:",
    `"${cleaned}"`,
    "",
    "Instructions:",
    "1. Call `jynx.status` with a brief 3 to 5 word progress label while working.",
    "2. Complete the request thoroughly using your available tools (web search, browser, workspace files, MCP tools, or commands as needed).",
    "3. As soon as you have the answer or finish the task, clear `jynx.status` (empty string) and call `jynx.tell` with a concise 1 to 3 sentence spoken summary in natural plain prose (no markdown, backticks, bullet lists, raw URLs, or em-dashes) so the user hears your answer in their AirPods. Put any extra detail in the `text` field.",
    "4. If you hit a genuine decision or approval gate, call `jynx.ask` followed by `jynx.get_answer`.",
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

/** True when a voice message is clearly a quick follow-up to an active voice conversation. */
export function shouldContinueConversation(rawText, lastState, now = Date.now()) {
  if (!lastState?.convId || !lastState?.at) return false;
  if (now - lastState.at > FOLLOW_UP_WINDOW_MS) return false;
  const lower = String(rawText || "").trim().toLowerCase();
  if (/^(start|open|create)\s+(a\s+)?new\b|\bnew\s+(chat|conversation|topic|session)\b/.test(lower)) {
    return false;
  }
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

async function dispatchToAntigravity(rawText, lastState) {
  const prompt = buildVoicePrompt(rawText);
  const title = shortTitle(rawText);

  if (shouldContinueConversation(rawText, lastState)) {
    try {
      const { stdout, stderr } = await execFileAsync(
        "agentapi",
        ["send-message", "--as-user", lastState.convId, prompt],
        { timeout: 60_000 },
      );
      log(`Sent voice follow-up to conversation ${lastState.convId} (${title})`);
      return extractConversationId(stdout) || extractConversationId(stderr) || lastState.convId;
    } catch (err) {
      log(`send-message to ${lastState.convId} failed (${err.message}); creating a new conversation instead.`);
    }
  }

  const { stdout, stderr } = await execFileAsync(
    "agentapi",
    ["new-conversation", `--title=${title}`, "--", prompt],
    { timeout: 60_000 },
  );
  const convId = extractConversationId(stdout) || extractConversationId(stderr);
  log(`Started new Antigravity conversation ${convId || "(id-pending)"} (${title})`);
  return convId;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  log("Starting Jynx Voice Listener sidecar for Antigravity.");
  let backoffMs = 2_000;
  let lastState = loadLastState();

  while (!stopRequested) {
    const conn = loadConnection();
    if (!conn) {
      log("No Jynx bearer key found in ~/.gemini/config/mcp_config.json or ~/.jynx/config.json; retrying in 15s.");
      await sleep(15_000);
      continue;
    }

    try {
      const heard = await callJynx(conn, "listen", { wait_seconds: 25, session: "Voice" }, 35_000);
      backoffMs = 2_000;
      if (heard.status !== "said" || !Array.isArray(heard.user_said) || heard.user_said.length === 0) {
        continue;
      }

      const combined = heard.user_said
        .map((n) => String(n?.text || "").trim())
        .filter((t) => t && !t.toUpperCase().startsWith("[STATUS_QUERY]"))
        .join(" ")
        .trim();
      if (!combined) continue;

      log(`Heard voice request: "${combined.slice(0, 120)}"`);
      await callJynx(conn, "status", { doing: shortStatus(combined), session: "Voice" }, 5_000).catch(() => {});

      try {
        const convId = await dispatchToAntigravity(combined, lastState);
        lastState = { convId, at: Date.now() };
        saveLastState(lastState);
      } catch (err) {
        log(`agentapi dispatch failed: ${err.message}`);
        await callJynx(conn, "status", { doing: "", session: "Voice" }, 5_000).catch(() => {});
        await callJynx(
          conn,
          "tell",
          {
            spoken: "I heard you on Antigravity, but couldn't start a new conversation right now. Check the Jynx Voice Listener sidecar settings in Antigravity.",
            text: `Jynx Voice Listener failed to dispatch "${combined}": ${err.message}`,
            session: "Voice",
          },
          8_000,
        ).catch(() => {});
      }
    } catch (err) {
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
