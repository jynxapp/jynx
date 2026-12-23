#!/usr/bin/env node
// Sets up Jynx for Claude Code on this Mac. Run it yourself:
//
//   node install.mjs            add it
//   node install.mjs --remove   take it out again
//
// It copies hook.mjs to ~/.jynx, saves the address and key Claude Code already
// has for Jynx to ~/.jynx/config.json (readable only by you), and adds seven
// hooks to ~/.claude/settings.json. Nothing else in that file is touched.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const home = homedir();
const dir = join(home, ".jynx");
const hook = join(dir, "hook.mjs");
const settingsPath = join(home, ".claude", "settings.json");
// [Claude Code's event, the name the hook is run with, seconds allowed, runs in the background, optional matcher]
const HOOKS = [
  ["PermissionRequest", "PermissionRequest", 120, false, null],
  ["PreToolUse", "PreToolUse", 5, false, null],
  ["PreToolUse", "AskQuestion", 105, false, "AskUserQuestion"],
  ["UserPromptSubmit", "UserPromptSubmit", 5, false, null],
  ["Stop", "Stop", 15, false, null],
  ["Stop", "Listen", 600, true, null],
  ["PreCompact", "PreCompact", 8, false, null],
  ["Notification", "Notification", 15, false, null],
  ["SessionEnd", "SessionEnd", 5, false, null],
];
const EVENTS = Object.fromEntries(HOOKS.map(([event]) => [event, true]));
const ours = (entry) => (entry.hooks ?? []).some((h) => String(h.command ?? "").includes("/.jynx/hook.mjs"));

const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
settings.hooks ??= {};
for (const event of Object.keys(EVENTS)) {
  const kept = (settings.hooks[event] ?? []).filter((entry) => !ours(entry));
  if (kept.length > 0) settings.hooks[event] = kept;
  else delete settings.hooks[event];
}

if (process.argv.includes("--remove")) {
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  console.log("Jynx is out of Claude Code's hooks. ~/.jynx is left as it was.");
  process.exit(0);
}

/** Probes whether a Jynx URL + bearer key is currently accepted by the server. */
async function keyWorks(conn) {
  if (!conn?.url || !conn?.key) return false;
  try {
    const res = await fetch(conn.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${conn.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "presence", arguments: {} } }),
      signal: AbortSignal.timeout(4000),
    });
    return res.status === 200;
  } catch {
    // Offline: don't reject a valid-looking config just because there's no network.
    return true;
  }
}

/** Finds Jynx's URL and bearer key from env, existing ~/.jynx/config.json, or ~/.claude.json, preferring a working key. */
async function findConnection() {
  if (process.env.JYNX_URL && process.env.JYNX_KEY) {
    return { url: process.env.JYNX_URL, key: process.env.JYNX_KEY };
  }
  const candidates = [];
  const extract = (server) => {
    const auth = server?.headers?.Authorization ?? "";
    const match = /^bearer\s+(.+)$/i.exec(auth.trim());
    return server?.url && match ? { url: server.url, key: match[1].trim() } : null;
  };
  try {
    const existing = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    if (existing?.url && existing?.key) candidates.push({ url: existing.url, key: existing.key });
  } catch {
    // None yet.
  }
  try {
    const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    const top = extract(claude.mcpServers?.jynx);
    if (top) candidates.push(top);
    for (const project of Object.values(claude.projects ?? {})) {
      const found = extract(project?.mcpServers?.jynx);
      if (found) candidates.push(found);
    }
  } catch {
    // Checked below.
  }
  if (candidates.length === 0) return null;
  for (const conn of candidates) {
    if (await keyWorks(conn)) return conn;
  }
  return candidates[0];
}

const found = await findConnection();
if (!found) {
  console.error(
    "Claude Code has no Jynx key in ~/.claude.json yet. In the Jynx app: Settings, Agents, +, choose Claude Code, and paste its line into Terminal first (or set JYNX_URL and JYNX_KEY).",
  );
  process.exit(1);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "hook.mjs"), hook);
const configPath = join(dir, "config.json");
writeFileSync(configPath, JSON.stringify({ url: found.url, key: found.key }) + "\n", { mode: 0o600 });
chmodSync(configPath, 0o600);

// Pin the current Node binary path so hooks still run under nvm/fnm/GUI PATHs.
const nodeBin = process.execPath;
for (const [event, name, timeout, background, matcher] of HOOKS) {
  (settings.hooks[event] ??= []).push({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: "command", command: `"${nodeBin}" "${hook}" ${name}`, timeout, ...(background ? { asyncRewake: true } : {}) }],
  });
}
mkdirSync(dirname(settingsPath), { recursive: true });
writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
console.log("Done. Start a new Claude Code session. While you are live in Jynx, its permission prompts are asked in your AirPods.");
