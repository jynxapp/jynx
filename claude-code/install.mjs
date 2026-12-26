#!/usr/bin/env node
// Sets up Jynx for Claude Code on this Mac. Run it yourself:
//
//   node install.mjs            add it
//   node install.mjs --remove   take it out again
//
// It copies hook.mjs to ~/.jynx, saves the address and key Claude Code already
// has for Jynx to ~/.jynx/config.json (readable only by you), and adds Jynx
// hooks to ~/.claude/settings.json. Nothing else in that file is touched.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// [Claude Code's event, the name the hook is run with, seconds allowed, runs in the background, optional matcher]
export const HOOKS = [
  ["SessionStart", "SessionStart", 5, false, null],
  ["PermissionRequest", "PermissionRequest", 120, false, null],
  ["PreToolUse", "PreToolUse", 5, false, null],
  ["PreToolUse", "AskQuestion", 105, false, "AskUserQuestion"],
  ["PostToolUse", "PostToolUse", 5, false, null],
  ["PostToolUseFailure", "PostToolUseFailure", 10, false, null],
  ["UserPromptSubmit", "UserPromptSubmit", 5, false, null],
  ["Stop", "Stop", 15, false, null],
  ["Stop", "Listen", 600, true, null],
  ["PreCompact", "PreCompact", 8, false, null],
  ["Notification", "Notification", 15, false, null],
  ["SessionEnd", "SessionEnd", 5, false, null],
];
const EVENTS = Object.fromEntries(HOOKS.map(([event]) => [event, true]));
const ours = (entry) => (entry.hooks ?? []).some((h) => String(h.command ?? "").includes("/.jynx/hook.mjs"));

/** Applies or removes Jynx Claude Code hooks idempotently (keeping parity with cli/jynx-setup.mjs). */
export function applyClaudeInstallHooks(settings, { hookPath, nodeBin = process.execPath, remove = false } = {}) {
  const next = structuredClone(settings ?? {});
  next.hooks ??= {};
  for (const event of Object.keys(EVENTS)) {
    const kept = (next.hooks[event] ?? []).filter((entry) => !ours(entry));
    if (kept.length > 0) next.hooks[event] = kept;
    else delete next.hooks[event];
  }
  if (remove) {
    if (Object.keys(next.hooks).length === 0) delete next.hooks;
    return next;
  }
  for (const [event, name, timeout, background, matcher] of HOOKS) {
    (next.hooks[event] ??= []).push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: "command", command: `"${nodeBin}" "${hookPath}" ${name}`, timeout, ...(background ? { asyncRewake: true } : {}) }],
    });
  }
  return next;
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
async function findConnection(home = homedir(), dir = join(home, ".jynx")) {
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

async function runInstall() {
  const home = homedir();
  const dir = join(home, ".jynx");
  const hook = join(dir, "hook.mjs");
  const settingsPath = join(home, ".claude", "settings.json");
  const existingSettings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};

  if (process.argv.includes("--remove")) {
    const removed = applyClaudeInstallHooks(existingSettings, { hookPath: hook, remove: true });
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify(removed, null, 2) + "\n");
    console.log("Jynx is out of Claude Code's hooks. ~/.jynx is left as it was.");
    process.exit(0);
  }

  const found = await findConnection(home, dir);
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
  const updated = applyClaudeInstallHooks(existingSettings, { hookPath: hook, nodeBin: process.execPath, remove: false });
  mkdirSync(dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify(updated, null, 2) + "\n");
  console.log("Done. Start a new Claude Code session. While you are live in Jynx, its permission prompts are asked in your AirPods.");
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
  runInstall().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
