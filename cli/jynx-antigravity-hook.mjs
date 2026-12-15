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

export function deriveSessionName(event, existingName = "") {
  const cwd = String(event?.cwd || (Array.isArray(event?.workspacePaths) ? event.workspacePaths[0] : "") || "").trim();
  const prompt = String(event?.lastUserInput || "")
    .replace(/\s+/g, " ")
    .trim();

  if (existingName && existingName.length >= 2 && existingName.toLowerCase() !== "antigravity") {
    return existingName;
  }
  if (cwd) {
    const folder = basename(cwd).replace(/[-_]+/g, " ").trim();
    if (folder) {
      return (folder.charAt(0).toUpperCase() + folder.slice(1)).slice(0, 36);
    }
  }
  if (prompt) {
    const clean = prompt
      .replace(/^live voice request from the user via jynx airpods:\s*"?/i, "")
      .replace(/["`#*_]/g, "")
      .trim();
    const words = clean.split(/\s+/).filter(Boolean).slice(0, 5).join(" ");
    if (words) {
      const capped = words.length > 36 ? words.slice(0, 36).trim() : words;
      return capped.charAt(0).toUpperCase() + capped.slice(1);
    }
  }
  return "Antigravity Chat";
}

export function upsertSessionRegistry({ tool, id, name, cwd = "", home = homedir(), now = Date.now() }) {
  if (!tool || !id || !name) return null;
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
  const finalName = String(name).trim().slice(0, 40) || prev?.name || "Session";
  doc.sessions[key] = {
    tool,
    id: String(id),
    name: finalName,
    cwd: String(cwd || prev?.cwd || ""),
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
  let event = {};
  try {
    event = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return;
  }
  const convId = String(event.rootConversationId || event.conversationId || "").trim();
  if (!convId) return;

  const home = homedir();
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
  const name = deriveSessionName(event, existingName);
  upsertSessionRegistry({ tool: "antigravity", id: convId, name, cwd, home });

  const conn = loadAntigravityJynxConn(home);
  await pingPresence(conn, name);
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
