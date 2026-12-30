#!/usr/bin/env node
/**
 * Jynx Desktop Bridge (Windows, WSL2, Linux & macOS).
 *
 * Cross-platform companion daemon giving Windows, WSL2, and Linux users full
 * away-from-desk parity with Jynx Mac Companion:
 *   - Voice session launcher in approved local project folders (Windows Terminal, PowerShell, WSL, tmux, Linux terminals)
 *   - Headless voice task runner ([VOICE_TASK]) with --resume continuity from ~/.jynx/sessions.json
 *   - Webhook & Voice-to-Ship [AUTO_LAUNCH] execution
 *   - Smart active-agent keep-awake (Win32 SetThreadExecutionState, systemd-inhibit, caffeinate)
 *   - [STATUS_QUERY] responder & 3-minute pending approval stall alerts
 *   - Background login auto-start installer (Windows Task Scheduler, Linux systemd, macOS LaunchAgent)
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isSymbolicLinkPath,
  recordDeletedSession,
  stageCoreModules,
  updateSessionsRegistry,
} from "./core/fs-atomic.mjs";
import { claudeDesktopDir, vsCodeUserDir } from "./core/paths.mjs";
import {
  classifyFailure,
  CONTROL_META_KEYS,
  E2EE_ENVELOPE_PREFIX,
  E2EE_KEY_MISMATCH_MARKER,
  isEncryptedEnvelope,
  isValidEffortToken,
  redactSecrets,
  validateControlMeta as validateControlMetaCore,
} from "./core/security.mjs";
import {
  apiOriginFromMcpUrl,
  callMcpTool as callMcpToolCore,
  materializeAttachments,
  writePresenceCache as writeSharedPresenceCache,
} from "./core/transport.mjs";
import {
  buildHeadlessArgsForHarness,
  buildInteractiveLaunchCommandForHarness,
  cleanupNativeSessionForHarness,
  setNativeSessionArchivedForHarness,
  shellQuotePosix,
  shellQuotePowerShell,
} from "./harnesses/adapters.mjs";
import {
  canonicalHarnessId,
  detectActiveHarnessesFromProcesses,
  getAllBackupModelChains,
  getCrossHarnessFailoverOrder,
  getHarness,
  getHarnessDisplayName,
  HARNESSES,
  inferHarnessFromAgentName,
  platformCompanionRoute,
  resolveDefaultHarness,
  resolveSpokenHarness,
} from "./harnesses/registry.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Supported coding agents driven directly from canonical `harnesses.json`. */
export const SUPPORTED_AGENT_TOOLS = HARNESSES.map((h) => ({
  id: h.id,
  displayName: h.displayName,
  candidateBinaries: [...(h.detection?.binaries || [])],
}));

const TOOL_BY_ID = new Map(SUPPORTED_AGENT_TOOLS.map((t) => [t.id, t]));

export function getAgentTool(id) {
  const canonical = canonicalHarnessId(id);
  return canonical ? TOOL_BY_ID.get(canonical) || null : null;
}

export function agentDisplayName(id) {
  const canonical = canonicalHarnessId(id);
  if (canonical) return getHarnessDisplayName(canonical);
  const s = String(id || "").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : "Agent";
}

export function normalizeSpokenText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[-_]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

export function toolFromSpoken(normalizedText) {
  return resolveSpokenHarness(normalizedText);
}

export function defaultCompanionLabel(plat = platform()) {
  return platformCompanionRoute(plat).displayName;
}

export function defaultDevicePhrase(plat = platform()) {
  return platformCompanionRoute(plat).devicePhrase;
}

export function defaultConfigPath(home = homedir()) {
  const companionPath = join(home, ".jynx", "keys", "companion.json");
  if (existsSync(companionPath)) return companionPath;
  return join(home, ".jynx", "config.json");
}

export function loadJynxConfig(configPath = defaultConfigPath()) {
  if (!existsSync(configPath)) return null;
  try {
    const data = JSON.parse(readFileSync(configPath, "utf8"));
    const url = typeof data?.url === "string" ? data.url.trim() : "";
    const key = typeof data?.key === "string" ? data.key.trim() : "";
    if (!url || !key) return null;
    return { url, key };
  } catch {
    return null;
  }
}

export function defaultProjectsPath(home = homedir()) {
  return join(home, ".jynx", "bridge-projects.json");
}

export function loadApprovedProjects({ home = homedir(), projectsPath } = {}) {
  const primary = projectsPath ?? defaultProjectsPath(home);
  const candidates = projectsPath ? [primary] : [primary, join(home, ".jynx", "mac-projects.json")];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) {
        return parsed
          .filter((p) => p && typeof p.name === "string" && typeof p.path === "string")
          .map((p) => ({
            id: typeof p.id === "string" && p.id ? p.id : randomUUID(),
            name: p.name.trim(),
            path: p.path,
            defaultTool: getAgentTool(p.defaultTool)?.id || null,
          }));
      }
    } catch {
      // Ignore corrupt file and try next candidate
    }
  }
  return [];
}

export function saveApprovedProjects(projects, { home = homedir(), projectsPath } = {}) {
  const file = projectsPath ?? defaultProjectsPath(home);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  if (isSymbolicLinkPath(file)) {
    throw new Error(`Refusing to write symlinked projects file: ${file}`);
  }
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(projects, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  return file;
}

export function addApprovedProject(
  dirPath,
  { name, defaultTool = null, home = homedir(), projectsPath, allowMissing = false } = {},
) {
  const resolved = resolve(dirPath);
  if (!allowMissing && !existsSync(resolved)) {
    throw new Error(`Folder does not exist: ${resolved}`);
  }
  const toolId =
    getAgentTool(defaultTool)?.id ||
    resolveDefaultHarness({ installedTools: detectInstalledTools({ home }) }) ||
    null;
  const projects = loadApprovedProjects({ home, projectsPath });
  const existing = projects.find((p) => p.path.toLowerCase() === resolved.toLowerCase());
  if (existing) {
    if (name && name.trim()) existing.name = name.trim();
    existing.defaultTool = toolId;
    saveApprovedProjects(projects, { home, projectsPath });
    return { project: existing, added: false, projects };
  }
  const project = {
    id: randomUUID(),
    name: (name && name.trim()) || basename(resolved) || "project",
    path: resolved,
    defaultTool: toolId,
  };
  projects.push(project);
  saveApprovedProjects(projects, { home, projectsPath });
  return { project, added: true, projects };
}

export function removeApprovedProject(nameOrPath, { home = homedir(), projectsPath } = {}) {
  const needle = String(nameOrPath || "").trim().toLowerCase();
  const projects = loadApprovedProjects({ home, projectsPath });
  const before = projects.length;
  const remaining = projects.filter(
    (p) => p.name.toLowerCase() !== needle && p.path.toLowerCase() !== needle && p.id.toLowerCase() !== needle,
  );
  const removed = before - remaining.length;
  if (removed > 0) saveApprovedProjects(remaining, { home, projectsPath });
  return { removed, projects: remaining };
}

/** True when spoken text looks like a request to start/launch/open a new coding session or [AUTO_LAUNCH]. */
export function looksLikeLaunchCommand(rawText) {
  const trimmed = String(rawText || "").trim();
  if (trimmed.toUpperCase().startsWith("[AUTO_LAUNCH]")) return true;
  const lower = ` ${trimmed.toLowerCase()} `;
  const triggers = [
    " start ",
    " launch ",
    " open ",
    " spin up ",
    " kick off ",
    " create ",
    " new session ",
    " start a session ",
    " start session ",
  ];
  return triggers.some((t) => lower.includes(t));
}

function mentionsUnknownProject(normalizedText) {
  const inIdx = normalizedText.indexOf(" in ");
  const onIdx = normalizedText.indexOf(" on ");
  let after = null;
  if (inIdx !== -1) after = normalizedText.slice(inIdx + 4);
  else if (onIdx !== -1) after = normalizedText.slice(onIdx + 4);
  if (after === null) return false;

  const firstTokens = after.split(" ").filter(Boolean).slice(0, 3).join(" ");
  const toolNames = HARNESSES.flatMap((h) => [h.id, h.displayName, ...(h.spokenAliases || []), ...(h.aliases || [])])
    .map(normalizeSpokenText)
    .filter(Boolean);
  if (toolNames.some((t) => firstTokens === t || firstTokens.startsWith(`${t} `))) {
    return false;
  }
  return firstTokens.length > 0;
}

function extractLaunchPrompt(trimmed, lower) {
  const connectors = [
    " and ask it to ",
    " and get it to ",
    " and tell it to ",
    " and have it ",
    " and just get it to ",
    " and just ",
    " to ",
    " and ",
  ];
  for (const conn of connectors) {
    const idx = lower.indexOf(conn);
    if (idx !== -1) {
      const tail = trimmed.slice(idx + conn.length).trim();
      if (tail) return tail;
    }
  }
  return null;
}

/**
 * Parses spoken launch requests ("start claude in jynx-server to run the tests")
 * and [AUTO_LAUNCH] tasks. Never matches unapproved directories.
 */
export function parseLaunchCommand(rawText, approvedProjects) {
  const trimmed = String(rawText || "").trim();
  const projects = Array.isArray(approvedProjects) ? approvedProjects : [];
  if (!trimmed || projects.length === 0) return null;

  if (trimmed.toUpperCase().startsWith("[AUTO_LAUNCH]")) {
    const body = trimmed.slice("[AUTO_LAUNCH]".length).trim();
    if (!body) return null;
    const norm = normalizeSpokenText(body);
    const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
    const project = sorted.find((p) => norm.includes(normalizeSpokenText(p.name))) || projects[0];
    const explicitTool = toolFromSpoken(norm);
    const fallbackTool =
      getAgentTool(project.defaultTool)?.id ||
      resolveDefaultHarness({ installedTools: detectInstalledTools() });
    const tool = explicitTool || fallbackTool;
    if (!tool) return null;
    return {
      tool,
      project,
      initialPrompt: body,
    };
  }

  const lower = trimmed.toLowerCase();
  const triggers = ["start ", "launch ", "open ", "spin up ", "kick off ", "new session ", "run "];
  if (!triggers.some((t) => lower.includes(t))) return null;

  const normalizedText = normalizeSpokenText(lower);
  const explicitTool = toolFromSpoken(normalizedText);
  const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
  const matchedProject = sorted.find((p) => normalizedText.includes(normalizeSpokenText(p.name)));

  let project = null;
  if (matchedProject) {
    project = matchedProject;
  } else if (explicitTool && !mentionsUnknownProject(normalizedText)) {
    project = projects[0];
  } else {
    return null;
  }

  const fallbackTool =
    getAgentTool(project.defaultTool)?.id ||
    resolveDefaultHarness({ installedTools: detectInstalledTools() });
  const tool = explicitTool || fallbackTool;
  if (!tool) return null;
  const initialPrompt = extractLaunchPrompt(trimmed, lower);
  return { tool, project, initialPrompt };
}

/** Reads ~/.jynx/sessions.json and fuzzy-matches spoken session names & aliases. */
export function loadRegisteredSessions(sessionsPath = join(homedir(), ".jynx", "sessions.json"), { includeArchived = false } = {}) {
  if (!existsSync(sessionsPath)) return [];
  try {
    const doc = JSON.parse(readFileSync(sessionsPath, "utf8"));
    const map = doc?.sessions;
    if (!map || typeof map !== "object") return [];
    return Object.values(map)
      .filter((s) => s && typeof s.tool === "string" && typeof s.id === "string" && typeof s.name === "string" && (includeArchived || s.archived !== true))
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  } catch {
    return [];
  }
}

export function inferHarnessToolFromAgentName(agentName) {
  return inferHarnessFromAgentName(agentName);
}

function recordLocalDeletedSession(tool, id, home = homedir(), now = Date.now()) {
  return recordDeletedSession(tool, id, home, now);
}

/** Mirrors Jynx archive/unarchive natively for harnesses with an on-disk archive representation (Codex, OpenCode). */
export function setNativeHarnessSessionArchived({ tool, id, archived = true, home = homedir() }) {
  return setNativeSessionArchivedForHarness({ tool, id, archived, home });
}

/** Clears a deleted session from Jynx hook state and the owning harness's local session store. */
export function cleanupNativeHarnessSession({ tool, id, home = homedir() }) {
  return cleanupNativeSessionForHarness({ tool, id, home });
}

/** Applies delete/archive/unarchive session commands to ~/.jynx/sessions.json and native harness files. */
export function applyLocalSessionCommands(
  commands,
  { home = homedir(), sessionsPath = join(homedir(), ".jynx", "sessions.json"), logger = () => {} } = {},
) {
  if (!Array.isArray(commands) || commands.length === 0) return [];
  const ackedIds = [];
  const regDir = dirname(sessionsPath);

  updateSessionsRegistry(
    home,
    (doc) => {
      for (const cmd of commands) {
        const cmdId = String(cmd?.id || "").trim();
        const action = String(cmd?.action || "").trim().toLowerCase();
        const sessionName = String(cmd?.session_name || "").trim();
        const agentName = String(cmd?.agent_name || "").trim();
        if (!cmdId || !sessionName || !["delete", "archive", "unarchive"].includes(action)) continue;

        const toolHint = inferHarnessToolFromAgentName(agentName);
        if (toolHint && getHarness(toolHint)?.capabilities?.ownsSessionLifecycle) {
          // Harnesses that own their own lifecycle (e.g. Antigravity sidecar) handle ConversationService archive/delete.
          continue;
        }
        const normQuery = normalizeSessionKey(sessionName);
        const matchedKeys = [];
        for (const [key, entry] of Object.entries(doc.sessions || {})) {
          if (!entry || typeof entry !== "object") continue;
          const entryTool = canonicalHarnessId(entry.tool) || String(entry.tool || "").toLowerCase();
          if (getHarness(entryTool)?.capabilities?.ownsSessionLifecycle) continue;
          if (toolHint && entryTool !== toolHint) continue;
          const candidates = [
            entry.name,
            ...(Array.isArray(entry.aliases) ? entry.aliases : []),
            entry.cwd ? basename(String(entry.cwd)) : "",
          ]
            .map(normalizeSessionKey)
            .filter(Boolean);
          if (candidates.includes(normQuery)) {
            matchedKeys.push(key);
          }
        }

        for (const key of matchedKeys) {
          const entry = doc.sessions[key];
          if (action === "delete") {
            cleanupNativeHarnessSession({ tool: entry.tool, id: entry.id, home });
            recordLocalDeletedSession(entry.tool, entry.id, home);
            delete doc.sessions[key];
            logger(`Cleared deleted ${entry.tool} session "${entry.name}" (${entry.id}) from harness.`);
          } else if (action === "archive") {
            setNativeHarnessSessionArchived({ tool: entry.tool, id: entry.id, archived: true, home });
            entry.archived = true;
            logger(`Archived ${entry.tool} session "${entry.name}" (${entry.id}) in harness registry.`);
          } else if (action === "unarchive") {
            setNativeHarnessSessionArchived({ tool: entry.tool, id: entry.id, archived: false, home });
            if ("archived" in entry) {
              delete entry.archived;
            }
          }
        }

        ackedIds.push(cmdId);
      }
      return doc;
    },
    { dir: regDir, skipIfUnchanged: true },
  );

  return ackedIds;
}

function normalizeSessionKey(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function findRegisteredSession(query, { preferredTool = null, sessions = null, sessionsPath } = {}) {
  const normQuery = normalizeSessionKey(query);
  if (!normQuery) return null;
  const all = sessions ?? loadRegisteredSessions(sessionsPath);
  const pool = preferredTool ? all.filter((s) => String(s.tool).toLowerCase() === preferredTool) : all;
  const ordered = [...pool].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

  const aliasHit = ordered.find(
    (s) => Array.isArray(s.aliases) && s.aliases.some((a) => normalizeSessionKey(a) === normQuery),
  );
  if (aliasHit) return aliasHit;

  const exact = ordered.find((s) => normalizeSessionKey(s.name) === normQuery);
  if (exact) return exact;

  const sub = ordered.find((s) => {
    const n = normalizeSessionKey(s.name);
    return n && (n.includes(normQuery) || normQuery.includes(n));
  });
  if (sub) return sub;

  const qTokens = normQuery.split(" ").filter((t) => t.length >= 3);
  if (qTokens.length === 0) return null;
  let best = null;
  let bestScore = 0;
  for (const s of ordered) {
    const sTokens = new Set(normalizeSessionKey(s.name).split(" ").filter((t) => t.length >= 3));
    const score = qTokens.filter((t) => sTokens.has(t)).length;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

/** Parses active coding agent process names from `tasklist /FO CSV /NH` (Windows) or `ps -eo comm=` (POSIX). */
export function parseActiveToolsFromProcessOutput(output, plat = platform()) {
  const lines = String(output || "")
    .split(/\r?\n/)
    .map((raw) => {
      const line = raw.trim();
      if (!line) return "";
      if (plat === "win32" && line.startsWith('"')) {
        const m = line.match(/^"([^"]+)"/);
        if (m) return m[1];
      }
      return line;
    })
    .filter(Boolean);
  return detectActiveHarnessesFromProcesses(lines);
}

export function detectActiveTools({ plat = platform(), execFileSyncImpl = execFileSync } = {}) {
  try {
    const out =
      plat === "win32"
        ? execFileSyncImpl("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 3000, windowsHide: true })
        : execFileSyncImpl("ps", ["-eo", "comm="], { encoding: "utf8", timeout: 3000 });
    return parseActiveToolsFromProcessOutput(out, plat);
  } catch {
    return [];
  }
}

/** Cross-platform smart keep-awake controller (Win32 SetThreadExecutionState, systemd-inhibit, caffeinate). */
export class SleepGuard {
  constructor({ plat = platform(), spawnImpl = spawn } = {}) {
    this.plat = plat;
    this.spawnImpl = spawnImpl;
    this.child = null;
  }

  get isActive() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  setActive(active) {
    if (active) {
      if (this.isActive) return;
      try {
        let child = null;
        if (this.plat === "win32") {
          const psScript = [
            "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
            "$k32 = Add-Type -MemberDefinition $sig -Name 'JynxK32' -Namespace 'Win32' -PassThru",
            "[void]$k32::SetThreadExecutionState(2147483651)",
            "[void][Console]::In.ReadLine()",
          ].join("; ");
          child = this.spawnImpl(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellCommand(psScript)],
            { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
          );
        } else if (this.plat === "darwin") {
          child = this.spawnImpl("/usr/bin/caffeinate", ["-i"], { stdio: "ignore" });
        } else {
          child = this.spawnImpl(
            "systemd-inhibit",
            ["--what=idle", "--who=Jynx", "--why=Coding agent active", "sleep", "infinity"],
            { stdio: "ignore" },
          );
        }
        child.on("error", () => {
          if (this.child === child) this.child = null;
        });
        child.on("exit", () => {
          if (this.child === child) this.child = null;
        });
        this.child = child;
      } catch {
        this.child = null;
      }
    } else if (this.child) {
      const c = this.child;
      this.child = null;
      try {
        if (c.stdin && !c.stdin.destroyed) c.stdin.end();
      } catch {
        // ignore
      }
      try {
        c.kill();
      } catch {
        // ignore
      }
    }
  }
}

export { CONTROL_META_KEYS, isValidEffortToken, shellQuotePosix, shellQuotePowerShell };

export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

function resolveValidatedEffort(meta) {
  if (!meta || typeof meta !== "object") return null;
  const raw =
    meta.effort ??
    meta.mode_values?.effort ??
    meta.mode_values?.reasoning_effort ??
    meta.mode_values?.["reasoning.effort"];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return isValidEffortToken(trimmed) ? trimmed.toLowerCase() : null;
}

const SKILL_NAME_RE = /^[a-zA-Z0-9._-]{1,60}$/;

/**
 * Resolves an opaque `skill:<name>` token to a local non-symlink `SKILL.md` file
 * across all installed coding harness skill roots on this machine.
 * Never accepts raw paths from the network.
 */
export function resolveCrossHarnessSkillFile(pluginToken, home = homedir()) {
  if (typeof pluginToken !== "string") return null;
  const trimmed = pluginToken.trim();
  const rawName = trimmed.startsWith("skill:") ? trimmed.slice(6) : trimmed;
  if (!SKILL_NAME_RE.test(rawName)) return null;

  const targetLower = rawName.toLowerCase();
  const roots = [
    join(home, ".claude", "skills"),
    join(home, ".agents", "skills"),
    join(home, ".gemini", "config", "skills"),
    join(home, ".gemini", "antigravity", "builtin", "skills"),
    join(home, ".codex", "skills"),
    join(home, ".cursor", "skills"),
    join(home, ".gemini", "skills"),
  ];
  // Also include installed Antigravity plugin skill folders (~/.gemini/config/plugins/*/skills).
  try {
    const pluginsRoot = join(home, ".gemini", "config", "plugins");
    const pst = lstatSync(pluginsRoot);
    if (pst.isDirectory() && !pst.isSymbolicLink()) {
      for (const d of readdirSync(pluginsRoot, { withFileTypes: true })) {
        if (d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith(".")) {
          roots.push(join(pluginsRoot, d.name, "skills"));
        }
      }
    }
  } catch {
    // Ignore missing plugins root.
  }

  const findInDir = (dirPath, depth) => {
    if (depth > 3) return null;
    let entries;
    try {
      const st = lstatSync(dirPath);
      if (!st.isDirectory() || st.isSymbolicLink()) return null;
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const d of entries) {
      if (!d.isDirectory() || d.isSymbolicLink() || d.name.startsWith(".")) continue;
      const childPath = join(dirPath, d.name);
      const skillMd = join(childPath, "SKILL.md");
      let hasSkillMd = false;
      try {
        const sst = lstatSync(skillMd);
        hasSkillMd = sst.isFile() && !sst.isSymbolicLink();
      } catch {
        hasSkillMd = false;
      }
      if (hasSkillMd) {
        if (d.name.toLowerCase() === targetLower) {
          try {
            return { name: d.name, path: realpathSync(skillMd) };
          } catch {
            return { name: d.name, path: skillMd };
          }
        }
        continue;
      }
      if (depth < 3) {
        const nested = findInDir(childPath, depth + 1);
        if (nested) return nested;
      }
    }
    return null;
  };

  for (const root of roots) {
    const found = findInDir(root, 0);
    if (found) return found;
  }
  return null;
}

function applyCrossHarnessSkillPrompt(basePrompt, meta, home = homedir()) {
  if (!meta?.plugin || !String(meta.plugin).startsWith("skill:")) return basePrompt;
  const resolved = resolveCrossHarnessSkillFile(meta.plugin, home);
  if (!resolved) return basePrompt;
  const directive = `First read and follow the skill instructions in ${resolved.path} before answering.`;
  return basePrompt ? `${directive}\n\n${basePrompt}` : directive;
}

/**
 * Strictly validates Phase 2 `control_meta` against allowlist regexes, registered
 * capabilities (`controllable === true`), and explicitly user-approved projects ONLY.
 */
export function validateControlMeta(rawMeta, { approvedProjects = [], capabilities = null } = {}) {
  return validateControlMetaCore(rawMeta, {
    approvedProjects,
    capabilities,
    resolveSkillFile: resolveCrossHarnessSkillFile,
  });
}

/** Builds an injection-safe terminal launch command for Windows PowerShell or POSIX shells. */
export function buildLaunchCommand(request, plat = platform()) {
  const basePrompt = String(request?.initialPrompt || "").trim();
  const tool = getAgentTool(request?.tool)?.id;
  if (!tool) {
    throw new Error(`Unsupported or missing harness for launch: ${request?.tool || "(none)"}`);
  }
  const dirPath = String(request?.project?.path || "");
  const validatedMeta = request?.controlMeta
    ? validateControlMeta(request.controlMeta, {
        approvedProjects: request?.project ? [request.project] : [],
      })
    : { ok: true, value: null };
  if (!validatedMeta.ok) {
    throw new Error(`Unsafe control_meta: ${validatedMeta.reason}`);
  }
  const meta = validatedMeta.value;
  const commandPrompt = meta?.command
    ? basePrompt
      ? `/${meta.command} ${basePrompt}`
      : `/${meta.command}`
    : basePrompt;
  const prompt = applyCrossHarnessSkillPrompt(commandPrompt, meta);
  const safeEffort = resolveValidatedEffort(meta);

  return buildInteractiveLaunchCommandForHarness({ tool, dirPath, prompt, meta, safeEffort, plat });
}

export function defaultSearchDirs({ plat = platform(), home = homedir(), env = process.env } = {}) {
  const pathSep = plat === "win32" ? ";" : ":";
  const pathEntries = String(env?.PATH || env?.Path || "")
    .split(pathSep)
    .map((s) => s.trim())
    .filter(Boolean);

  if (plat === "win32") {
    const appData = env?.APPDATA || join(home, "AppData", "Roaming");
    const localAppData = env?.LOCALAPPDATA || join(home, "AppData", "Local");
    const extras = [
      join(home, ".local", "bin"),
      join(appData, "npm"),
      join(localAppData, "Programs"),
      join(home, ".gemini", "antigravity", "bin"),
      join(home, "scoop", "shims"),
    ];
    return [...new Set([...extras, ...pathEntries])];
  }

  const extras = [
    join(home, ".local", "bin"),
    join(home, ".gemini", "antigravity", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
  return [...new Set([...extras, ...pathEntries])];
}

export function findBinaryInDirs(binName, { dirs, plat = platform(), existsSyncImpl = existsSync } = {}) {
  const searchDirs = dirs ?? defaultSearchDirs({ plat });
  const exts = plat === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${binName}${ext}`);
      if (existsSyncImpl(candidate)) return candidate;
    }
  }
  return null;
}

export function detectInstalledTools({ plat = platform(), home = homedir(), env = process.env, existsSyncImpl = existsSync } = {}) {
  const dirs = defaultSearchDirs({ plat, home, env });
  const localAppData = env?.LOCALAPPDATA || join(home, "AppData", "Local");
  const codeUserDir = vsCodeUserDir(home, plat, env);
  const claudeDeskDir = claudeDesktopDir(home, plat, env);

  return HARNESSES.filter((h) => {
    const det = h.detection || {};
    if (det.vscodeExtensionPrefix) {
      return existsSyncImpl(join(codeUserDir, "globalStorage", det.vscodeExtensionPrefix));
    }
    if (h.id === "claude-desktop") {
      if (plat === "darwin") {
        return (
          (det.macAppBundles || []).some((app) => existsSyncImpl(`/Applications/${app}`)) ||
          existsSyncImpl(join(claudeDeskDir, "claude_desktop_config.json"))
        );
      }
      if (plat === "win32") {
        return (
          existsSyncImpl(join(localAppData, "AnthropicClaude", "claude.exe")) ||
          existsSyncImpl(join(claudeDeskDir, "claude_desktop_config.json"))
        );
      }
      return (
        Boolean(findBinaryInDirs("claude-desktop", { dirs, plat, existsSyncImpl })) ||
        existsSyncImpl(join(claudeDeskDir, "claude_desktop_config.json"))
      );
    }

    for (const bin of det.binaries || []) {
      if (findBinaryInDirs(bin, { dirs, plat, existsSyncImpl })) return true;
    }
    if (plat === "darwin") {
      for (const app of det.macAppBundles || []) {
        if (existsSyncImpl(`/Applications/${app}`)) return true;
      }
    } else if (plat === "win32") {
      if (
        h.id === "windsurf" &&
        (existsSyncImpl(join(localAppData, "Programs", "windsurf", "Windsurf.exe")) ||
          existsSyncImpl(join(localAppData, "Programs", "Windsurf", "Windsurf.exe")))
      ) {
        return true;
      }
      if (h.id === "vscode" && existsSyncImpl(join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"))) {
        return true;
      }
    }
    return false;
  }).map((h) => h.id);
}

/** Opens an approved coding agent session in Windows Terminal / PowerShell, tmux / Linux terminal, or macOS Terminal. */
export function launchInTerminal(
  request,
  { plat = platform(), env = process.env, existsSyncImpl = existsSync, spawnImpl = spawn, findBinaryImpl = findBinaryInDirs } = {},
) {
  const dirPath = request?.project?.path;
  if (!dirPath || !existsSyncImpl(dirPath)) return false;

  const cmd = buildLaunchCommand(request, plat);
  try {
    if (plat === "win32") {
      const encoded = encodePowerShellCommand(cmd);
      const pwsh = findBinaryImpl("pwsh", { plat }) ? "pwsh.exe" : "powershell.exe";
      const wt = findBinaryImpl("wt", { plat });
      if (wt) {
        const child = spawnImpl(wt, ["-d", dirPath, pwsh, "-NoLogo", "-NoExit", "-EncodedCommand", encoded], {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        child.unref?.();
        return true;
      }
      const child = spawnImpl("cmd.exe", ["/c", "start", "", pwsh, "-NoLogo", "-NoExit", "-EncodedCommand", encoded], {
        cwd: dirPath,
        detached: true,
        stdio: "ignore",
        windowsHide: false,
      });
      child.unref?.();
      return true;
    }

    if (plat === "darwin") {
      const child = spawnImpl(
        "/usr/bin/osascript",
        [
          "-e",
          "on run argv",
          "-e",
          'tell application "Terminal" to do script (item 1 of argv)',
          "-e",
          "end run",
          "--",
          cmd,
        ],
        { detached: true, stdio: "ignore" },
      );
      child.unref?.();
      return true;
    }

    // Linux / WSL: prefer tmux if inside tmux or headless (no DISPLAY), otherwise open native terminal emulator.
    const safeShell = shellQuotePosix(env?.SHELL || "sh");
    const hasGui = Boolean(env?.DISPLAY || env?.WAYLAND_DISPLAY);
    const tmux = findBinaryImpl("tmux", { plat });
    if (tmux && (env?.TMUX || !hasGui)) {
      const child = spawnImpl(tmux, ["new-window", "-c", dirPath, "sh", "-lc", `${cmd}; exec ${safeShell}`], {
        detached: true,
        stdio: "ignore",
      });
      child.unref?.();
      return true;
    }
    const linuxTerms = [
      ["x-terminal-emulator", ["-e", "sh", "-lc", `${cmd}; exec ${safeShell}`]],
      ["gnome-terminal", ["--", "sh", "-lc", `${cmd}; exec ${safeShell}`]],
      ["konsole", ["-e", "sh", "-lc", `${cmd}; exec ${safeShell}`]],
      ["kitty", ["sh", "-lc", `${cmd}; exec ${safeShell}`]],
      ["alacritty", ["-e", "sh", "-lc", `${cmd}; exec ${safeShell}`]],
      ["xterm", ["-e", "sh", "-lc", `${cmd}; exec ${safeShell}`]],
    ];
    for (const [bin, args] of linuxTerms) {
      const found = findBinaryImpl(bin, { plat });
      if (found) {
        const child = spawnImpl(found, args, { cwd: dirPath, detached: true, stdio: "ignore" });
        child.unref?.();
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Parses pending questions from GET /v1/desktop/pending (or /v1/mac/pending). */
export function parsePendingQuestions(data) {
  const rows = Array.isArray(data?.questions) ? data.questions : [];
  return rows
    .filter((row) => row && typeof row.id === "string")
    .map((row) => {
      const spoken = String(row.spoken ?? row.text ?? "");
      const choices = Array.isArray(row.choices) ? row.choices.map(String) : [];
      return {
        id: row.id,
        agentName: String(row.agent?.name ?? "Agent"),
        spoken,
        choices,
        serious: Boolean(row.confirm ?? row.serious ?? false),
        createdAtMs: Number(row.created_at) || 0,
        isEncrypted: isEncryptedEnvelope(spoken),
      };
    });
}

/** Emits a single gentle reminder when any pending question sits unanswered past thresholdSeconds. */
export class StallAlertTracker {
  constructor(thresholdSeconds = 180) {
    this.thresholdSeconds = thresholdSeconds;
    this.alertedIds = new Set();
  }

  newlyStalled(questions, nowMs = Date.now()) {
    const openIds = new Set(questions.map((q) => q.id));
    for (const id of [...this.alertedIds]) {
      if (!openIds.has(id)) this.alertedIds.delete(id);
    }
    const triggered = [];
    for (const q of questions) {
      if (!q.createdAtMs || this.alertedIds.has(q.id)) continue;
      if ((nowMs - q.createdAtMs) / 1000 >= this.thresholdSeconds) {
        this.alertedIds.add(q.id);
        triggered.push(q);
      }
    }
    return triggered;
  }
}

export const UPDATE_COMPONENTS_PREFIX = "[UPDATE_COMPONENTS]";

export function isUpdateComponentsCommand(rawText) {
  return String(rawText || "").trim().toUpperCase().startsWith(UPDATE_COMPONENTS_PREFIX);
}

/** Runs a cross-harness session history & capability sweep via session-history-sync.mjs. */
export async function sweepAllHarnessSessions({
  home = homedir(),
  plat = platform(),
  force = false,
  fetchImpl = globalThis.fetch,
  preferHomeSync = false,
  bustImportCache = false,
} = {}) {
  const localSync = join(__dirname, "session-history-sync.mjs");
  const homeSync = join(home, ".jynx", "session-history-sync.mjs");
  const candidates = preferHomeSync ? [homeSync, localSync] : [localSync, homeSync];
  const syncPath = candidates.find((p) => existsSync(p)) || null;
  if (!syncPath) return { ok: false, skipped: "sync_script_missing" };
  const baseHref = pathToFileURL(syncPath).href;
  const mod = await import(bustImportCache ? `${baseHref}?t=${Date.now()}` : baseHref);
  if (typeof mod?.runHistorySyncSweep !== "function") {
    return { ok: false, skipped: "sweep_unavailable" };
  }
  return await mod.runHistorySyncSweep({ home, plat, force, fetchImpl });
}

/**
 * Safely spawns `npx -y getjynx@latest --skill --with-rules` without invoking a shell
 * (resolving `.cmd` shims on Windows via buildSafeSpawnSpec).
 */
export async function runUpdateComponents({
  plat = platform(),
  home = homedir(),
  env = process.env,
  spawnImpl = spawn,
  findBinaryImpl = findBinaryInDirs,
  existsSyncImpl = existsSync,
  timeoutMs = 120_000,
} = {}) {
  const dirs = defaultSearchDirs({ plat, home, env });
  const npxPath = findBinaryImpl("npx", { dirs, plat, existsSyncImpl }) || (plat === "win32" ? "npx.cmd" : "npx");
  const argv = ["-y", "getjynx@latest", "--skill", "--with-rules"];
  const spec = buildSafeSpawnSpec(npxPath, argv, { plat, existsSyncImpl });

  return new Promise((resolveOutcome) => {
    let settled = false;
    let timedOut = false;
    const errChunks = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOutcome(result);
    };

    let child;
    try {
      child = spawnImpl(spec.command, spec.args, {
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({ ok: false, detail: err?.message || String(err) });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Ignore.
      }
    }, Math.max(1_000, timeoutMs));

    child.stderr?.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", (err) => finish({ ok: false, detail: err?.message || String(err) }));
    child.on("close", (code) => {
      if (timedOut) {
        finish({ ok: false, detail: "timed out" });
        return;
      }
      if (code === 0) {
        finish({ ok: true });
      } else {
        const detail = Buffer.concat(errChunks).toString("utf8").trim().slice(0, 240) || `exit code ${code ?? -1}`;
        finish({ ok: false, detail });
      }
    });
  });
}

export function isStatusQuery(rawText) {
  return String(rawText || "").trim().toUpperCase().startsWith("[STATUS_QUERY]");
}

export function formatStatusReply({ query, activeTools = [], pendingQuestions = [], devicePhrase = defaultDevicePhrase() }) {
  const askedTool = toolFromSpoken(query);
  const pendingCount = pendingQuestions.length;
  const pendingText =
    pendingCount === 0
      ? "with no pending approvals"
      : `with ${pendingCount} pending ${pendingCount === 1 ? "approval" : "approvals"}`;

  if (askedTool) {
    const askedName = agentDisplayName(askedTool);
    if (activeTools.includes(askedTool)) {
      return `${askedName} is running on ${devicePhrase} right now, ${pendingText}.`;
    }
    if (activeTools.length === 0) {
      return `${askedName} doesn't look active on ${devicePhrase} right now, and no other coding agents are running.`;
    }
    const others = activeTools.map(agentDisplayName).join(" and ");
    return `${askedName} isn't running on ${devicePhrase} right now, though ${others} ${activeTools.length === 1 ? "is" : "are"} active, ${pendingText}.`;
  }

  if (activeTools.length === 0) {
    return `No coding agents are actively running on ${devicePhrase} right now, ${pendingText}.`;
  }
  const list = activeTools.map(agentDisplayName).join(", ");
  return `On ${devicePhrase} right now, ${list} ${activeTools.length === 1 ? "is" : "are"} active, ${pendingText}.`;
}

export const FLOW_ACTION_PREFIX = "[FLOW_ACTION";
export { E2EE_ENVELOPE_PREFIX, E2EE_KEY_MISMATCH_MARKER, isEncryptedEnvelope };
export const FLOW_ACTION_MAX_TTL_SECONDS = 86_400;

export function defaultFlowAllowlistPath(home = homedir()) {
  return join(home, ".jynx", "flow-allowlist.json");
}

export function loadFlowAllowlist({ home = homedir(), allowlistPath } = {}) {
  const path = allowlistPath || defaultFlowAllowlistPath(home);
  if (isSymbolicLinkPath(path) || !existsSync(path)) return { scripts: {}, imessage_recipients: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const scripts = parsed?.scripts && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)
      ? parsed.scripts
      : {};
    const imessage_recipients = Array.isArray(parsed?.imessage_recipients)
      ? parsed.imessage_recipients.filter((r) => typeof r === "string" && r.trim() !== "")
      : [];
    return { scripts, imessage_recipients };
  } catch {
    return { scripts: {}, imessage_recipients: [] };
  }
}

export function saveFlowAllowlist(allowlist, { home = homedir(), allowlistPath } = {}) {
  const path = allowlistPath || defaultFlowAllowlistPath(home);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  if (isSymbolicLinkPath(path)) {
    throw new Error(`Refusing to write symlinked flow allowlist: ${path}`);
  }
  const normalized = {
    scripts: allowlist?.scripts && typeof allowlist.scripts === "object" ? allowlist.scripts : {},
    imessage_recipients: Array.isArray(allowlist?.imessage_recipients) ? allowlist.imessage_recipients : [],
  };
  writeFileSync(path, JSON.stringify(normalized, null, 2), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  return normalized;
}

export function isFlowRecipientAllowed(recipient, allowlist) {
  const target = String(recipient || "").trim().toLowerCase();
  if (!target) return false;
  const list = Array.isArray(allowlist?.imessage_recipients) ? allowlist.imessage_recipients : [];
  return list.some((entry) => String(entry || "").trim().toLowerCase() === target);
}

export function addFlowScript(id, { command, args, cwd } = {}, opts = {}) {
  const cleanId = String(id || "").trim();
  const cleanCmd = String(command || "").trim();
  if (!cleanId || !cleanCmd) return null;
  const allowlist = loadFlowAllowlist(opts);
  const entry = { command: cleanCmd };
  if (Array.isArray(args)) entry.args = args.map(String);
  if (cwd && String(cwd).trim()) entry.cwd = String(cwd).trim();
  allowlist.scripts[cleanId] = entry;
  saveFlowAllowlist(allowlist, opts);
  return allowlist;
}

export function removeFlowScript(id, opts = {}) {
  const allowlist = loadFlowAllowlist(opts);
  delete allowlist.scripts[String(id || "").trim()];
  saveFlowAllowlist(allowlist, opts);
  return allowlist;
}

export function addFlowRecipient(handle, opts = {}) {
  const clean = String(handle || "").trim();
  if (!clean) return null;
  const allowlist = loadFlowAllowlist(opts);
  if (!isFlowRecipientAllowed(clean, allowlist)) {
    allowlist.imessage_recipients.push(clean);
    saveFlowAllowlist(allowlist, opts);
  }
  return allowlist;
}

export function removeFlowRecipient(handle, opts = {}) {
  const target = String(handle || "").trim().toLowerCase();
  const allowlist = loadFlowAllowlist(opts);
  allowlist.imessage_recipients = allowlist.imessage_recipients.filter(
    (entry) => String(entry || "").trim().toLowerCase() !== target,
  );
  saveFlowAllowlist(allowlist, opts);
  return allowlist;
}

export function isFlowAction(rawText) {
  return String(rawText || "").trim().toUpperCase().startsWith(FLOW_ACTION_PREFIX);
}

export function parseFlowAction(rawText, { defaultCreatedAtMs = null } = {}) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed.toUpperCase().startsWith(FLOW_ACTION_PREFIX)) return null;
  const closeIdx = trimmed.indexOf("]");
  if (closeIdx === -1) return null;

  const header = trimmed.slice(FLOW_ACTION_PREFIX.length, closeIdx);
  const body = trimmed.slice(closeIdx + 1).trim();
  const attrs = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g;
  let match;
  while ((match = re.exec(header)) !== null) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }

  const kind = String(attrs.kind || "").toLowerCase();
  if (!["agent", "script", "imessage"].includes(kind)) return null;

  const rawTtl = attrs.ttl_sec ?? attrs.ttl_seconds;
  const parsedTtl = rawTtl !== undefined && String(rawTtl).trim() !== "" ? Number(String(rawTtl).trim()) : NaN;
  const ttlSec =
    Number.isFinite(parsedTtl) && parsedTtl >= 1 && parsedTtl <= FLOW_ACTION_MAX_TTL_SECONDS
      ? Math.floor(parsedTtl)
      : null;

  const validDefaultCreated =
    typeof defaultCreatedAtMs === "number" && Number.isFinite(defaultCreatedAtMs) && defaultCreatedAtMs > 0
      ? defaultCreatedAtMs
      : null;

  let createdAtMs = null;
  if (attrs.created_at !== undefined) {
    const rawCreated = String(attrs.created_at).trim();
    const parsedCreated = rawCreated !== "" ? Number(rawCreated) : NaN;
    if (Number.isFinite(parsedCreated) && parsedCreated > 0) {
      // Anchor creation time to min(created_at, server said_at) so spoofed future timestamps cannot extend TTL.
      createdAtMs = validDefaultCreated !== null ? Math.min(parsedCreated, validDefaultCreated) : parsedCreated;
    } else {
      // Explicitly invalid/NaN/non-positive created_at fails closed as expired.
      createdAtMs = null;
    }
  } else {
    createdAtMs = validDefaultCreated;
  }

  const headlessRaw = String(attrs.headless || "").toLowerCase();
  const headless = headlessRaw === "1" || headlessRaw === "true" || headlessRaw === "yes";

  return {
    kind,
    actionId: attrs.action_id ? attrs.action_id.trim() || null : null,
    ttlSec,
    createdAtMs,
    project: attrs.project ? attrs.project.trim() || null : null,
    scriptId: attrs.script_id ? attrs.script_id.trim() || null : null,
    recipient: attrs.recipient ? attrs.recipient.trim() || null : null,
    headless,
    body,
    isEncrypted: isEncryptedEnvelope(body),
  };
}

export function formatFlowActionResultText(actionId, result) {
  const cleanId = String(actionId || "").trim().replace(/["\]]/g, "");
  const summary = String(result?.summary || "").trim();
  if (!cleanId) return summary;
  const status = String(result?.status || "failed").trim();
  return `[FLOW_ACTION_RESULT id="${cleanId}" status="${status}"] ${summary}`;
}

export function isFlowActionExpired(action, nowMs = Date.now()) {
  if (!action || !Number.isFinite(nowMs)) return true;
  if (
    typeof action.ttlSec !== "number" ||
    !Number.isFinite(action.ttlSec) ||
    action.ttlSec < 1 ||
    action.ttlSec > FLOW_ACTION_MAX_TTL_SECONDS
  ) {
    return true;
  }
  if (typeof action.createdAtMs !== "number" || !Number.isFinite(action.createdAtMs) || action.createdAtMs <= 0) {
    return true;
  }
  return action.createdAtMs + action.ttlSec * 1000 < nowMs;
}

export function splitCommandArgv(command) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escaping = false;
  for (const ch of String(command || "")) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

export function resolveFlowAgentAction(action, approvedProjects = []) {
  if (!action || action.kind !== "agent") {
    return { status: "rejected", summary: "Not an agent flow action." };
  }
  if (action.isEncrypted) {
    return { status: "rejected", summary: "Encrypted flow action skipped (decrypt on device)." };
  }
  const prompt = String(action.body || "").trim();
  if (!prompt) {
    return { status: "rejected", summary: "Flow agent action had an empty prompt." };
  }

  let matchedProject = null;
  if (action.project) {
    const wanted = action.project.toLowerCase();
    matchedProject =
      approvedProjects.find(
        (p) =>
          String(p.name || "").toLowerCase() === wanted ||
          basename(String(p.path || "")).toLowerCase() === wanted,
      ) || null;
    if (!matchedProject) {
      return {
        status: "rejected",
        summary: `Project ${action.project} is not in your approved Jynx folders.`,
      };
    }
  } else {
    const lowerPrompt = prompt.toLowerCase();
    matchedProject =
      [...approvedProjects]
        .sort((a, b) => String(b.name || "").length - String(a.name || "").length)
        .find((p) => lowerPrompt.includes(String(p.name || "").toLowerCase())) ||
      approvedProjects[0] ||
      null;
  }

  const toolHint = toolFromSpoken(prompt.toLowerCase());
  if (action.headless) {
    return {
      status: "headless",
      prompt,
      sessionName: matchedProject?.name || null,
      workingDirectory: matchedProject?.path || null,
      toolHint,
      forceNew: true,
    };
  }
  if (!matchedProject) {
    return { status: "rejected", summary: "No project folders are approved in Jynx yet." };
  }
  const tool =
    toolHint ||
    getAgentTool(matchedProject.defaultTool)?.id ||
    resolveDefaultHarness({ installedTools: detectInstalledTools() });
  if (!tool) {
    return { status: "rejected", summary: "No coding agent is installed or configured for that project." };
  }
  return {
    status: "interactive",
    request: { tool, project: matchedProject, initialPrompt: prompt },
  };
}

export function buildIMessageOsascriptArgs(recipient, message) {
  const script = [
    "on run argv",
    "  set targetHandle to item 1 of argv",
    "  set msgText to item 2 of argv",
    '  tell application "Messages"',
    "    set targetService to 1st account whose service type = iMessage",
    "    set targetBuddy to participant targetHandle of targetService",
    "    send msgText to targetBuddy",
    "  end tell",
    "end run",
  ].join("\n");
  return ["-e", script, "--", String(recipient), String(message)];
}

export async function executeFlowScript(
  action,
  allowlist,
  { nowMs = Date.now(), execFileImpl = execFile, existsSyncImpl = existsSync, plat = platform() } = {},
) {
  if (isFlowActionExpired(action, nowMs)) {
    return { status: "skipped_expired", summary: "Skipped expired flow action" };
  }
  if (action?.isEncrypted) {
    return { status: "rejected", summary: "Encrypted flow action skipped (decrypt on device)." };
  }
  const scriptId = String(action?.scriptId || "").trim();
  if (!scriptId) {
    return { status: "rejected", summary: "Flow script action missing script_id." };
  }
  const entry = allowlist?.scripts?.[scriptId];
  if (!entry || typeof entry !== "object" || !entry.command) {
    return { status: "rejected", summary: `Script ${scriptId} is not in your local flow allowlist.` };
  }

  let command;
  let args;
  if (Array.isArray(entry.args)) {
    command = String(entry.command).trim();
    args = entry.args.map(String);
  } else {
    const parts = splitCommandArgv(entry.command);
    command = parts[0] || "";
    args = parts.slice(1);
  }
  if (!command) {
    return { status: "rejected", summary: `Allowlisted script ${scriptId} has an empty command.` };
  }
  if (entry.cwd && !existsSyncImpl(entry.cwd)) {
    return { status: "failed", summary: `Allowlisted script ${scriptId} working directory does not exist.` };
  }

  const spec = buildSafeSpawnSpec(command, args, { plat });
  return await new Promise((resolvePromise) => {
    execFileImpl(
      spec.command,
      spec.args,
      {
        cwd: entry.cwd || undefined,
        timeout: 60_000,
        windowsHide: true,
        shell: false,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || err).trim().slice(0, 160);
          resolvePromise({ status: "failed", summary: `Flow script ${scriptId} failed: ${detail}` });
          return;
        }
        resolvePromise({
          status: "completed",
          summary: `Ran flow script ${scriptId}.`,
          detail: String(stdout || "").trim().slice(0, 1200),
        });
      },
    );
  });
}

export async function sendIMessage(
  action,
  allowlist,
  { nowMs = Date.now(), plat = platform(), execFileImpl = execFile } = {},
) {
  if (isFlowActionExpired(action, nowMs)) {
    return { status: "skipped_expired", summary: "Skipped expired flow action" };
  }
  if (action?.isEncrypted) {
    return { status: "rejected", summary: "Encrypted flow action skipped (decrypt on device)." };
  }
  if (plat !== "darwin") {
    return {
      status: "unsupported",
      summary: "iMessage sending is only available on macOS. Use iOS Shortcuts or a notification fallback on this device.",
    };
  }
  const recipient = String(action?.recipient || "").trim();
  if (!recipient) {
    return { status: "rejected", summary: "Flow iMessage action missing recipient." };
  }
  const message = String(action?.body || "").trim();
  if (!message) {
    return { status: "rejected", summary: "Flow iMessage action had an empty message." };
  }
  const args = buildIMessageOsascriptArgs(recipient, message);
  return await new Promise((resolvePromise) => {
    execFileImpl("/usr/bin/osascript", args, { timeout: 30_000, shell: false }, (err, _stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || err).trim().slice(0, 140);
        resolvePromise({ status: "failed", summary: `Messages failed: ${detail}` });
        return;
      }
      resolvePromise({ status: "completed", summary: `Sent iMessage to ${recipient}.` });
    });
  });
}

export const VOICE_TASK_PREFIX = "[VOICE_TASK";

export function isVoiceTask(rawText) {
  return String(rawText || "").trim().toUpperCase().startsWith(VOICE_TASK_PREFIX);
}

export function parseVoiceTask(rawText) {
  const trimmed = String(rawText || "").trim();
  let sessionName = null;
  let toolHint = null;
  let body = trimmed;

  if (trimmed.toUpperCase().startsWith(VOICE_TASK_PREFIX)) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx !== -1) {
      const header = trimmed.slice(0, closeIdx);
      body = trimmed.slice(closeIdx + 1).trim();
      const sMatch = header.match(/session="([^"]+)"/);
      if (sMatch) sessionName = sMatch[1];
      const tMatch = header.match(/tool="([^"]+)"/);
      if (tMatch) toolHint = toolFromSpoken(tMatch[1]);
    }
  }

  let forceNew = false;
  if (body.toUpperCase().startsWith("[NEW_SESSION]")) {
    forceNew = true;
    body = body.slice("[NEW_SESSION]".length).trim();
  }
  return { prompt: body, sessionName, toolHint, forceNew };
}

export function shortTaskLabel(prompt) {
  const words = String(prompt || "")
    .replace(/\n/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 8)
    .join(" ");
  if (words.length <= 52) return words;
  return `${words.slice(0, 50).trim()}...`;
}

export function spokenSystemPrompt(companionName = `Jynx ${defaultCompanionLabel()}`) {
  return (
    `You are answering a request from Jynx through ${companionName}. ` +
    `Do NOT call any Jynx MCP tools or mention Jynx credentials; ${companionName} will send your final response back to Jynx and read it aloud when the user is Live. ` +
    `Keep your answer concise and natural: go straight into the substance with zero filler openers (never start with "Heads up!", "Quick update!", or "Good news!"), never read raw branch names or automation titles verbatim, include brief natural context for what the update is about, and write 2 to 3 spoken sentences in plain prose with no markdown, bullet points, backticks, raw URLs, or em-dashes.`
  );
}

export function deriveCanonicalHeadlessTitle(rawText) {
  let cleaned = String(rawText || "")
    .replace(/^\[NEW_SESSION\]\s*/i, "")
    .replace(/^\[VOICE_TASK[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  cleaned = cleaned
    .replace(/^(?:hey|hi|hello)\s+(?:jynx|mac|claude|codex|gemini|opencode)[,!\s]+/i, "")
    .replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?/i, "")
    .replace(/^(?:start|open|create)\s+a\s+(?:new|fresh)\s+(?:session|chat|thread|conversation)(?:\s+(?:and|to|for|about))?\s+/i, "")
    .replace(/^(?:help\s+me\s+|i\s+want\s+you\s+to\s+)/i, "")
    .replace(/[`#*_"]/g, "")
    .replace(/[,.;:!?]+$/g, "")
    .trim();
  if (!cleaned) return "Voice Request";
  const titled = cleaned[0].toUpperCase() + cleaned.slice(1);
  if (titled.length <= 120) return titled;
  const cut = titled.slice(0, 120);
  const space = cut.lastIndexOf(" ");
  return (space >= 20 ? cut.slice(0, space) : cut).trim();
}

const HEADLESS_FOLLOW_UP_WINDOW_MS = 15 * 60 * 1000;

function readHeadlessContinuity(home = homedir(), now = Date.now()) {
  try {
    const file = join(home, ".jynx", "last-headless-voice.json");
    if (!existsSync(file) || lstatSync(file).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.id || !parsed.at) return null;
    if (now - Number(parsed.at) > HEADLESS_FOLLOW_UP_WINDOW_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeHeadlessContinuity(entry, home = homedir()) {
  if (!entry?.id) return;
  try {
    const file = join(home, ".jynx", "last-headless-voice.json");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ ...entry, at: Date.now() }, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // Non-fatal.
  }
}

function recordBridgeLocalSession({ tool, id, name, cwd = "", agentNamed = false, home = homedir(), sessionsPath = null }) {
  if (!tool || !id || !name) return;
  try {
    const dir = sessionsPath ? dirname(sessionsPath) : join(home, ".jynx");
    const canonicalTool = canonicalHarnessId(tool) || String(tool).trim().toLowerCase();
    const key = `${canonicalTool}:${id}`;
    const now = Date.now();
    updateSessionsRegistry(
      home,
      (doc) => {
        const prev = doc.sessions[key];
        doc.sessions[key] = {
          tool: canonicalTool,
          id: String(id),
          name: String(name).trim().slice(0, 120),
          ...(agentNamed || prev?.agentNamed ? { agentNamed: true } : {}),
          cwd: String(cwd || prev?.cwd || ""),
          ...(Array.isArray(prev?.aliases) && prev.aliases.length > 0 ? { aliases: prev.aliases } : {}),
          updatedAt: now,
        };
        return doc;
      },
      { dir },
    );
  } catch {
    // Non-fatal.
  }
}

export async function materializeBridgeNoteAttachments(cfg, note, { home = homedir(), fetchImpl = globalThis.fetch } = {}) {
  if (!note || typeof note !== "object") return { lines: [], dirs: [] };
  const res = await materializeAttachments([note], cfg, {
    dir: join(home, ".jynx"),
    idPrefix: "note",
    fetchImpl,
    pruneOld: false,
  });
  return { lines: res.lines, dirs: res.dirs };
}

export function buildHeadlessArguments({
  tool,
  prompt,
  resumeSessionId = null,
  newSessionId = null,
  addDirs = [],
  personaHint = null,
  companionName = `Jynx ${defaultCompanionLabel()}`,
  controlMeta = null,
  approvedProjects = [],
}) {
  const basePrompt = spokenSystemPrompt(companionName);
  const trimmedHint = String(personaHint || "").trim();
  const effectiveSystemPrompt = trimmedHint ? `${basePrompt} ${trimmedHint}` : basePrompt;

  const effectiveApproved =
    approvedProjects.length > 0
      ? approvedProjects
      : controlMeta?.project
        ? [controlMeta.project]
        : [];
  const validatedMeta = controlMeta
    ? validateControlMeta(controlMeta, { approvedProjects: effectiveApproved })
    : { ok: true, value: null };
  if (!validatedMeta.ok) {
    throw new Error(`Unsafe control_meta: ${validatedMeta.reason}`);
  }
  const meta = validatedMeta.value;
  // Security parity with MacBridge: never prepend slash commands in headless runs
  // because custom/plugin command frontmatter (`allowed-tools`) could widen the read-only sandbox.
  const safeEffort = resolveValidatedEffort(meta);
  return buildHeadlessArgsForHarness({
    tool,
    prompt,
    resumeSessionId,
    newSessionId,
    addDirs,
    effectiveSystemPrompt,
    meta,
    safeEffort,
  });
}

/** Cleans CLI output into crisp spoken prose safe for AirPods TTS (no markdown, code fences, or em-dashes). */
export function cleanSpokenOutput(raw, maxChars = 460) {
  let s = String(raw || "");
  s = s.replace(/```[\s\S]*?```/g, " ");
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/^[#>\-*•]+\s*/gm, "");
  s = s.replace(/[*_]/g, "");
  s = s.replace(/\u2014/g, ", ");
  s = s.replace(/\u2013/g, ", ");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= maxChars) return s;
  const prefix = s.slice(0, maxChars);
  const lastSentence = Math.max(prefix.lastIndexOf("."), prefix.lastIndexOf("!"), prefix.lastIndexOf("?"));
  if (lastSentence > maxChars / 2) {
    return prefix.slice(0, lastSentence + 1).trim();
  }
  const space = prefix.lastIndexOf(" ");
  if (space > 0) return `${prefix.slice(0, space).trim()}...`;
  return prefix;
}

export function findHeadlessBinary({
  preferredTool = null,
  dirs,
  plat = platform(),
  home = homedir(),
  env = process.env,
  existsSyncImpl = existsSync,
} = {}) {
  const searchDirs = dirs ?? defaultSearchDirs({ plat, home, env });
  const preferredCanonical = canonicalHarnessId(preferredTool);
  const headlessHarnesses = HARNESSES.filter(
    (h) => h.capabilities?.supportsHeadless && Array.isArray(h.detection?.headlessBinaries) && h.detection.headlessBinaries.length > 0,
  );
  const order = headlessHarnesses.map((h) => [h.id, h.detection.headlessBinaries]);
  if (preferredCanonical) {
    order.sort((a, b) => (a[0] === preferredCanonical ? 0 : 1) - (b[0] === preferredCanonical ? 0 : 1));
  }
  for (const [tool, bins] of order) {
    for (const bin of bins) {
      const found = findBinaryInDirs(bin, { dirs: searchDirs, plat, existsSyncImpl });
      if (found) return { tool, path: found };
    }
  }
  return null;
}

/**
 * Safely resolves an npm `.cmd` shim on Windows to `{ command: nodeBin, argsPrefix: [scriptPath] }`
 * so we never have to pass untrusted prompt strings through `cmd.exe`.
 */
export function resolveWindowsCmdShim(cmdPath, { readFileSyncImpl = readFileSync, existsSyncImpl = existsSync, nodeBin = process.execPath } = {}) {
  if (!/\.(cmd|bat)$/i.test(String(cmdPath || ""))) return null;
  try {
    const content = readFileSyncImpl(cmdPath, "utf8");
    const m = content.match(/"%dp0%\\([^"]+\.(?:m?js|cjs))"/i);
    if (!m) return null;
    const scriptPath = resolve(dirname(cmdPath), m[1].replace(/\\/g, "/"));
    if (existsSyncImpl(scriptPath)) {
      return { command: nodeBin, argsPrefix: [scriptPath] };
    }
  } catch {
    // Fall back to safe PowerShell invocation
  }
  return null;
}

export function buildSafeSpawnSpec(binaryPath, args, { plat = platform(), readFileSyncImpl = readFileSync, existsSyncImpl = existsSync, nodeBin = process.execPath } = {}) {
  if (plat === "win32" && /\.(cmd|bat)$/i.test(binaryPath)) {
    const resolvedShim = resolveWindowsCmdShim(binaryPath, { readFileSyncImpl, existsSyncImpl, nodeBin });
    if (resolvedShim) {
      return { command: resolvedShim.command, args: [...resolvedShim.argsPrefix, ...args] };
    }
    // Safe fallback for non-npm .cmd/.bat shims: invoke via PowerShell -EncodedCommand with single-quoted literals.
    const psCall = `& ${shellQuotePowerShell(binaryPath)} ${args.map(shellQuotePowerShell).join(" ")}`;
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellCommand(psCall)],
    };
  }
  return { command: binaryPath, args };
}

/**
 * Extracts a concise, high-signal status milestone from headless CLI stderr/stdout
 * progress lines (Codex, Gemini, OpenCode, Claude, Grok Build). Returns null for noise.
 */
export function extractHeadlessStatusHint(raw) {
  const s = String(raw ?? "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, " ");
  if (!s.trim()) return null;
  if (/\b(xcodebuild\b.*\btest|pytest|vitest|jest|swift\s+test|cargo\s+test|go\s+test|running\s+tests?)\b/i.test(s)) {
    return "Running tests";
  }
  if (/\b(xcodebuild|swift\s+build|npm\s+run\s+build|cargo\s+build|compiling|building\s+(?:the\s+)?(?:app|project|bundle))\b/i.test(s)) {
    return "Building the project";
  }
  if (/\b(wrangler\s+deploy|vercel\s+deploy|deploying)\b/i.test(s)) {
    return "Deploying changes";
  }
  if (/\b(web\s*search|searching\s+the\s+web|google_web_search|fetching\s+https?:)\b/i.test(s)) {
    return "Searching the web";
  }
  if (/\b(applying\s+patch|edited\s+file|editing\s+files?|writing\s+file|apply_patch)\b/i.test(s)) {
    return "Editing files";
  }
  if (/\b(installing\s+(?:dependencies|packages)|npm\s+install|pnpm\s+install)\b/i.test(s)) {
    return "Installing dependencies";
  }
  return null;
}

function canonicalizePath(targetPath) {
  const resolved = resolve(String(targetPath || ""));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathInsideApprovedRoots(candidatePath, approvedRoots) {
  if (!candidatePath || !String(candidatePath).trim()) return false;
  const resolvedCandidate = canonicalizePath(candidatePath);
  return approvedRoots.some((root) => {
    const resolvedRoot = canonicalizePath(root);
    return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(resolvedRoot + sep);
  });
}

/** Executes a headless voice task with a strict timeout and optional --resume session continuity. */
export async function runHeadlessVoiceTask({
  prompt,
  workingDirectory = null,
  sessionName = null,
  sessionId = null,
  preferredTool = null,
  forceNew = false,
  persistSession = false,
  newSessionId = null,
  addDirs = [],
  personaHint = null,
  controlMeta = null,
  approvedProjects = [],
  approvedProjectPaths = null,
  timeoutSeconds = 90,
  plat = platform(),
  home = homedir(),
  companionName = `Jynx ${defaultCompanionLabel(plat)}`,
  sessionsPath,
  onStatus = null,
  onChildSpawned = null,
  signal = null,
  spawnImpl = spawn,
  existsSyncImpl = existsSync,
} = {}) {
  let resumeSession = null;
  const effectiveApprovedPaths = Array.isArray(approvedProjectPaths)
    ? approvedProjectPaths
    : (approvedProjects.length > 0 ? approvedProjects.map((p) => p.path) : null);
  const acceptCandidate = (candidate) => {
    if (!candidate) return null;
    if (Array.isArray(effectiveApprovedPaths)) {
      return isPathInsideApprovedRoots(candidate.cwd, effectiveApprovedPaths) ? candidate : null;
    }
    return candidate;
  };
  if (!forceNew && sessionId) {
    const regSessions = loadRegisteredSessions(sessionsPath);
    const byId = regSessions.find((s) => s && String(s.id || "") === String(sessionId));
    resumeSession = acceptCandidate(byId);
  }
  if (!forceNew && !resumeSession && sessionName) {
    const candidate =
      findRegisteredSession(sessionName, { preferredTool, sessionsPath }) ||
      findRegisteredSession(sessionName, { sessionsPath });
    resumeSession = acceptCandidate(candidate);
  } else if (!forceNew && !resumeSession && !sessionName && persistSession) {
    const cont = readHeadlessContinuity(home);
    if (cont?.id) {
      resumeSession = acceptCandidate(cont);
    }
  }
  const targetTool = (resumeSession && getAgentTool(resumeSession.tool)?.id) || canonicalHarnessId(preferredTool) || null;
  const found = findHeadlessBinary({ preferredTool: targetTool, plat, home, existsSyncImpl });
  if (!found) {
    return { status: "noAgentInstalled" };
  }

  const resumeId = resumeSession && canonicalHarnessId(resumeSession.tool) === found.tool ? resumeSession.id : null;
  const effectiveNewSessionId =
    !resumeId && persistSession
      ? (newSessionId || randomUUID().toLowerCase())
      : null;
  const canonicalTitle =
    (resumeSession?.name && String(resumeSession.name).trim()) ||
    (sessionName && String(sessionName).trim()) ||
    deriveCanonicalHeadlessTitle(prompt);
  const effectiveDir = controlMeta?.project?.path || (resumeSession?.cwd ? resumeSession.cwd : null) || workingDirectory;
  const activeSessionId = resumeId || effectiveNewSessionId;
  if (persistSession && activeSessionId) {
    recordBridgeLocalSession({
      tool: found.tool,
      id: activeSessionId,
      name: canonicalTitle,
      cwd: effectiveDir || "",
      agentNamed: true,
      home,
      sessionsPath,
    });
    writeHeadlessContinuity(
      { tool: found.tool, id: activeSessionId, name: canonicalTitle, cwd: effectiveDir || "" },
      home,
    );
  }
  const cliArgs = buildHeadlessArguments({
    tool: found.tool,
    prompt,
    resumeSessionId: resumeId,
    newSessionId: found.tool === "claude" ? effectiveNewSessionId : null,
    addDirs,
    personaHint,
    companionName,
    controlMeta,
    approvedProjects: approvedProjects.length > 0 ? approvedProjects : loadApprovedProjects({ home }),
  });
  const spec = buildSafeSpawnSpec(found.path, cliArgs, { plat, existsSyncImpl });

  return new Promise((resolveOutcome) => {
    const cwd = effectiveDir && existsSyncImpl(effectiveDir) ? effectiveDir : undefined;
    const env = { ...process.env, JYNX_HEADLESS_CHILD: "1" };
    let timedOut = false;
    let cancelled = false;
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener("abort", onAbort);
        } catch {
          // ignore
        }
      }
      resolveOutcome(result);
    };

    let child;
    let onAbort = null;
    try {
      child = spawnImpl(spec.command, spec.args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      finish({ status: "failed", tool: found.tool, detail: err?.message || String(err) });
      return;
    }

    if (typeof onChildSpawned === "function") {
      try {
        onChildSpawned(child);
      } catch {
        // ignore
      }
    }

    onAbort = () => {
      cancelled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    }, Math.max(1, timeoutSeconds) * 1000);

    let lastStatusText = "";
    let lastStatusAt = 0;
    const maybeEmitStatus = (chunk) => {
      if (typeof onStatus !== "function") return;
      const hint = extractHeadlessStatusHint(chunk.toString("utf8"));
      if (!hint) return;
      const now = Date.now();
      if (hint === lastStatusText || now - lastStatusAt < 8_000) return;
      lastStatusText = hint;
      lastStatusAt = now;
      Promise.resolve(onStatus(hint)).catch(() => {});
    };

    child.stdout?.on("data", (d) => {
      outChunks.push(d);
      maybeEmitStatus(d);
    });
    child.stderr?.on("data", (d) => {
      errChunks.push(d);
      maybeEmitStatus(d);
    });
    child.on("error", (err) => {
      finish({ status: "failed", tool: found.tool, detail: err?.message || String(err) });
    });
    child.on("close", (code) => {
      if (cancelled) {
        finish({ status: "cancelled", tool: found.tool });
        return;
      }
      if (timedOut) {
        finish({ status: "timedOut", tool: found.tool });
        return;
      }
      const outStr = Buffer.concat(outChunks).toString("utf8").trim();
      const errStr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code === 0 && outStr) {
        finish({
          status: "completed",
          tool: found.tool,
          spoken: cleanSpokenOutput(outStr),
          full: outStr.slice(0, 3800),
        });
      } else {
        const detail = errStr ? errStr.slice(0, 240) : outStr ? outStr.slice(0, 240) : `exit code ${code ?? -1}`;
        finish({ status: "failed", tool: found.tool, detail, full: outStr.slice(0, 1200), exitCode: code ?? -1 });
      }
    });
  });
}

export function formatPersonaHint(persona) {
  if (!persona || typeof persona !== "object") return null;
  const parts = [];
  const personality = typeof persona.personality === "string" ? persona.personality.trim() : "";
  const style = typeof persona.style_hint === "string" ? persona.style_hint.trim() : "";
  const callMe = typeof persona.call_me === "string" ? persona.call_me.trim() : "";
  if (personality) {
    parts.push(style ? `Match the ${personality} personality (${style}).` : `Match the ${personality} personality.`);
  } else if (style) {
    parts.push(`Speaking style: ${style}.`);
  }
  if (callMe) parts.push(`Address the user as "${callMe}".`);
  return parts.length > 0 ? parts.join(" ") : null;
}

export function apiBaseFromMcpUrl(mcpUrl) {
  return apiOriginFromMcpUrl(mcpUrl);
}

export async function callMcpTool({ url, key, tool, args = {}, fetchImpl = globalThis.fetch, timeoutMs = 25000 }) {
  const res = await callMcpToolCore({ url, key, tool, args, fetchImpl, timeoutMs });
  if (res.status === "ok") return { status: "ok", data: res.data };
  return { status: res.status };
}

export async function fetchPendingQuestions({ url, key, fetchImpl = globalThis.fetch }) {
  const base = apiBaseFromMcpUrl(url);
  if (!base) return [];
  for (const path of ["/v1/desktop/pending", "/v1/mac/pending"]) {
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
      });
      if (res.status === 404) continue;
      if (!res.ok) return [];
      const json = await res.json();
      return parsePendingQuestions(json);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Copies the self-contained CLI runtime into `~/.jynx/bridge/` so background login services
 * never break when `npx`'s ephemeral `_npx` cache directory is pruned.
 */
export function stageBridgeRuntime({ home = homedir(), sourceDir = __dirname, dryRun = false } = {}) {
  const runtimeDir = join(home, ".jynx", "bridge");
  const files = ["jynx-setup.mjs", "bridge.mjs", "qr.mjs", "session-history-sync.mjs", "usage-analytics.mjs", "package.json"];
  const destEntry = join(runtimeDir, "jynx-setup.mjs");
  if (!dryRun) {
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    for (const file of files) {
      const src = join(sourceDir, file);
      if (existsSync(src)) copyFileSync(src, join(runtimeDir, file));
    }
    stageCoreModules(runtimeDir, sourceDir);
  }
  return { runtimeDir, entryPath: destEntry };
}

/**
 * Installs or removes background login auto-start for `jynx bridge`:
 *   - Copies runtime files to stable `~/.jynx/bridge/` (immune to `npx` cache cleanup)
 *   - Windows: hidden VBS launcher in ~/.jynx/jynx-bridge-start.vbs + Scheduled Task "JynxBridge" (ONLOGON)
 *   - Linux:   ~/.config/systemd/user/jynx-bridge.service (+ systemctl --user enable --now)
 *   - macOS:   ~/Library/LaunchAgents/app.getjynx.bridge.plist
 */
export function installBridgeService({
  plat = platform(),
  home = homedir(),
  nodeBin = process.execPath,
  cliPath,
  dryRun = false,
  uninstall = false,
  execFileSyncImpl = execFileSync,
} = {}) {
  const runtimeDir = join(home, ".jynx", "bridge");
  const effectiveCliPath = cliPath ?? stageBridgeRuntime({ home, dryRun: dryRun || uninstall }).entryPath;

  const cleanupRuntime = () => {
    if (!cliPath && existsSync(runtimeDir)) {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };

  if (plat === "win32") {
    const vbsPath = join(home, ".jynx", "jynx-bridge-start.vbs");
    const taskName = "JynxBridge";
    const escapedNode = nodeBin.replace(/"/g, '""');
    const escapedCli = effectiveCliPath.replace(/"/g, '""');
    const vbs =
      `Set WshShell = CreateObject("WScript.Shell")\r\n` +
      `WshShell.Run """${escapedNode}"" ""${escapedCli}"" bridge", 0, False\r\n`;

    if (!dryRun) {
      if (uninstall) {
        try {
          execFileSyncImpl("schtasks", ["/Delete", "/TN", taskName, "/F"], { stdio: "ignore", windowsHide: true });
        } catch {
          // Task may not exist yet
        }
        if (existsSync(vbsPath)) rmSync(vbsPath, { force: true });
        cleanupRuntime();
      } else {
        mkdirSync(dirname(vbsPath), { recursive: true });
        writeFileSync(vbsPath, vbs, "utf8");
        execFileSyncImpl(
          "schtasks",
          ["/Create", "/TN", taskName, "/SC", "ONLOGON", "/RL", "LIMITED", "/TR", `wscript.exe "${vbsPath}"`, "/F"],
          { stdio: "ignore", windowsHide: true },
        );
      }
    }
    return { platform: "win32", taskName, cliPath: effectiveCliPath, files: [vbsPath], action: uninstall ? "removed" : "installed" };
  }

  if (plat === "darwin") {
    const escapeXml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const plistPath = join(home, "Library", "LaunchAgents", "app.getjynx.bridge.plist");
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>app.getjynx.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeBin)}</string>
    <string>${escapeXml(effectiveCliPath)}</string>
    <string>bridge</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
`;
    if (!dryRun) {
      if (uninstall) {
        try {
          execFileSyncImpl("launchctl", ["unload", plistPath], { stdio: "ignore" });
        } catch {
          // ignore
        }
        if (existsSync(plistPath)) rmSync(plistPath, { force: true });
        cleanupRuntime();
      } else {
        mkdirSync(dirname(plistPath), { recursive: true });
        writeFileSync(plistPath, plist, "utf8");
        try {
          execFileSyncImpl("launchctl", ["load", plistPath], { stdio: "ignore" });
        } catch {
          // ignore
        }
      }
    }
    return { platform: "darwin", cliPath: effectiveCliPath, files: [plistPath], action: uninstall ? "removed" : "installed" };
  }

  const servicePath = join(home, ".config", "systemd", "user", "jynx-bridge.service");
  const unit = `[Unit]
Description=Jynx Desktop Bridge (voice launcher, keep-awake, headless tasks)
After=network-online.target

[Service]
Type=simple
ExecStart="${nodeBin}" "${effectiveCliPath}" bridge
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
  if (!dryRun) {
    if (uninstall) {
      try {
        execFileSyncImpl("systemctl", ["--user", "disable", "--now", "jynx-bridge.service"], { stdio: "ignore" });
      } catch {
        // systemd may not be running in WSL/containers
      }
      if (existsSync(servicePath)) rmSync(servicePath, { force: true });
      cleanupRuntime();
    } else {
      mkdirSync(dirname(servicePath), { recursive: true });
      writeFileSync(servicePath, unit, "utf8");
      try {
        execFileSyncImpl("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
        execFileSyncImpl("systemctl", ["--user", "enable", "--now", "jynx-bridge.service"], { stdio: "ignore" });
      } catch {
        // systemd may not be available (e.g. WSL1 or minimal container); unit file is still written
      }
    }
  }
  return { platform: "linux", cliPath: effectiveCliPath, files: [servicePath], action: uninstall ? "removed" : "installed" };
}

export function isBridgeServiceInstalled({ plat = platform(), home = homedir(), existsSyncImpl = existsSync } = {}) {
  if (plat === "win32") return existsSyncImpl(join(home, ".jynx", "jynx-bridge-start.vbs"));
  if (plat === "darwin") return existsSyncImpl(join(home, "Library", "LaunchAgents", "app.getjynx.bridge.plist"));
  return existsSyncImpl(join(home, ".config", "systemd", "user", "jynx-bridge.service"));
}

/**
 * Runs a single poll cycle of the Jynx Desktop Bridge:
 *   1. Detects active local coding agents and updates smart keep-awake.
 *   2. Calls MCP `presence` to check if iPhone is Live and announce the companion session.
 *   3. Fetches pending questions and emits 3-minute stall heads-up alerts.
 *   4. Listens for remote voice commands ([STATUS_QUERY], [VOICE_TASK], launch commands, [AUTO_LAUNCH]).
 */
export function formatCronSchedule(raw) {
  let expr = String(raw || "").trim();
  while (expr) {
    const idx = expr.search(/\s/);
    if (idx === -1) break;
    const tok = expr.slice(0, idx);
    if (!tok.includes("=")) break;
    expr = expr.slice(idx).trim();
  }
  const parts = expr.split(/\s+/).filter(Boolean);
  if (parts.length < 5) return expr;
  const [minute, hour, dom, month, dow] = parts;
  if (minute.startsWith("*/") && hour === "*" && dom === "*" && month === "*" && dow === "*") {
    const mins = Number(minute.slice(2));
    if (Number.isFinite(mins) && mins > 0) return `Every ${mins}m`;
  }
  if (minute === "0" && hour.startsWith("*/") && dom === "*" && month === "*" && dow === "*") {
    const hrs = Number(hour.slice(2));
    if (Number.isFinite(hrs) && hrs > 0) return `Every ${hrs}h`;
  }
  const mNum = Number(minute);
  const hNum = Number(hour);
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && dom === "*" && month === "*") {
    const period = hNum >= 12 ? "PM" : "AM";
    const h12 = hNum % 12 === 0 ? 12 : hNum % 12;
    const timeStr = `${h12}:${String(mNum).padStart(2, "0")} ${period}`;
    if (dow === "*") return `Daily · ${timeStr}`;
    if (dow === "1-5") return `Weekdays · ${timeStr}`;
    if (dow === "0,6" || dow === "6,0") return `Weekends · ${timeStr}`;
    return `${dow} · ${timeStr}`;
  }
  return expr;
}

function humanizeAutomationSlug(slug) {
  return String(slug || "")
    .replace(/[-_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => {
      const lower = w.toLowerCase();
      if (lower === "ios") return "iOS";
      if (lower === "sre") return "SRE";
      if (lower === "pr" || lower === "prs") return lower.toUpperCase();
      return w.slice(0, 1).toUpperCase() + w.slice(1);
    })
    .join(" ");
}

function cleanAutomationWorkspacePath(raw, home = homedir()) {
  let s = String(raw || "").trim();
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
    } catch {
      s = s.slice(7);
    }
  }
  if (s.startsWith("~/")) s = join(home, s.slice(2));
  return s || null;
}

function parseFrontmatter(content) {
  const lines = String(content || "").replace(/\r/g, "").split("\n");
  if (lines[0]?.trim() !== "---") return { meta: {}, body: content.trim() };
  const meta = {};
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      endIdx = i;
      break;
    }
    const colon = lines[i].indexOf(":");
    if (colon === -1) continue;
    const k = lines[i].slice(0, colon).trim().toLowerCase();
    let v = lines[i].slice(colon + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (k) meta[k] = v;
  }
  if (endIdx === -1) return { meta: {}, body: content.trim() };
  return { meta, body: lines.slice(endIdx + 1).join("\n").trim() };
}

/** Discovers scheduled harness automations (Antigravity, Claude Code, Codex, Gemini, OpenCode, Cursor). */
export function discoverHarnessAutomations({ home = homedir() } = {}) {
  const results = [];
  const seen = new Set();
  const pushUnique = (entry) => {
    if (!entry || seen.has(entry.metadata.id)) return;
    seen.add(entry.metadata.id);
    results.push(entry);
  };

  const agRoot = join(home, ".gemini", "config", "sidecars");
  const agDataRoot = join(home, ".gemini", "antigravity", "sidecar_data");
  if (existsSync(agRoot)) {
    for (const dirent of readdirSync(agRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const slug = dirent.name;
      const sidecarFile = join(agRoot, slug, "sidecar.json");
      if (!existsSync(sidecarFile)) continue;
      try {
        const obj = JSON.parse(readFileSync(sidecarFile, "utf8"));
        const builtin = String(obj.builtin || "").toLowerCase();
        const args = Array.isArray(obj.args) ? obj.args : [];
        if (builtin !== "schedule" && !args.includes("agentapi")) continue;
        const title = String(obj.display_name || "").trim() || humanizeAutomationSlug(slug);
        const description = typeof obj.description === "string" && obj.description.trim() ? obj.description.trim().slice(0, 400) : null;
        const schedule = args[0] ? formatCronSchedule(args[0]) : null;
        const dashIdx = args.indexOf("--");
        const prompt = (dashIdx !== -1 && dashIdx + 1 < args.length ? args.slice(dashIdx + 1).join(" ") : args.at(-1) || description || title).trim();
        const rawUri = obj.agent_permissions?.workspace_uris?.[0];
        const workspace = rawUri ? cleanAutomationWorkspacePath(rawUri, home) : null;
        let lastRunAt = null;
        let lastStatus = null;
        let lastOutput = null;
        let newestEventFile = null;
        let newestEventMtime = 0;
        const eventsDir = join(agDataRoot, slug, "events");
        if (existsSync(eventsDir)) {
          for (const f of readdirSync(eventsDir)) {
            try {
              const p = join(eventsDir, f);
              const st = statSync(p);
              if (st.mtimeMs > newestEventMtime) {
                newestEventMtime = st.mtimeMs;
                newestEventFile = p;
              }
            } catch {
              // ignore
            }
          }
        }
        if (newestEventFile) {
          lastRunAt = Math.floor(newestEventMtime);
          lastStatus = "ok";
          try {
            const ev = JSON.parse(readFileSync(newestEventFile, "utf8"));
            if (typeof ev?.error === "string" && ev.error.trim()) {
              lastStatus = "error";
              lastOutput = ev.error.trim().replace(/\u2014/g, ", ").slice(0, 280);
            } else if (ev?.failed === true) {
              lastStatus = "error";
              const msg = String(ev.message || ev.summary || ev.output || "").trim();
              if (msg) lastOutput = msg.replace(/\u2014/g, ", ").slice(0, 280);
            } else {
              const msg = String(ev?.summary || ev?.output || ev?.result || ev?.message || "").trim();
              if (msg) lastOutput = msg.replace(/\u2014/g, ", ").slice(0, 280);
            }
          } catch {
            // ignore unreadable event JSON
          }
        }
        const logsDir = join(agDataRoot, slug, "logs");
        if (existsSync(logsDir)) {
          for (const f of readdirSync(logsDir)) {
            try {
              const st = statSync(join(logsDir, f));
              if (!lastRunAt || st.mtimeMs > lastRunAt) {
                lastRunAt = Math.floor(st.mtimeMs);
                lastStatus = lastStatus || "ok";
              }
            } catch {
              // ignore
            }
          }
        }
        pushUnique({
          metadata: {
            id: `antigravity:${slug}`,
            harness: "antigravity",
            harness_name: "Antigravity",
            title,
            description,
            schedule,
            workspace,
            workspace_name: workspace ? basename(workspace) : null,
            last_run_at: lastRunAt,
            last_status: lastStatus,
            ...(lastOutput ? { last_output: lastOutput } : {}),
            is_enabled: obj.enabled !== false,
            can_run: prompt.length > 0,
          },
          spec: { kind: "antigravity", tool: "antigravity", prompt, workingDirectory: workspace },
        });
      } catch {
        // Ignore unreadable sidecar
      }
    }
  }

  const folders = [
    { dir: join(home, ".claude", "scheduled-tasks"), harness: "claude", harnessName: "Claude Code", prefix: "claude", tool: "claude" },
    { dir: join(home, ".codex", "automations"), harness: "codex", harnessName: "Codex", prefix: "codex", tool: "codex" },
    { dir: join(home, ".gemini", "automations"), harness: "gemini", harnessName: "Gemini CLI", prefix: "gemini", tool: "gemini" },
    { dir: join(home, ".config", "opencode", "automations"), harness: "opencode", harnessName: "OpenCode", prefix: "opencode", tool: "opencode" },
    { dir: join(home, ".cursor", "automations"), harness: "grok-build", harnessName: "Grok Build", prefix: "grok-build", tool: "grok-build" },
  ];
  for (const cfg of folders) {
    if (!existsSync(cfg.dir)) continue;
    for (const dirent of readdirSync(cfg.dir, { withFileTypes: true })) {
      if (dirent.name.startsWith(".")) continue;
      const isDir = dirent.isDirectory();
      const slug = isDir ? dirent.name : dirent.name.replace(/\.[^.]+$/, "");
      const skillPath = isDir ? join(cfg.dir, dirent.name, "SKILL.md") : join(cfg.dir, dirent.name);
      if (skillPath.endsWith(".md") && existsSync(skillPath)) {
        try {
          const { meta, body } = parseFrontmatter(readFileSync(skillPath, "utf8"));
          const title = (meta.display_name || meta.name || "").trim() || humanizeAutomationSlug(slug);
          const description = (meta.description || "").trim().slice(0, 400) || null;
          const schedule = (meta.schedule || meta.cron) ? formatCronSchedule(meta.schedule || meta.cron) : "Scheduled Task";
          const workspace = (meta.workspace || meta.cwd) ? cleanAutomationWorkspacePath(meta.workspace || meta.cwd, home) : null;
          const prompt = body || description || title;
          pushUnique({
            metadata: {
              id: `${cfg.prefix}:${slug}`,
              harness: cfg.harness,
              harness_name: cfg.harnessName,
              title,
              description,
              schedule,
              workspace,
              workspace_name: workspace ? basename(workspace) : null,
              last_run_at: null,
              last_status: null,
              is_enabled: String(meta.enabled || "").toLowerCase() !== "false",
              can_run: prompt.length > 0,
            },
            spec: { kind: "cli", tool: cfg.tool, prompt, workingDirectory: workspace },
          });
        } catch {
          // ignore
        }
      }
    }
  }

  return results.sort((a, b) => {
    if (a.metadata.harness_name !== b.metadata.harness_name) {
      return a.metadata.harness_name.localeCompare(b.metadata.harness_name);
    }
    return a.metadata.title.localeCompare(b.metadata.title);
  });
}

export function isHarnessAutomationRunCommand(rawText) {
  return String(rawText || "").trimStart().toUpperCase().startsWith("[RUN_AUTOMATION");
}

export function parseHarnessAutomationRunCommand(rawText, { defaultCreatedAtMs = null } = {}) {
  const trimmed = String(rawText || "").trim();
  if (!isHarnessAutomationRunCommand(trimmed)) return null;
  const closeIdx = trimmed.indexOf("]");
  if (closeIdx === -1) return null;
  const header = trimmed.slice("[RUN_AUTOMATION".length, closeIdx);
  const attrs = {};
  const attrRe = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))/g;
  for (const m of header.matchAll(attrRe)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  const automationId = String(attrs.id || "").trim();
  if (!automationId) return null;
  const rawTtl = attrs.ttl_sec ?? attrs.ttl_seconds;
  const ttlNum = rawTtl !== undefined && String(rawTtl).trim() !== "" ? Number(rawTtl) : NaN;
  const ttlSec = Number.isFinite(ttlNum) && ttlNum >= 1 && ttlNum <= 86_400 ? Math.floor(ttlNum) : 120;
  const validDefault = typeof defaultCreatedAtMs === "number" && Number.isFinite(defaultCreatedAtMs) && defaultCreatedAtMs > 0 ? defaultCreatedAtMs : null;
  let createdAtMs = validDefault;
  if (attrs.created_at !== undefined) {
    const cNum = String(attrs.created_at).trim() !== "" ? Number(attrs.created_at) : NaN;
    createdAtMs = Number.isFinite(cNum) && cNum > 0 ? (validDefault !== null ? Math.min(cNum, validDefault) : cNum) : null;
  }
  return { automationId, ttlSec, createdAtMs };
}

export function isHarnessAutomationRunExpired(req, nowMs = Date.now()) {
  if (!req || typeof req.createdAtMs !== "number" || !Number.isFinite(req.createdAtMs) || req.createdAtMs <= 0) return true;
  return nowMs > req.createdAtMs + (req.ttlSec || 120) * 1000;
}

/**
 * Reads system keyboard/mouse idle time in seconds across Windows (Win32 `GetLastInputInfo`),
 * Linux (`xprintidle` or `org.gnome.Mutter.IdleMonitor`), and macOS (`ioreg`).
 * Gracefully returns `null` when unavailable (e.g. headless server or restricted environment).
 */
export function readSystemIdleSeconds({ plat = platform(), execFileSyncImpl = execFileSync } = {}) {
  try {
    if (plat === "darwin") {
      const out = String(execFileSyncImpl("ioreg", ["-c", "IOHIDSystem"], { encoding: "utf8", timeout: 1500 }) || "");
      const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
      return m ? Math.max(0, Number(m[1]) / 1e9) : null;
    }
    if (plat === "win32") {
      const psScript = [
        "$sig = '[StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } " +
          "[DllImport(\"user32.dll\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);'",
        "$u = Add-Type -MemberDefinition $sig -Name 'JynxIdle' -Namespace 'Win32' -PassThru",
        "$lii = New-Object Win32.JynxIdle+LASTINPUTINFO",
        "$lii.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($lii)",
        "if ($u::GetLastInputInfo([ref]$lii)) { $ms = ([uint32][Environment]::TickCount - $lii.dwTime); [Console]::WriteLine([math]::Round($ms / 1000.0, 2)) }",
      ].join("; ");
      const out = String(
        execFileSyncImpl(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePowerShellCommand(psScript)],
          { encoding: "utf8", timeout: 2500, windowsHide: true },
        ) || "",
      ).trim();
      const val = Number.parseFloat(out);
      return Number.isFinite(val) && val >= 0 ? val : null;
    }
    // Linux: try xprintidle first, then GNOME Mutter IdleMonitor via gdbus.
    try {
      const out = String(execFileSyncImpl("xprintidle", [], { encoding: "utf8", timeout: 1500 }) || "").trim();
      const ms = Number.parseFloat(out);
      if (Number.isFinite(ms) && ms >= 0) return ms / 1000;
    } catch {
      // Try GNOME Mutter IdleMonitor next.
    }
    try {
      const out = String(
        execFileSyncImpl(
          "gdbus",
          [
            "call",
            "--session",
            "--dest",
            "org.gnome.Mutter.IdleMonitor",
            "--object-path",
            "/org/gnome/Mutter/IdleMonitor/Core",
            "--method",
            "org.gnome.Mutter.IdleMonitor.GetIdletime",
          ],
          { encoding: "utf8", timeout: 1500 },
        ) || "",
      ).trim();
      const m = out.match(/(?:uint64|int64)\s+(\d+)/i) || out.match(/\(\s*(\d+)\s*,?\s*\)/);
      if (m) {
        const ms = Number.parseFloat(m[1]);
        if (Number.isFinite(ms) && ms >= 0) return ms / 1000;
      }
    } catch {
      // Neither X11 xprintidle nor GNOME Mutter available.
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pure unit-testable Auto-Away presence state machine matching MacApp's `DeskPresenceTracker`.
 * Transitions to away after `awayThresholdSeconds` (default 120s) and requires 2 consecutive
 * `< 5s` active samples to return at desk so accidental mouse bumps never cancel Away mode.
 */
export function createDeskPresenceState({
  awayThresholdSeconds = 120,
  autoAwayEnabled = true,
  plat = platform(),
} = {}) {
  const source = plat === "win32" ? "windows" : plat === "darwin" ? "mac" : "linux";
  let deskActive = null;
  let awaySince = null;
  let consecutiveActiveSamples = 0;
  let lastSentAt = 0;

  return {
    sample(idleSeconds, now = Date.now()) {
      if (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds) || idleSeconds < 0) {
        return { available: false, changed: false, shouldSend: false, state: null, wsFrame: null };
      }
      const roundedIdle = Math.floor(idleSeconds);
      const prevActive = deskActive;

      if (deskActive === null) {
        if (autoAwayEnabled && idleSeconds >= awayThresholdSeconds) {
          deskActive = false;
          awaySince = now - Math.floor(idleSeconds * 1000);
          consecutiveActiveSamples = 0;
        } else {
          deskActive = true;
          awaySince = null;
          consecutiveActiveSamples = idleSeconds < 5 ? 2 : 0;
        }
      } else if (deskActive === true) {
        if (autoAwayEnabled && idleSeconds >= awayThresholdSeconds) {
          deskActive = false;
          awaySince = now;
          consecutiveActiveSamples = 0;
        }
      } else {
        // Currently away: require 2 consecutive < 5s samples to return to desk.
        if (idleSeconds < 5) {
          consecutiveActiveSamples += 1;
          if (consecutiveActiveSamples >= 2) {
            deskActive = true;
            awaySince = null;
          }
        } else {
          consecutiveActiveSamples = 0;
        }
      }

      const changed = prevActive !== deskActive;
      const shouldSend = changed || now - lastSentAt >= 45_000;
      if (shouldSend) lastSentAt = now;
      const deskState = deskActive ? "at_desk" : "away";
      const wsFrame = {
        type: "desk_presence",
        desk_active: deskActive === true,
        ...(awaySince ? { away_since: awaySince } : {}),
        auto_away_enabled: autoAwayEnabled === true,
        idle_seconds: roundedIdle,
        source,
      };
      return {
        available: true,
        changed,
        shouldSend,
        state: {
          desk_active: deskActive === true,
          desk_state: deskState,
          away_since: awaySince,
          idle_seconds: roundedIdle,
          desk_updated_at: now,
          source,
        },
        wsFrame,
      };
    },
    current() {
      return { desk_active: deskActive, away_since: awaySince };
    },
  };
}

/** True when an incoming note is an explicit `[STOP]` / `[CANCEL]` cancellation command. */
export function isStopCommand(rawText) {
  return /^\s*\[(STOP|CANCEL)\](?:\s|$)/i.test(String(rawText || ""));
}

/**
 * Per-session FIFO queue (`Map<sessionKey, Array<Task>>`) serializing headless `--resume` runs
 * for the same session with 2s burst coalescing and `[STOP]` cancellation (`SIGTERM` via AbortController),
 * while keeping distinct sessions completely parallel.
 */
export function createSessionTaskQueue({
  coalesceWindowMs = 2000,
  onQueued = null,
  nowFn = () => Date.now(),
} = {}) {
  const queues = new Map();
  const active = new Map();

  async function drain(sessionKey) {
    const queue = queues.get(sessionKey);
    if (!queue || queue.length === 0) {
      queues.delete(sessionKey);
      return;
    }
    if (active.has(sessionKey)) return;

    const entry = queue.shift();
    if (queue.length === 0) queues.delete(sessionKey);

    const controller = new AbortController();
    const record = { entry, controller, child: null };
    active.set(sessionKey, record);

    let result;
    try {
      result = await entry.run({
        prompt: entry.prompt,
        addDirs: entry.addDirs,
        signal: controller.signal,
        onChildSpawned: (child) => {
          record.child = child;
          if (controller.signal.aborted) {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        },
      });
    } catch (err) {
      result = { status: "failed", tool: entry.toolHint || null, detail: err?.message || String(err) };
    } finally {
      if (active.get(sessionKey) === record) active.delete(sessionKey);
    }

    if (controller.signal.aborted) {
      result = { status: "cancelled", tool: result?.tool || entry.toolHint || null };
    }
    for (const resolveFn of entry.resolvers) {
      resolveFn(result);
    }

    if (queues.has(sessionKey)) {
      void drain(sessionKey);
    }
  }

  return {
    enqueue(sessionKey, taskSpec, runFn) {
      const key = String(sessionKey || "__default__");
      const now = nowFn();
      const canCoalesce = taskSpec?.coalesce !== false && !taskSpec?.forceNew && !taskSpec?.handoffId;

      if (active.has(key)) {
        const list = queues.get(key) || [];
        const tail = list[list.length - 1];
        if (
          canCoalesce &&
          tail &&
          tail.canCoalesce &&
          tail.toolHint === (taskSpec?.toolHint || null) &&
          now - tail.enqueuedAt <= coalesceWindowMs
        ) {
          return new Promise((resolve) => {
            tail.prompt = `${tail.prompt}\n\n${String(taskSpec?.prompt || "").trim()}`.trim();
            if (Array.isArray(taskSpec?.addDirs) && taskSpec.addDirs.length > 0) {
              tail.addDirs = [...new Set([...tail.addDirs, ...taskSpec.addDirs])];
            }
            tail.enqueuedAt = now;
            tail.resolvers.push(resolve);
          });
        }

        return new Promise((resolve) => {
          const entry = {
            prompt: String(taskSpec?.prompt || ""),
            addDirs: Array.isArray(taskSpec?.addDirs) ? [...taskSpec.addDirs] : [],
            toolHint: taskSpec?.toolHint || null,
            canCoalesce,
            enqueuedAt: now,
            run: runFn,
            resolvers: [resolve],
          };
          list.push(entry);
          queues.set(key, list);
          if (typeof onQueued === "function") {
            Promise.resolve(onQueued(key, list.length, taskSpec)).catch(() => {});
          }
        });
      }

      return new Promise((resolve) => {
        const entry = {
          prompt: String(taskSpec?.prompt || ""),
          addDirs: Array.isArray(taskSpec?.addDirs) ? [...taskSpec.addDirs] : [],
          toolHint: taskSpec?.toolHint || null,
          canCoalesce,
          enqueuedAt: now,
          run: runFn,
          resolvers: [resolve],
        };
        queues.set(key, [entry]);
        void drain(key);
      });
    },

    cancel(sessionKey) {
      const key = String(sessionKey || "__default__");
      let cancelledQueued = 0;
      const pending = queues.get(key);
      if (pending && pending.length > 0) {
        queues.delete(key);
        for (const item of pending) {
          cancelledQueued += item.resolvers.length;
          for (const resolveFn of item.resolvers) {
            resolveFn({ status: "cancelled" });
          }
        }
      }
      const running = active.get(key);
      let cancelledRunning = false;
      if (running) {
        cancelledRunning = true;
        running.controller.abort();
        if (running.child) {
          try {
            running.child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
      }
      return { cancelled: cancelledRunning || cancelledQueued > 0, cancelledRunning, cancelledQueued };
    },

    cancelAll() {
      const allKeys = new Set([...queues.keys(), ...active.keys()]);
      for (const k of allKeys) {
        this.cancel(k);
      }
    },

    pendingCount(sessionKey) {
      return queues.get(String(sessionKey || "__default__"))?.length || 0;
    },

    isRunning(sessionKey) {
      return active.has(String(sessionKey || "__default__"));
    },
  };
}

/**
 * Classifies headless CLI failures into structured failover buckets:
 * `rate_limit` (429 / quota / caps), `overloaded` (529 / 503), `auth_error` (401 / 403), or `other`.
 * Never marks `auth_error` or normal coding failures as failover-eligible.
 */
export function classifyHeadlessFailure(detail = "", stdout = "", exitCode = null) {
  const res = classifyFailure(detail, stdout, exitCode);
  return { category: res.category, failoverEligible: res.failoverEligible, exitCode: res.exitCode };
}

export const BACKUP_MODEL_CHAINS = getAllBackupModelChains();

export const CROSS_HARNESS_FAILOVER_ORDER = getCrossHarnessFailoverOrder();

/** Picks the next untried Tier 1 backup `--model` within the same harness (preserving `--resume`). */
export function nextBackupModelForTool(tool, currentModel = null, triedModels = new Set()) {
  const canonical = canonicalHarnessId(tool) || String(tool || "").toLowerCase();
  const chain = BACKUP_MODEL_CHAINS[canonical];
  if (!Array.isArray(chain) || chain.length === 0) return null;
  const tried = new Set([...triedModels].map((m) => String(m || "").toLowerCase()));
  const cur = String(currentModel || "").trim().toLowerCase();
  if (cur) tried.add(cur);

  // If the current model matches an entry (by exact name or alias like "opus"/"sonnet"/"pro"), step down to the next tier.
  let startIdx = cur ? 0 : Math.min(1, chain.length - 1);
  if (cur) {
    const idx = chain.findIndex((m) => {
      const ml = m.toLowerCase();
      return ml === cur || ml.includes(cur) || cur.includes(ml);
    });
    if (idx !== -1) startIdx = idx + 1;
  }

  for (let i = startIdx; i < chain.length; i++) {
    const candidate = chain[i];
    if (!tried.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

/** Redacts credentials and tokens before handing context across harnesses. */
export function redactBridgeSecrets(raw) {
  return redactSecrets(raw);
}

/** Builds a secret-redacted Tier 2 / phone-handoff prompt with recent turns and optional `git diff --stat`. */
export function buildSanitizedHandoffPrompt({
  originalPrompt = "",
  fromTool = "",
  failureCategory = "rate_limit",
  recentTurns = [],
  summary = "",
  gitDiffStat = "",
} = {}) {
  const fromName = fromTool ? agentDisplayName(fromTool) : "the previous coding agent";
  const reasonPhrase = failureCategory === "overloaded" ? "provider overload" : "rate or usage limit";
  const parts = [
    `Handoff context: ${fromName} hit a ${reasonPhrase}, so you are continuing this session seamlessly.`,
  ];
  const cleanSummary = redactBridgeSecrets(String(summary || "").trim()).slice(0, 1200);
  if (cleanSummary) {
    parts.push("", `Session summary:\n${cleanSummary}`);
  }
  const turns = Array.isArray(recentTurns) ? recentTurns.slice(-8) : [];
  if (turns.length > 0) {
    const turnLines = [];
    for (const t of turns) {
      const role = String(t?.role || "turn");
      const text = redactBridgeSecrets(String(t?.text ?? t?.content ?? "").trim()).slice(0, 450);
      if (text) turnLines.push(`[${role}]: ${text}`);
    }
    if (turnLines.length > 0) {
      parts.push("", "Recent conversation turns:", ...turnLines);
    }
  }
  const cleanStat = redactBridgeSecrets(String(gitDiffStat || "").trim()).slice(0, 1200);
  if (cleanStat) {
    parts.push("", "Current git diff --stat:", cleanStat);
  }
  const cleanPrompt = redactBridgeSecrets(String(originalPrompt || "").trim());
  if (cleanPrompt) {
    parts.push("", `User request:\n${cleanPrompt}`);
  }
  return parts.join("\n").slice(0, 6000);
}

function readGitDiffStatQuiet(cwd, execFileSyncImpl = execFileSync) {
  if (!cwd) return "";
  try {
    return String(execFileSyncImpl("git", ["-C", cwd, "diff", "--stat"], { encoding: "utf8", timeout: 1000 }) || "").trim();
  } catch {
    return "";
  }
}

/** Fetches a single-use phone-authorized failover handoff via `GET /v1/agent/handoffs/:id`. */
export async function fetchAgentHandoff({ url, key, handoffId, fetchImpl = globalThis.fetch } = {}) {
  const base = apiBaseFromMcpUrl(url);
  const id = String(handoffId || "").trim();
  if (!base || !key || !id || typeof fetchImpl !== "function") return null;
  try {
    const res = await fetchImpl(`${base}/v1/agent/handoffs/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Executes a headless task with automatic 2-tier failover on `429`/`529`/quota errors:
 *   - Tier 1: retry same harness with backup `--model` preserving `--resume <sid>`
 *   - Tier 2: cross-harness failover to next available binary with sanitized handoff summary + `jynx.tell`
 */
export async function runHeadlessWithFailover({
  taskOpts,
  runHeadlessTaskImpl,
  findBackupBinaryImpl = null,
  onStatus = null,
  onTell = null,
  execFileSyncImpl = execFileSync,
  enableFailover = true,
} = {}) {
  const primary = await runHeadlessTaskImpl(taskOpts);
  if (taskOpts?.signal?.aborted || primary?.status === "cancelled") {
    return { status: "cancelled", tool: primary?.tool || taskOpts?.preferredTool || null };
  }
  if (!enableFailover || !primary || primary.status !== "failed") {
    return primary;
  }
  const cls = classifyHeadlessFailure(primary.detail, primary.full, primary.exitCode);
  if (!cls.failoverEligible) {
    return primary;
  }

  const primaryTool = primary.tool || taskOpts.preferredTool || null;
  const reasonPhrase = cls.category === "overloaded" ? "provider overload" : "rate limit";

  // Tier 1: Same-harness backup --model preserving --resume continuity
  const backupModel = nextBackupModelForTool(primaryTool, taskOpts.controlMeta?.model || null);
  let lastFailure = primary;
  if (backupModel) {
    if (typeof onStatus === "function") {
      await Promise.resolve(onStatus(`Switching to ${backupModel}`)).catch(() => {});
    }
    const tier1Meta = { ...(taskOpts.controlMeta || {}), model: backupModel };
    const tier1Outcome = await runHeadlessTaskImpl({
      ...taskOpts,
      preferredTool: primaryTool,
      controlMeta: tier1Meta,
    });
    if (tier1Outcome && tier1Outcome.status === "completed") {
      return {
        ...tier1Outcome,
        failedOver: {
          tier: 1,
          fromTool: primaryTool,
          toTool: primaryTool,
          toModel: backupModel,
          category: cls.category,
        },
      };
    }
    if (tier1Outcome && tier1Outcome.status !== "failed") {
      return tier1Outcome;
    }
    if (tier1Outcome) {
      const t1Cls = classifyHeadlessFailure(tier1Outcome.detail, tier1Outcome.full, tier1Outcome.exitCode);
      lastFailure = tier1Outcome;
      if (!t1Cls.failoverEligible) return tier1Outcome;
    }
  }

  // Tier 2: Cross-harness failover with sanitized handoff summary + jynx.tell announcement
  let backupHarness = null;
  for (const candidateTool of CROSS_HARNESS_FAILOVER_ORDER) {
    if (candidateTool === primaryTool) continue;
    const found =
      typeof findBackupBinaryImpl === "function"
        ? findBackupBinaryImpl(candidateTool)
        : findHeadlessBinary({ preferredTool: candidateTool });
    if (found && found.tool === candidateTool) {
      backupHarness = found;
      break;
    }
  }
  if (!backupHarness) {
    return lastFailure;
  }

  const fromDisplay = agentDisplayName(primaryTool);
  const toDisplay = agentDisplayName(backupHarness.tool);
  if (typeof onTell === "function") {
    await Promise.resolve(
      onTell({
        spoken: `${fromDisplay} hit a ${reasonPhrase}, so I am handing this off to ${toDisplay}.`,
        text: `Cross-harness failover (${cls.category}): ${primaryTool} -> ${backupHarness.tool}.`,
        tone: "heads_up",
      }),
    ).catch(() => {});
  }
  if (typeof onStatus === "function") {
    await Promise.resolve(onStatus(`Handing off to ${toDisplay}`)).catch(() => {});
  }

  const diffStat = readGitDiffStatQuiet(taskOpts.workingDirectory, execFileSyncImpl);
  const handoffPrompt = buildSanitizedHandoffPrompt({
    originalPrompt: taskOpts.prompt,
    fromTool: primaryTool,
    failureCategory: cls.category,
    gitDiffStat: diffStat,
  });
  const strippedMeta = taskOpts.controlMeta
    ? Object.fromEntries(Object.entries(taskOpts.controlMeta).filter(([k]) => k !== "model"))
    : null;
  const tier2Outcome = await runHeadlessTaskImpl({
    ...taskOpts,
    prompt: handoffPrompt,
    preferredTool: backupHarness.tool,
    forceNew: true,
    controlMeta: strippedMeta && Object.keys(strippedMeta).length > 0 ? strippedMeta : null,
  });
  if (tier2Outcome && tier2Outcome.status === "completed") {
    return {
      ...tier2Outcome,
      failedOver: {
        tier: 2,
        fromTool: primaryTool,
        toTool: backupHarness.tool,
        toModel: null,
        category: cls.category,
      },
    };
  }
  return tier2Outcome || lastFailure;
}

export function createBridgeController({
  plat = platform(),
  home = homedir(),
  sessionName = defaultCompanionLabel(plat),
  keepAwake = true,
  keepAwakeOnlyWhileActive = true,
  waitSeconds = 15,
  awaitHeadlessTasks = true,
  enableFailover = true,
  coalesceWindowMs = 2000,
  autoAwayEnabled = true,
  awayThresholdSeconds = 120,
  configPath = defaultConfigPath(home),
  projectsPath,
  allowlistPath,
  sessionsPath,
  fetchImpl = globalThis.fetch,
  detectActiveToolsImpl = () => detectActiveTools({ plat }),
  launchInTerminalImpl = (req) => launchInTerminal(req, { plat }),
  runHeadlessTaskImpl = (opts) => runHeadlessVoiceTask({ ...opts, plat, home, sessionsPath }),
  findBackupBinaryImpl = (tool) => findHeadlessBinary({ preferredTool: tool, plat, home }),
  readIdleSecondsImpl = () => readSystemIdleSeconds({ plat }),
  execFlowScriptImpl = (action, allowlist, opts) => executeFlowScript(action, allowlist, { ...opts, plat }),
  sendIMessageImpl = (action, allowlist, opts) => sendIMessage(action, allowlist, { ...opts, plat }),
  spawnImpl = spawn,
  runUpdateComponentsImpl = (opts) => runUpdateComponents({ plat, home, spawnImpl, ...opts }),
  sweepAllHarnessSessionsImpl = (opts) => sweepAllHarnessSessions({ home, plat, fetchImpl, ...opts }),
  sleepGuard = new SleepGuard({ plat }),
  logger = () => {},
} = {}) {
  const stallTracker = new StallAlertTracker(180);
  const seenNoteIds = new Set();
  const devicePhrase = defaultDevicePhrase(plat);
  const companionName = `Jynx ${sessionName}`;
  const sessionQueue = createSessionTaskQueue({
    coalesceWindowMs,
    onQueued: async (_key, count, spec) => {
      if (!spec?.cfg || !spec?.reportSession) return;
      await callMcpTool({
        url: spec.cfg.url,
        key: spec.cfg.key,
        tool: "status",
        args: { doing: `Queued (${count} waiting)`, session: spec.reportSession },
        fetchImpl,
      }).catch(() => {});
    },
  });
  const deskPresence = createDeskPresenceState({ awayThresholdSeconds, autoAwayEnabled, plat });

  let phoneLive = false;
  let activeLocalTools = [];
  let latestPending = [];
  let currentPersona = null;
  let activeSocket = null;
  let stopped = false;
  let lastSyncedAutomationsJson = "";
  let lastAutomationsScanAt = 0;
  const AUTOMATION_SCAN_INTERVAL_MS = 120_000;
  const clientId = randomUUID();

  async function syncHarnessAutomations(cfg, force = false) {
    const base = apiBaseFromMcpUrl(cfg.url);
    if (!base) return;
    const now = Date.now();
    if (!force && lastAutomationsScanAt > 0 && now - lastAutomationsScanAt < AUTOMATION_SCAN_INTERVAL_MS) {
      return;
    }
    lastAutomationsScanAt = now;
    const discovered = discoverHarnessAutomations({ home });
    const automations = discovered.map((d) => d.metadata);
    const serialized = JSON.stringify(automations);
    if (!force && serialized === lastSyncedAutomationsJson) return;
    try {
      const res = await fetchImpl(`${base}/v1/agent/harness-automations`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${cfg.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ automations }),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) lastSyncedAutomationsJson = serialized;
    } catch {
      // Non-fatal
    }
  }

  function syncSleepGuard() {
    const shouldHold = keepAwake && (!keepAwakeOnlyWhileActive || activeLocalTools.length > 0 || phoneLive);
    sleepGuard.setActive(shouldHold);
  }

  async function checkStalledQuestions(cfg, pending) {
    const stalled = stallTracker.newlyStalled(pending);
    for (const q of stalled) {
      const mins = Math.max(1, Math.round(stallTracker.thresholdSeconds / 60));
      await callMcpTool({
        url: cfg.url,
        key: cfg.key,
        tool: "tell",
        args: {
          spoken: `${q.agentName} has been waiting ${mins} minutes for your answer.`,
          session: sessionName,
        },
        fetchImpl,
      });
    }
  }

  async function handleNotes(cfg, notes, persona, pending) {
    const handled = [];
    if (!Array.isArray(notes) || notes.length === 0) return handled;
    const personaHint = formatPersonaHint(persona);
    const nowMs = Date.now();
    const projects = loadApprovedProjects({ home, projectsPath });

    for (const note of notes) {
      const text = typeof note?.text === "string" ? note.text : "";
      if (!text) continue;
      if (note.id) {
        if (seenNoteIds.has(note.id)) continue;
        seenNoteIds.add(note.id);
        if (seenNoteIds.size > 500) {
          const oldest = seenNoteIds.values().next().value;
          if (oldest !== undefined) seenNoteIds.delete(oldest);
        }
      }
      const noteSession = typeof note.session === "string" ? note.session.trim() : "";
      const noteSessionId = typeof note.session_id === "string" ? note.session_id.trim() : "";
      const notePriority = note.priority === "steer" ? "steer" : "queue";
      const noteHandoffId = typeof note.handoff_id === "string" ? note.handoff_id.trim() : "";

      if (isStopCommand(text)) {
        const stopKey = noteSessionId || noteSession || readHeadlessContinuity(home)?.id || sessionName;
        const cancelRes = sessionQueue.cancel(stopKey);
        await callMcpTool({
          url: cfg.url,
          key: cfg.key,
          tool: "status",
          args: { doing: "", session: noteSession || sessionName },
          fetchImpl,
        }).catch(() => {});
        await callMcpTool({
          url: cfg.url,
          key: cfg.key,
          tool: "tell",
          args: {
            spoken: cancelRes.cancelled ? "Stopped the running task." : "No active task was running for that session.",
            session: noteSession || sessionName,
          },
          fetchImpl,
        }).catch(() => {});
        handled.push({ kind: "stop", sessionKey: stopKey, ...cancelRes });
        continue;
      }

      if (noteHandoffId) {
        const handoff = await fetchAgentHandoff({ url: cfg.url, key: cfg.key, handoffId: noteHandoffId, fetchImpl });
        if (!handoff) {
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: {
              spoken: "That session handoff expired or could not be found.",
              session: noteSession || sessionName,
              tone: "heads_up",
            },
            fetchImpl,
          }).catch(() => {});
          handled.push({ kind: "handoff", handoffId: noteHandoffId, status: "not_found" });
          continue;
        }
        const payload = handoff.payload && typeof handoff.payload === "object" ? handoff.payload : handoff;
        const turns = Array.isArray(payload.turns) ? payload.turns : [];
        const handoffPrompt = buildSanitizedHandoffPrompt({
          originalPrompt: text || payload.prompt || "Continue from the previous session.",
          fromTool: payload.source_tool || handoff.source_agent_id || "",
          failureCategory: payload.reason || "rate_limit",
          recentTurns: turns,
          summary: payload.summary || "",
        });
        const targetSess = handoff.target_session || noteSession || handoff.source_session || null;
        const toolHint = payload.target_tool || toolFromSpoken(text) || null;
        const workDir =
          payload.cwd && isPathInsideApprovedRoots(payload.cwd, projects.map((p) => p.path))
            ? payload.cwd
            : projects[0]?.path || null;
        const taskPromise = dispatchHeadlessTask({
          cfg,
          prompt: handoffPrompt,
          targetSession: targetSess,
          sessionId: noteSessionId || null,
          handoffId: noteHandoffId,
          toolHint,
          forceNew: true,
          persistSession: true,
          workingDirectory: workDir,
          personaHint,
          projects,
        }).catch((err) => {
          logger(`Handoff headless task error: ${err?.message || err}`);
          return { status: "failed", tool: toolHint || null, detail: String(err?.message || err) };
        });
        if (awaitHeadlessTasks) {
          handled.push({ kind: "handoff", handoffId: noteHandoffId, outcome: await taskPromise });
        } else {
          handled.push({ kind: "handoff", handoffId: noteHandoffId, background: true });
        }
        continue;
      }

      if (isHarnessAutomationRunCommand(text)) {
        const req = parseHarnessAutomationRunCommand(text, {
          defaultCreatedAtMs: typeof note.said_at === "number" ? note.said_at : null,
        });
        if (!req || isHarnessAutomationRunExpired(req, nowMs)) {
          handled.push({ kind: "harness_automation", status: "skipped" });
          continue;
        }
        const discovered = discoverHarnessAutomations({ home });
        const target = discovered.find((d) => d.metadata.id === req.automationId);
        if (!target) {
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: { spoken: "Couldn't find that automation on your computer anymore.", session: sessionName, tone: "heads_up" },
            fetchImpl,
          });
          handled.push({ kind: "harness_automation", status: "not_found", id: req.automationId });
          continue;
        }
        const taskPromise = dispatchHeadlessTask({
          cfg,
          prompt: target.spec.prompt,
          targetSession: target.metadata.title,
          toolHint: target.spec.tool || null,
          forceNew: true,
          workingDirectory: target.spec.workingDirectory || null,
          personaHint,
          projects,
        }).finally(() => syncHarnessAutomations(cfg, true));
        if (awaitHeadlessTasks) {
          handled.push({ kind: "harness_automation", id: req.automationId, outcome: await taskPromise });
        } else {
          handled.push({ kind: "harness_automation", id: req.automationId, background: true });
        }
        continue;
      }

      if (isFlowAction(text)) {
        const action = parseFlowAction(text, {
          defaultCreatedAtMs: typeof note.said_at === "number" ? note.said_at : null,
        });
        if (!action) {
          handled.push({ kind: "flow_action", status: "rejected", summary: "Malformed flow action" });
          logger(`Skipped malformed flow action: ${text}`);
          continue;
        }
        if (isFlowActionExpired(action, nowMs)) {
          const summary = "Skipped expired flow action";
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken: `${summary}.`, session: sessionName }, fetchImpl });
          handled.push({ kind: "flow_action", status: "skipped_expired", summary });
          logger(summary);
          continue;
        }
        if (action.isEncrypted) {
          const summary = "Skipped an encrypted automation action because it cannot be decrypted on this device.";
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken: summary, session: sessionName }, fetchImpl });
          handled.push({ kind: "flow_action", status: "rejected", summary: "Encrypted flow action skipped (decrypt on device)." });
          logger("Skipped encrypted flow action");
          continue;
        }
        const allowlist = loadFlowAllowlist({ home, allowlistPath });
        if (action.kind === "agent") {
          const res = resolveFlowAgentAction(action, projects);
          if (res.status === "headless") {
            const taskPromise = dispatchHeadlessTask({
              cfg,
              prompt: res.prompt,
              targetSession: res.sessionName || noteSession || null,
              toolHint: res.toolHint,
              forceNew: res.forceNew ?? true,
              workingDirectory: res.workingDirectory,
              personaHint,
              projects,
            }).catch((err) => {
              logger(`Flow headless task error: ${err?.message || err}`);
              return { status: "failed", tool: res.toolHint || null, detail: String(err?.message || err) };
            });
            if (awaitHeadlessTasks) {
              handled.push({ kind: "flow_action", actionKind: "agent", headless: true, outcome: await taskPromise });
            } else {
              handled.push({ kind: "flow_action", actionKind: "agent", headless: true, background: true });
            }
          } else if (res.status === "interactive") {
            const ok = launchInTerminalImpl(res.request);
            const toolDisplay = agentDisplayName(res.request.tool);
            const spoken = ok
              ? `Started ${toolDisplay} in ${res.request.project.name} on ${devicePhrase}.`
              : `Couldn't open ${res.request.project.name} on ${devicePhrase}. Check that the folder still exists.`;
            await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
            handled.push({ kind: "flow_action", actionKind: "agent", headless: false, ok, project: res.request.project.name });
          } else {
            await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken: res.summary, session: sessionName }, fetchImpl });
            handled.push({ kind: "flow_action", actionKind: "agent", status: "rejected", summary: res.summary });
          }
        } else if (action.kind === "script") {
          const res = await execFlowScriptImpl(action, allowlist, { nowMs });
          const tellArgs = action.actionId
            ? { spoken: res.summary, text: formatFlowActionResultText(action.actionId, res), level: "quiet", session: sessionName }
            : { spoken: res.summary, session: sessionName };
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: tellArgs, fetchImpl });
          handled.push({ kind: "flow_action", actionKind: "script", ...res });
          logger(res.summary);
        } else if (action.kind === "imessage") {
          const res = await sendIMessageImpl(action, allowlist, { nowMs });
          const tellArgs = action.actionId
            ? { spoken: res.summary, text: formatFlowActionResultText(action.actionId, res), level: "quiet", session: sessionName }
            : { spoken: res.summary, session: sessionName };
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: tellArgs, fetchImpl });
          handled.push({ kind: "flow_action", actionKind: "imessage", ...res });
          logger(res.summary);
        }
        continue;
      }

      if (isEncryptedEnvelope(text)) {
        handled.push({ kind: "encrypted_skipped" });
        continue;
      }

      const isAutoLaunch = text.trim().toUpperCase().startsWith("[AUTO_LAUNCH]");
      const maxAgeMs = isAutoLaunch ? 24 * 60 * 60 * 1000 : 120_000;
      if (typeof note.said_at === "number" && nowMs - note.said_at > maxAgeMs) {
        continue;
      }
      const metaValidation = validateControlMeta(note.control_meta, { approvedProjects: projects });
      if (!metaValidation.ok) {
        const spoken = "I blocked that remote launch because the selected project or option is not approved on this computer.";
        await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
        handled.push({ kind: "rejected_control_meta", reason: metaValidation.reason });
        logger(`Rejected unsafe control_meta (${metaValidation.reason}): ${text}`);
        continue;
      }
      const controlMeta = metaValidation.value;

      if (isStatusQuery(text)) {
        activeLocalTools = detectActiveToolsImpl();
        const spoken = formatStatusReply({
          query: text,
          activeTools: activeLocalTools,
          pendingQuestions: pending,
          devicePhrase,
        });
        await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
        handled.push({ kind: "status", spoken });
        logger(`Replied to status check: ${spoken}`);
      } else if (isUpdateComponentsCommand(text)) {
        logger("Updating Jynx hooks and CLI tools...");
        const updateRes = await runUpdateComponentsImpl();
        if (updateRes?.ok) {
          let sweepRes = null;
          try {
            sweepRes = await sweepAllHarnessSessionsImpl({ force: true, preferHomeSync: true, bustImportCache: true });
          } catch {
            // Non-fatal; report update success.
          }
          const spoken = `Updated Jynx hooks and CLI tools on ${devicePhrase}.`;
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
          handled.push({ kind: "update_components", ok: true, sweep: sweepRes });
          logger(spoken);
        } else {
          const detail = String(updateRes?.detail || "unknown error");
          const spoken = `Jynx component update failed on ${devicePhrase}.`;
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: { spoken, text: `${spoken}\n\n${detail}`, session: sessionName },
            fetchImpl,
          });
          handled.push({ kind: "update_components", ok: false, detail });
          logger(`Component update failed: ${detail}`);
        }
      } else if (isVoiceTask(text)) {
        const parsed = parseVoiceTask(text);
        if (parsed.prompt || note.attachment || (Array.isArray(note.attachments) && note.attachments.length > 0)) {
          const mat = await materializeBridgeNoteAttachments(cfg, note, { home, fetchImpl }).catch(() => ({ lines: [], dirs: [] }));
          const attSuffix = mat.lines.length > 0 ? `\n\nAttached images/files from user (saved locally):\n${mat.lines.join("\n")}` : "";
          const taskPromise = dispatchHeadlessTask({
            cfg,
            prompt: `${parsed.prompt || "Please examine the attached files."}${attSuffix}`,
            targetSession: parsed.sessionName || noteSession || null,
            sessionId: noteSessionId || null,
            priority: notePriority,
            toolHint: parsed.toolHint,
            forceNew: parsed.forceNew,
            persistSession: true,
            addDirs: mat.dirs,
            personaHint,
            projects,
            controlMeta,
          }).catch((err) => {
            logger(`Headless voice task error: ${err?.message || err}`);
            return { status: "failed", tool: parsed.toolHint || null, detail: String(err?.message || err) };
          });
          if (awaitHeadlessTasks) {
            handled.push({ kind: "voice_task", outcome: await taskPromise });
          } else {
            handled.push({ kind: "voice_task", background: true });
          }
        }
      } else {
        const launchReq = parseLaunchCommand(text, projects);
        if (launchReq) {
          const effectiveReq = controlMeta
            ? {
                ...launchReq,
                ...(controlMeta.project ? { project: controlMeta.project } : {}),
                controlMeta,
              }
            : launchReq;
          const ok = launchInTerminalImpl(effectiveReq);
          const toolDisplay = agentDisplayName(effectiveReq.tool);
          if (ok) {
            try {
              const markerPath = join(home, ".jynx", "phone-driven.json");
              mkdirSync(dirname(markerPath), { recursive: true });
              const raw = existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, "utf8")) : { sessions: {} };
              const sessions = raw && typeof raw.sessions === "object" && raw.sessions ? { ...raw.sessions } : {};
              const ts = Date.now();
              const cutoff = ts - 6 * 60 * 60 * 1000;
              for (const [k, v] of Object.entries(sessions)) {
                if (typeof v !== "number" || v < cutoff) delete sessions[k];
              }
              if (effectiveReq.project?.name) sessions[`project:${String(effectiveReq.project.name).toLowerCase()}`] = ts;
              if (effectiveReq.project?.path) sessions[`cwd:${effectiveReq.project.path}`] = ts;
              sessions["__last_phone_launch__"] = ts;
              writeFileSync(markerPath, JSON.stringify({ last_dispatch_at: ts, updated_at: ts, sessions }, null, 2));
            } catch {
              // Best-effort marker only.
            }
            await callMcpTool({
              url: cfg.url,
              key: cfg.key,
              tool: "status",
              args: { doing: `starting ${toolDisplay}`, session: effectiveReq.project.name },
              fetchImpl,
            });
          }
          const spoken = ok
            ? `Started ${toolDisplay} in ${effectiveReq.project.name} on ${devicePhrase}.`
            : `Couldn't open ${effectiveReq.project.name} on ${devicePhrase}. Check that the folder still exists.`;
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
          handled.push({ kind: "launch", ok, project: effectiveReq.project.name, tool: effectiveReq.tool });
          logger(spoken);
        } else if (looksLikeLaunchCommand(text)) {
          const spoken =
            projects.length === 0
              ? `No project folders are approved in ${companionName} yet. Run npx getjynx bridge add <folder> first.`
              : `That project isn't in your approved ${companionName} folders yet. Add it with npx getjynx bridge add first.`;
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken, session: sessionName }, fetchImpl });
          handled.push({ kind: "rejected_launch" });
          logger(`Rejected unapproved launch request: ${text}`);
        } else {
          const parsed = parseVoiceTask(text);
          if (parsed.prompt || note.attachment || (Array.isArray(note.attachments) && note.attachments.length > 0)) {
            const mat = await materializeBridgeNoteAttachments(cfg, note, { home, fetchImpl }).catch(() => ({ lines: [], dirs: [] }));
            const attSuffix = mat.lines.length > 0 ? `\n\nAttached images/files from user (saved locally):\n${mat.lines.join("\n")}` : "";
            const taskPromise = dispatchHeadlessTask({
              cfg,
              prompt: `${parsed.prompt || "Please examine the attached files."}${attSuffix}`,
              targetSession: noteSession || null,
              sessionId: noteSessionId || null,
              priority: notePriority,
              toolHint: null,
              forceNew: parsed.forceNew,
              persistSession: true,
              addDirs: mat.dirs,
              personaHint,
              projects,
              controlMeta,
            }).catch((err) => {
              logger(`Direct voice task error: ${err?.message || err}`);
              return { status: "failed", tool: null, detail: String(err?.message || err) };
            });
            if (awaitHeadlessTasks) {
              handled.push({ kind: "direct_task", outcome: await taskPromise });
            } else {
              handled.push({ kind: "direct_task", background: true });
            }
          }
        }
      }
    }
    return handled;
  }

  async function processSessionCommands(cfg, commands) {
    const ackedIds = applyLocalSessionCommands(commands, {
      home,
      sessionsPath: sessionsPath ?? join(home, ".jynx", "sessions.json"),
      logger,
    });
    if (ackedIds.length === 0) return;
    const base = apiBaseFromMcpUrl(cfg.url);
    if (!base) return;
    try {
      await fetchImpl(`${base}/v1/agent/session-commands/ack`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: ackedIds }),
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      // Non-fatal.
    }
  }

  async function pollOnce() {
    const cfg = loadJynxConfig(configPath);
    if (!cfg) {
      phoneLive = false;
      syncSleepGuard();
      logger("Missing ~/.jynx/config.json. Run `npx getjynx pair` or `npx getjynx --key <key>` first.");
      return { connected: false, reason: "no_config" };
    }

    activeLocalTools = detectActiveToolsImpl();
    syncSleepGuard();

    const pres = await callMcpTool({
      url: cfg.url,
      key: cfg.key,
      tool: "presence",
      args: { session: sessionName },
      fetchImpl,
    });
    if (pres.status === "unauthorized") {
      phoneLive = false;
      syncSleepGuard();
      logger("Jynx key expired or revoked. Re-pair with `npx getjynx pair`.");
      return { connected: false, reason: "unauthorized" };
    }
    if (pres.status !== "ok") {
      return { connected: false, reason: "offline" };
    }

    phoneLive = pres.data.phone_live === true;
    syncSleepGuard();

    const pending = await fetchPendingQuestions({ url: cfg.url, key: cfg.key, fetchImpl });
    latestPending = pending;
    await checkStalledQuestions(cfg, pending);

    const base = apiBaseFromMcpUrl(cfg.url);
    if (base) {
      try {
        const cmdRes = await fetchImpl(`${base}/v1/agent/session-commands`, {
          headers: { Authorization: `Bearer ${cfg.key}` },
          signal: AbortSignal.timeout(4000),
        });
        if (cmdRes.ok) {
          const cmdBody = await cmdRes.json();
          if (Array.isArray(cmdBody?.commands) && cmdBody.commands.length > 0) {
            await processSessionCommands(cfg, cmdBody.commands);
          }
        }
      } catch {
        // Non-fatal.
      }
    }

    await syncHarnessAutomations(cfg, false);

    const listenRes = await callMcpTool({
      url: cfg.url,
      key: cfg.key,
      tool: "listen",
      args: { wait_seconds: waitSeconds, session: sessionName, all_sessions: true },
      fetchImpl,
      timeoutMs: (waitSeconds + 15) * 1000,
    });

    const handled =
      listenRes.status === "ok"
        ? await handleNotes(cfg, listenRes.data.user_said, listenRes.data.persona, pending)
        : [];

    return { connected: true, phoneLive, activeLocalTools, pendingCount: pending.length, handled };
  }

  function runWebSocketOnce({ WebSocketImpl = globalThis.WebSocket } = {}) {
    const cfg = loadJynxConfig(configPath);
    if (!cfg) {
      phoneLive = false;
      syncSleepGuard();
      logger("Missing ~/.jynx/config.json. Run `npx getjynx pair` or `npx getjynx --key <key>` first.");
      return Promise.resolve({ supported: false, sawHello: false, connected: false, reason: "no_config", code: 0 });
    }
    if (typeof WebSocketImpl !== "function") {
      return Promise.resolve({ supported: false, sawHello: false, connected: false, reason: "no_websocket", code: 0 });
    }
    const base = apiBaseFromMcpUrl(cfg.url);
    if (!base) {
      return Promise.resolve({ supported: false, sawHello: false, connected: false, reason: "invalid_url", code: 0 });
    }
    const wsUrlObj = new URL(base);
    wsUrlObj.protocol = wsUrlObj.protocol === "http:" ? "ws:" : "wss:";
    wsUrlObj.pathname = "/v1/agent/socket";
    wsUrlObj.search = "";
    wsUrlObj.searchParams.set("session", sessionName);
    wsUrlObj.searchParams.set("all_sessions", "1");
    wsUrlObj.searchParams.set("client", clientId);

    return new Promise((resolve) => {
      let socket;
      try {
        socket = new WebSocketImpl(wsUrlObj.toString(), {
          headers: { Authorization: `Bearer ${cfg.key}` },
        });
      } catch {
        resolve({ supported: false, sawHello: false, connected: false, reason: "connect_error", code: 0 });
        return;
      }

      activeSocket = socket;
      let settled = false;
      let sawHello = false;
      let phoneConnected = false;
      let lastActivity = Date.now();
      let lastPresenceWrite = 0;
      let queue = Promise.resolve();

      const writePresenceCache = (deskUpdate = null) => {
        writeSharedPresenceCache(cfg.url, phoneLive, phoneConnected, {
          dir: dirname(configPath),
          source: "desktop-bridge",
          deskUpdate,
        });
        lastPresenceWrite = Date.now();
      };

      const sampleAndReportDeskPresence = () => {
        if (typeof readIdleSecondsImpl !== "function") return;
        let idle;
        try {
          idle = readIdleSecondsImpl();
        } catch {
          idle = null;
        }
        const sampled = deskPresence.sample(idle, Date.now());
        if (!sampled.available || !sampled.state) return;
        writePresenceCache(sampled.state);
        if (sampled.shouldSend && socket.readyState === 1) {
          try {
            socket.send(JSON.stringify(sampled.wsFrame));
          } catch {
            // Ignore send error.
          }
        }
      };

      const deskTimer = setInterval(() => {
        if (!stopped && sawHello) sampleAndReportDeskPresence();
      }, 15_000);
      deskTimer.unref?.();

      const localTimer = setInterval(() => {
        activeLocalTools = detectActiveToolsImpl();
        syncSleepGuard();
        queue = queue.then(() => checkStalledQuestions(cfg, latestPending));
      }, 30_000);

      const pingTimer = setInterval(() => {
        if (stopped) {
          try {
            socket.close(1000, "stopping");
          } catch {
            // Ignore.
          }
          return;
        }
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

      const finish = (code, reason) => {
        if (settled) return;
        settled = true;
        clearInterval(deskTimer);
        clearInterval(localTimer);
        clearInterval(pingTimer);
        if (activeSocket === socket) activeSocket = null;
        if (code === 4001) {
          phoneLive = false;
          syncSleepGuard();
          logger("Jynx key expired or revoked. Re-pair with `npx getjynx pair`.");
        }
        queue.finally(() =>
          resolve({
            supported: sawHello,
            sawHello,
            connected: sawHello,
            reason: code === 4001 ? "unauthorized" : reason,
            code,
          }),
        );
      };

      socket.addEventListener("open", () => {
        lastActivity = Date.now();
        activeLocalTools = detectActiveToolsImpl();
        syncSleepGuard();
      });

      socket.addEventListener("message", (event) => {
        lastActivity = Date.now();
        if (typeof event.data !== "string") return;
        if (event.data === "pong") {
          if (sawHello && Date.now() - lastPresenceWrite > 40_000) {
            writePresenceCache();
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
          writePresenceCache();
          sampleAndReportDeskPresence();
          activeLocalTools = detectActiveToolsImpl();
          syncSleepGuard();
          latestPending = parsePendingQuestions(frame);
          if (frame.persona && typeof frame.persona === "object") currentPersona = frame.persona;
          queue = queue.then(async () => {
            if (Array.isArray(frame.session_commands) && frame.session_commands.length > 0) {
              await processSessionCommands(cfg, frame.session_commands);
            }
            if (Array.isArray(frame.notes) && frame.notes.length > 0) {
              await handleNotes(cfg, frame.notes, currentPersona, latestPending);
            }
            await checkStalledQuestions(cfg, latestPending);
            await syncHarnessAutomations(cfg, !lastSyncedAutomationsJson);
          });
        } else if (frame.type === "presence") {
          phoneLive = frame.phone_live === true;
          phoneConnected = frame.phone_connected === true;
          writePresenceCache();
          syncSleepGuard();
        } else if (frame.type === "pending") {
          latestPending = parsePendingQuestions(frame);
          queue = queue.then(() => checkStalledQuestions(cfg, latestPending));
        } else if (frame.type === "persona") {
          currentPersona = frame.persona && typeof frame.persona === "object" ? frame.persona : null;
        } else if (frame.type === "notes") {
          const persona = frame.persona && typeof frame.persona === "object" ? frame.persona : currentPersona;
          if (Array.isArray(frame.notes) && frame.notes.length > 0) {
            queue = queue.then(() => handleNotes(cfg, frame.notes, persona, latestPending));
          }
        } else if (frame.type === "session_commands") {
          if (Array.isArray(frame.commands) && frame.commands.length > 0) {
            queue = queue.then(() => processSessionCommands(cfg, frame.commands));
          }
        } else if (frame.type === "revoked") {
          try {
            socket.close(4001, String(frame.reason || "revoked"));
          } catch {
            // Ignore.
          }
          finish(4001, String(frame.reason || "revoked"));
        }
      });

      socket.addEventListener("close", (event) => finish(Number(event?.code || 0), String(event?.reason || "closed")));
      socket.addEventListener("error", () => finish(1006, "error"));
    });
  }

  async function dispatchHeadlessTask({
    cfg,
    prompt,
    targetSession,
    sessionId = null,
    priority = "queue",
    handoffId = null,
    toolHint,
    forceNew,
    persistSession = true,
    addDirs = [],
    workingDirectory = null,
    personaHint,
    projects,
    controlMeta = null,
  }) {
    const workDir = workingDirectory || controlMeta?.project?.path || projects[0]?.path || null;
    const continuity = !forceNew && !targetSession ? readHeadlessContinuity(home) : null;
    const resolvedSession = targetSession || continuity?.name || deriveCanonicalHeadlessTitle(prompt);
    const reportSession = resolvedSession && resolvedSession !== sessionName ? resolvedSession : deriveCanonicalHeadlessTitle(prompt);
    const queueKey = sessionId || targetSession || (forceNew ? `new:${randomUUID()}` : continuity?.id || reportSession);

    return sessionQueue.enqueue(
      queueKey,
      {
        cfg,
        reportSession,
        prompt,
        addDirs,
        toolHint,
        forceNew,
        handoffId,
        priority,
      },
      async ({ prompt: effectivePrompt, addDirs: effectiveDirs, signal, onChildSpawned }) => {
        const short = shortTaskLabel(effectivePrompt);
        logger(`Running voice task: ${short}`);

        await callMcpTool({
          url: cfg.url,
          key: cfg.key,
          tool: "status",
          args: { doing: `working on ${short}`, session: reportSession },
          fetchImpl,
        });

        const outcome = await runHeadlessWithFailover({
          enableFailover,
          findBackupBinaryImpl,
          runHeadlessTaskImpl,
          onStatus: (doing) =>
            callMcpTool({
              url: cfg.url,
              key: cfg.key,
              tool: "status",
              args: { doing, session: reportSession },
              fetchImpl,
            }),
          onTell: (tellArgs) =>
            callMcpTool({
              url: cfg.url,
              key: cfg.key,
              tool: "tell",
              args: { ...tellArgs, session: reportSession },
              fetchImpl,
            }),
          taskOpts: {
            prompt: effectivePrompt,
            workingDirectory: workDir,
            sessionName: targetSession || resolvedSession,
            sessionId: sessionId || null,
            preferredTool: toolHint,
            forceNew,
            persistSession,
            addDirs: effectiveDirs,
            personaHint,
            controlMeta,
            approvedProjects: projects,
            approvedProjectPaths: projects.map((p) => p.path),
            companionName,
            timeoutSeconds: 90,
            signal,
            onChildSpawned,
            onStatus: (doing) =>
              callMcpTool({
                url: cfg.url,
                key: cfg.key,
                tool: "status",
                args: { doing, session: reportSession },
                fetchImpl,
              }),
          },
        });

        await callMcpTool({
          url: cfg.url,
          key: cfg.key,
          tool: "status",
          args: { doing: "", session: reportSession },
          fetchImpl,
        });

        if (outcome.status === "completed") {
          const failoverNote = outcome.failedOver
            ? outcome.failedOver.tier === 1
              ? ` (switched to ${outcome.failedOver.toModel} after ${outcome.failedOver.category.replace("_", " ")})`
              : ` (handed off to ${agentDisplayName(outcome.failedOver.toTool)})`
            : "";
          logger(`Answered via ${agentDisplayName(outcome.tool)}${failoverNote}: ${short}`);
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: { spoken: outcome.spoken, text: outcome.full, session: reportSession },
            fetchImpl,
          });
        } else if (outcome.status === "cancelled") {
          logger(`Cancelled voice task: ${short}`);
        } else if (outcome.status === "noAgentInstalled") {
          logger("No local CLI coding agent installed for headless task.");
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: {
              spoken: `I received your request on ${devicePhrase}, but no local coding CLI like Claude Code or Codex is installed to run it headlessly.`,
              session: reportSession,
            },
            fetchImpl,
          });
        } else if (outcome.status === "timedOut") {
          const toolDisplay = agentDisplayName(outcome.tool);
          logger(`Timed out (${toolDisplay}): ${short}`);
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: {
              spoken: `${toolDisplay} on ${devicePhrase} took too long on that request and timed out.`,
              session: reportSession,
            },
            fetchImpl,
          });
        } else {
          const toolDisplay = agentDisplayName(outcome.tool);
          logger(`Failed (${toolDisplay}): ${outcome.detail || "unknown error"}`);
          await callMcpTool({
            url: cfg.url,
            key: cfg.key,
            tool: "tell",
            args: {
              spoken: `${toolDisplay} on ${devicePhrase} ran into an error trying to handle that request.`,
              text: `Error running ${toolDisplay} for "${effectivePrompt}": ${outcome.detail || "unknown error"}`,
              session: reportSession,
            },
            fetchImpl,
          });
        }
        return outcome;
      },
    );
  }

  function stop() {
    stopped = true;
    sessionQueue.cancelAll();
    if (activeSocket) {
      try {
        activeSocket.close(1000, "stopping");
      } catch {
        // Ignore.
      }
      activeSocket = null;
    }
    sleepGuard.setActive(false);
  }

  return { pollOnce, runWebSocketOnce, stop, sleepGuard, sessionQueue };
}

export async function runBridgeLoop(options = {}) {
  const plat = options.plat ?? platform();
  const sessionName = options.sessionName || defaultCompanionLabel(plat);
  const controller = createBridgeController({
    ...options,
    plat,
    sessionName,
    awaitHeadlessTasks: options.awaitHeadlessTasks ?? false,
    logger: (msg) => {
      if (!options.quiet) console.log(`[jynx-bridge] ${msg}`);
    },
  });

  let stopping = false;
  const onStop = () => {
    stopping = true;
    controller.stop();
  };
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const installed = detectInstalledTools({ plat });
  const projects = loadApprovedProjects({ home: options.home, projectsPath: options.projectsPath });
  if (!options.quiet) {
    console.log(`Jynx Desktop Bridge listening as "${sessionName}" (${plat})`);
    console.log(`  Installed agents: ${installed.length ? installed.map(agentDisplayName).join(", ") : "none detected"}`);
    console.log(
      `  Approved folders: ${projects.length ? projects.map((p) => `${p.name} (${p.defaultTool})`).join(", ") : "none yet (run: npx getjynx bridge add <folder>)"}`,
    );
    console.log(`  Smart keep-awake: ${options.keepAwake === false ? "disabled" : options.keepAwakeOnlyWhileActive === false ? "always on" : "active while agents or iPhone Live"}`);
    console.log(`  Press Ctrl+C to stop.\n`);
  }

  let sweepInFlight = false;
  const runInProcessHistorySweep = async () => {
    if (sweepInFlight || stopping) return;
    sweepInFlight = true;
    try {
      await sweepAllHarnessSessions({ home: options.home ?? homedir(), plat });
    } catch {
      // Non-fatal.
    } finally {
      sweepInFlight = false;
    }
  };
  runInProcessHistorySweep().catch(() => {});
  const sweepTimer = setInterval(() => {
    runInProcessHistorySweep().catch(() => {});
  }, 45_000);
  sweepTimer.unref?.();

  let httpFallbackPolls = 0;
  let wsBackoffMs = 1500;
  let fallbackBackoffMs = 2000;
  try {
    while (!stopping) {
      let res;
      if (httpFallbackPolls === 0) {
        const startedAt = Date.now();
        const wsRes = await controller.runWebSocketOnce();
        if (stopping) break;
        if (wsRes.reason === "no_config" || wsRes.reason === "unauthorized") {
          wsBackoffMs = 1500;
          await new Promise((r) => setTimeout(r, wsRes.reason === "unauthorized" ? 15000 : 10000));
          continue;
        }
        if (wsRes.sawHello) {
          const stable = Date.now() - startedAt >= 15_000;
          wsBackoffMs = stable ? 1500 : Math.min(wsBackoffMs * 2, 20_000);
          const jitter = Math.floor(Math.random() * 500);
          await new Promise((r) => setTimeout(r, wsBackoffMs + jitter));
          continue;
        }
        wsBackoffMs = Math.min(wsBackoffMs * 2, 20_000);
        httpFallbackPolls = 5;
        fallbackBackoffMs = 2000;
      }

      res = await controller.pollOnce();
      if (httpFallbackPolls > 0) httpFallbackPolls--;
      if (stopping) break;
      let delayMs;
      if (res.reason === "unauthorized") {
        delayMs = 15000;
      } else if (res.connected) {
        fallbackBackoffMs = 2000;
        delayMs = 2000;
      } else {
        fallbackBackoffMs = Math.min(fallbackBackoffMs * 2, 30_000);
        delayMs = fallbackBackoffMs + Math.floor(Math.random() * 500);
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  } finally {
    clearInterval(sweepTimer);
    controller.stop();
  }
}
