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
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Supported coding agents that Jynx Desktop Bridge can detect and launch via voice. */
export const SUPPORTED_AGENT_TOOLS = [
  { id: "claude", displayName: "Claude Code", candidateBinaries: ["claude"] },
  { id: "antigravity", displayName: "Antigravity", candidateBinaries: ["agy", "antigravity"] },
  { id: "codex", displayName: "Codex", candidateBinaries: ["codex"] },
  { id: "grok-build", displayName: "Grok Build", candidateBinaries: ["agent", "cursor-agent", "cursor"] },
  { id: "gemini", displayName: "Gemini CLI", candidateBinaries: ["gemini"] },
  { id: "opencode", displayName: "OpenCode", candidateBinaries: ["opencode"] },
];

const TOOL_BY_ID = new Map(SUPPORTED_AGENT_TOOLS.map((t) => [t.id, t]));

export function getAgentTool(id) {
  return TOOL_BY_ID.get(String(id || "").toLowerCase()) || null;
}

export function agentDisplayName(id) {
  const tool = getAgentTool(id);
  if (tool) return tool.displayName;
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
  const padded = ` ${normalizeSpokenText(normalizedText)} `;
  if (padded.includes(" claude code ") || padded.includes(" claude ")) return "claude";
  if (padded.includes(" antigravity ") || padded.includes(" anti gravity ") || padded.includes(" agy ")) return "antigravity";
  if (padded.includes(" codex ")) return "codex";
  if (padded.includes(" grok build ") || padded.includes(" grok ") || padded.includes(" cursor ")) return "grok-build";
  if (padded.includes(" gemini ")) return "gemini";
  if (padded.includes(" opencode ") || padded.includes(" open code ")) return "opencode";
  return null;
}

export function defaultCompanionLabel(plat = platform()) {
  if (plat === "win32") return "Windows";
  if (plat === "darwin") return "Mac";
  return "Linux";
}

export function defaultDevicePhrase(plat = platform()) {
  if (plat === "win32") return "your PC";
  if (plat === "darwin") return "your Mac";
  return "your Linux machine";
}

export function defaultConfigPath(home = homedir()) {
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
            defaultTool: getAgentTool(p.defaultTool)?.id || "claude",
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
  { name, defaultTool = "claude", home = homedir(), projectsPath, allowMissing = false } = {},
) {
  const resolved = resolve(dirPath);
  if (!allowMissing && !existsSync(resolved)) {
    throw new Error(`Folder does not exist: ${resolved}`);
  }
  const toolId = getAgentTool(defaultTool)?.id || "claude";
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
  const toolNames = [
    "claude",
    "claude code",
    "antigravity",
    "anti gravity",
    "agy",
    "codex",
    "grok",
    "grok build",
    "cursor",
    "gemini",
    "opencode",
    "open code",
  ];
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
    const fallbackTool = getAgentTool(project.defaultTool)?.id || "claude";
    return {
      tool: explicitTool || fallbackTool,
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

  const fallbackTool = getAgentTool(project.defaultTool)?.id || "claude";
  const tool = explicitTool || fallbackTool;
  const initialPrompt = extractLaunchPrompt(trimmed, lower);
  return { tool, project, initialPrompt };
}

/** Reads ~/.jynx/sessions.json and fuzzy-matches spoken session names & aliases. */
export function loadRegisteredSessions(sessionsPath = join(homedir(), ".jynx", "sessions.json")) {
  if (!existsSync(sessionsPath)) return [];
  try {
    const doc = JSON.parse(readFileSync(sessionsPath, "utf8"));
    const map = doc?.sessions;
    if (!map || typeof map !== "object") return [];
    return Object.values(map)
      .filter((s) => s && typeof s.tool === "string" && typeof s.id === "string" && typeof s.name === "string")
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  } catch {
    return [];
  }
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
  const names = new Set();
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let name = line;
    if (plat === "win32" && line.startsWith('"')) {
      const m = line.match(/^"([^"]+)"/);
      if (m) name = m[1];
    }
    const base = name.replace(/^.*[\\/]/, "").toLowerCase();
    names.add(base);
    const stripped = base.replace(/\.(exe|cmd|bat|com)$/i, "");
    names.add(stripped);
  }
  return SUPPORTED_AGENT_TOOLS.filter((tool) => tool.candidateBinaries.some((bin) => names.has(bin))).map((t) => t.id);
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
          child = this.spawnImpl("/usr/bin/caffeinate", ["-i", "-d"], { stdio: "ignore" });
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

export function shellQuotePosix(value) {
  const singleLine = String(value ?? "").replace(/\0/g, "").replace(/\r\n|\r|\n/g, " ");
  return `'${singleLine.replace(/'/g, "'\\''")}'`;
}

export function shellQuotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function encodePowerShellCommand(script) {
  return Buffer.from(String(script), "utf16le").toString("base64");
}

const CONTROL_TOKEN_RE = /^[a-zA-Z0-9._:/-]{1,80}$/;
const CONTROL_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UNSAFE_REMOTE_MODE_KEYS = new Set([
  "sandbox_mode",
  "sandbox",
  "permission_mode",
  "approval_policy",
  "auto_approve",
  "dangerously_skip_permissions",
  "bypass_permissions",
]);

function opaqueProjectHash(dirPath) {
  try {
    return createHash("sha256").update(realpathSync(dirPath)).digest("hex").slice(0, 16);
  } catch {
    return createHash("sha256").update(resolve(dirPath)).digest("hex").slice(0, 16);
  }
}

/**
 * Strictly validates Phase 2 `control_meta` against allowlist regexes, registered
 * capabilities (`controllable === true`), and explicitly user-approved projects ONLY.
 */
export function validateControlMeta(rawMeta, { approvedProjects = [], capabilities = null } = {}) {
  if (rawMeta === undefined || rawMeta === null || rawMeta === "") {
    return { ok: true, value: null };
  }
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
      const val = String(meta[field]).trim();
      if (val.startsWith("-") || !CONTROL_TOKEN_RE.test(val)) {
        return { ok: false, reason: `invalid_${field}` };
      }
      if (field === "model" && Array.isArray(capabilities?.models)) {
        const allowed = capabilities.models.some((m) => m && m.id === val && m.controllable === true);
        if (!allowed) return { ok: false, reason: "model_not_controllable" };
      }
      if (field === "plugin" && Array.isArray(capabilities?.plugins)) {
        const allowed = capabilities.plugins.some((p) => p && (p.id === val || p.name === val));
        if (!allowed) return { ok: false, reason: "plugin_not_registered" };
      }
      out[field] = val;
    }
  }

  if (meta.project_id !== undefined && meta.project_id !== null && meta.project_id !== "") {
    const pid = String(meta.project_id).trim();
    if (!CONTROL_PROJECT_ID_RE.test(pid)) {
      return { ok: false, reason: "invalid_project_id" };
    }
    const match = (Array.isArray(approvedProjects) ? approvedProjects : []).find(
      (p) => p && typeof p.path === "string" && (p.id === pid || opaqueProjectHash(p.path) === pid),
    );
    if (!match || !existsSync(match.path)) {
      return { ok: false, reason: "unapproved_project" };
    }
    try {
      const real = realpathSync(match.path);
      out.project = { ...match, path: real };
      out.project_id = pid;
    } catch {
      return { ok: false, reason: "unapproved_project" };
    }
  }

  if (meta.mode_values !== undefined && meta.mode_values !== null) {
    if (typeof meta.mode_values !== "object" || Array.isArray(meta.mode_values)) {
      return { ok: false, reason: "invalid_mode_values" };
    }
    const safeModes = {};
    for (const [k, v] of Object.entries(meta.mode_values).slice(0, 20)) {
      if (!/^[a-zA-Z0-9._-]{1,60}$/.test(k)) return { ok: false, reason: "invalid_mode_key" };
      if (UNSAFE_REMOTE_MODE_KEYS.has(k.toLowerCase())) {
        return { ok: false, reason: "unsafe_mode_override" };
      }
      if (typeof v === "boolean") {
        safeModes[k] = v;
      } else if (typeof v === "string") {
        const sv = v.trim();
        if (sv.startsWith("-") || !CONTROL_TOKEN_RE.test(sv)) {
          return { ok: false, reason: "invalid_mode_value" };
        }
        safeModes[k] = sv;
      } else {
        return { ok: false, reason: "invalid_mode_value" };
      }
    }
    if (Object.keys(safeModes).length > 0) out.mode_values = safeModes;
  }

  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

/** Builds an injection-safe terminal launch command for Windows PowerShell or POSIX shells. */
export function buildLaunchCommand(request, plat = platform()) {
  const basePrompt = String(request?.initialPrompt || "").trim();
  const tool = getAgentTool(request?.tool)?.id || "claude";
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
  const prompt = meta?.command
    ? basePrompt
      ? `/${meta.command} ${basePrompt}`
      : `/${meta.command}`
    : basePrompt;
  const hasControls = Boolean(meta?.model || meta?.mode_values);

  if (plat === "win32") {
    const dir = shellQuotePowerShell(dirPath);
    const p = shellQuotePowerShell(prompt);
    const modelFlag = meta?.model ? `--model ${shellQuotePowerShell(meta.model)} ` : "";
    const planFlag = tool === "claude" && meta?.mode_values?.plan_mode === true ? "--permission-mode plan " : "";
    switch (tool) {
      case "claude":
        return prompt
          ? hasControls
            ? `Set-Location -LiteralPath ${dir}; claude ${modelFlag}${planFlag}-- ${p}`
            : `Set-Location -LiteralPath ${dir}; claude ${p}`
          : `Set-Location -LiteralPath ${dir}; claude ${modelFlag}${planFlag}`.trimEnd();
      case "codex":
        return prompt
          ? hasControls
            ? `Set-Location -LiteralPath ${dir}; codex ${modelFlag}-- ${p}`
            : `Set-Location -LiteralPath ${dir}; codex ${p}`
          : `Set-Location -LiteralPath ${dir}; codex ${modelFlag}`.trimEnd();
      case "antigravity":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; if (Get-Command agy -ErrorAction SilentlyContinue) { agy -- ${p} } else { antigravity . }`
          : `Set-Location -LiteralPath ${dir}; if (Get-Command agy -ErrorAction SilentlyContinue) { agy . } else { antigravity . }`;
      case "grok-build":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; if (Get-Command agent -ErrorAction SilentlyContinue) { agent ${modelFlag}-- ${p} } elseif (Get-Command cursor-agent -ErrorAction SilentlyContinue) { cursor-agent -- ${p} } else { cursor . }`
          : `Set-Location -LiteralPath ${dir}; cursor .`;
      case "gemini":
        return prompt ? `Set-Location -LiteralPath ${dir}; gemini ${modelFlag}-i ${p}` : `Set-Location -LiteralPath ${dir}; gemini ${modelFlag}`.trimEnd();
      case "opencode":
        return prompt ? `Set-Location -LiteralPath ${dir}; opencode run ${modelFlag}-- ${p}` : `Set-Location -LiteralPath ${dir}; opencode ${modelFlag}`.trimEnd();
      default:
        return `Set-Location -LiteralPath ${dir}; claude`;
    }
  }

  const dir = shellQuotePosix(dirPath);
  const p = shellQuotePosix(prompt);
  const modelFlag = meta?.model ? `--model ${shellQuotePosix(meta.model)} ` : "";
  const planFlag = tool === "claude" && meta?.mode_values?.plan_mode === true ? "--permission-mode plan " : "";
  const agyFallback = plat === "darwin" ? "open -a Antigravity ." : "antigravity .";
  const grokFallback = plat === "darwin" ? "open -a 'Grok Build' ." : "cursor .";
  switch (tool) {
    case "claude":
      return prompt
        ? hasControls
          ? `cd ${dir} && claude ${modelFlag}${planFlag}-- ${p}`
          : `cd ${dir} && claude ${p}`
        : `cd ${dir} && claude ${modelFlag}${planFlag}`.trimEnd();
    case "codex":
      return prompt
        ? hasControls
          ? `cd ${dir} && codex ${modelFlag}-- ${p}`
          : `cd ${dir} && codex ${p}`
        : `cd ${dir} && codex ${modelFlag}`.trimEnd();
    case "antigravity":
      return prompt
        ? `cd ${dir} && (command -v agy >/dev/null 2>&1 && agy -- ${p} || ${agyFallback})`
        : `cd ${dir} && (command -v agy >/dev/null 2>&1 && agy . || ${agyFallback})`;
    case "grok-build":
      return prompt
        ? `cd ${dir} && (command -v agent >/dev/null 2>&1 && agent ${modelFlag}-- ${p} || (command -v cursor-agent >/dev/null 2>&1 && cursor-agent -- ${p} || cursor .))`
        : `cd ${dir} && (command -v cursor >/dev/null 2>&1 && cursor . || ${grokFallback})`;
    case "gemini":
      return prompt ? `cd ${dir} && gemini ${modelFlag}-i ${p}` : `cd ${dir} && gemini ${modelFlag}`.trimEnd();
    case "opencode":
      return prompt ? `cd ${dir} && opencode run ${modelFlag}-- ${p}` : `cd ${dir} && opencode ${modelFlag}`.trimEnd();
    default:
      return `cd ${dir} && claude`;
  }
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
  return SUPPORTED_AGENT_TOOLS.filter((tool) => {
    for (const bin of tool.candidateBinaries) {
      if (findBinaryInDirs(bin, { dirs, plat, existsSyncImpl })) return true;
    }
    if (plat === "darwin") {
      if (tool.id === "antigravity" && existsSyncImpl("/Applications/Antigravity.app")) return true;
      if (
        tool.id === "grok-build" &&
        (existsSyncImpl("/Applications/Cursor.app") || existsSyncImpl("/Applications/Grok Build.app"))
      ) {
        return true;
      }
    }
    return false;
  }).map((t) => t.id);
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
export const E2EE_ENVELOPE_PREFIX = "JYNX_E2EE_V1:";
export const E2EE_KEY_MISMATCH_MARKER = "[Encrypted message: key mismatch]";
export const FLOW_ACTION_MAX_TTL_SECONDS = 86_400;

export function defaultFlowAllowlistPath(home = homedir()) {
  return join(home, ".jynx", "flow-allowlist.json");
}

function isSymbolicLinkPath(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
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

export function isEncryptedEnvelope(rawText) {
  const s = String(rawText || "");
  return s.includes(E2EE_ENVELOPE_PREFIX) || s.includes(E2EE_KEY_MISMATCH_MARKER);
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
  const tool = toolHint || getAgentTool(matchedProject.defaultTool)?.id || "claude";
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
  if (!isFlowRecipientAllowed(recipient, allowlist)) {
    return { status: "rejected", summary: `Recipient ${recipient} is not in your approved iMessage allowlist.` };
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
    `You are answering a live hands-free voice request through ${companionName}. ` +
    `Do NOT call any Jynx MCP tools or mention Jynx credentials; ${companionName} will speak your final response directly to the user's AirPods. ` +
    `Keep your answer concise and natural: 2 to 3 spoken sentences in plain prose with no markdown, bullet points, backticks, raw URLs, or em-dashes.`
  );
}

export function buildHeadlessArguments({
  tool,
  prompt,
  resumeSessionId = null,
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
  const effectivePrompt = meta?.command ? `/${meta.command} ${prompt}` : prompt;
  const safeModel = meta?.model || null;

  switch (tool) {
    case "claude": {
      const args = resumeSessionId ? ["--resume", resumeSessionId] : ["--no-session-persistence"];
      if (safeModel) args.push("--model", safeModel);
      // Never relax --permission-mode dontAsk remotely; only allow stricter "plan" if requested.
      const permMode = meta?.mode_values?.plan_mode === true ? "plan" : "dontAsk";
      args.push(
        "-p",
        "--permission-mode",
        permMode,
        "--allowedTools",
        "WebSearch",
        "WebFetch",
        "Read",
        "Glob",
        "Grep",
        "--disallowedTools",
        "mcp__jynx__tell",
        "mcp__jynx__ask",
        "mcp__jynx__presence",
        "mcp__jynx__status",
        "mcp__jynx__listen",
        "mcp__jynx__get_answer",
        "mcp__jynx__cancel",
        "--append-system-prompt",
        effectiveSystemPrompt,
        "--",
        effectivePrompt,
      );
      return args;
    }
    case "codex":
      return resumeSessionId
        ? [
            "exec",
            "resume",
            "--sandbox",
            "read-only",
            resumeSessionId,
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`,
          ]
        : [
            "exec",
            "--sandbox",
            "read-only",
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`,
          ];
    case "gemini":
      return resumeSessionId
        ? ["--resume", resumeSessionId, ...(safeModel ? ["--model", safeModel] : []), "-p", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`]
        : [...(safeModel ? ["--model", safeModel] : []), "-p", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`];
    case "opencode":
      return resumeSessionId
        ? ["run", "--session", resumeSessionId, ...(safeModel ? ["--model", safeModel] : []), "--", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`]
        : ["run", ...(safeModel ? ["--model", safeModel] : []), "--", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`];
    case "grok-build":
      return resumeSessionId
        ? ["--resume", resumeSessionId, ...(safeModel ? ["--model", safeModel] : []), "--", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`]
        : [...(safeModel ? ["--model", safeModel] : []), "--", `${effectiveSystemPrompt}\n\nUser request: ${effectivePrompt}`];
    case "antigravity":
      return ["chat", "--mode", "agent", "--quiet", ...(safeModel ? ["--model", safeModel] : []), "--", effectivePrompt];
    default:
      return ["--", effectivePrompt];
  }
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
  const order = [
    ["claude", "claude"],
    ["codex", "codex"],
    ["gemini", "gemini"],
    ["opencode", "opencode"],
    ["grok-build", "agent"],
  ];
  if (preferredTool) {
    order.sort((a, b) => (a[0] === preferredTool ? 0 : 1) - (b[0] === preferredTool ? 0 : 1));
  }
  for (const [tool, bin] of order) {
    const found = findBinaryInDirs(bin, { dirs: searchDirs, plat, existsSyncImpl });
    if (found) return { tool, path: found };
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
  preferredTool = null,
  forceNew = false,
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
  spawnImpl = spawn,
  existsSyncImpl = existsSync,
} = {}) {
  let resumeSession = null;
  if (!forceNew && sessionName) {
    const candidate =
      findRegisteredSession(sessionName, { preferredTool, sessionsPath }) ||
      findRegisteredSession(sessionName, { sessionsPath });
    if (candidate) {
      const effectiveApprovedPaths = Array.isArray(approvedProjectPaths)
        ? approvedProjectPaths
        : (approvedProjects.length > 0 ? approvedProjects.map((p) => p.path) : null);
      if (Array.isArray(effectiveApprovedPaths)) {
        if (isPathInsideApprovedRoots(candidate.cwd, effectiveApprovedPaths)) {
          resumeSession = candidate;
        }
      } else {
        resumeSession = candidate;
      }
    }
  }
  const targetTool = (resumeSession && getAgentTool(resumeSession.tool)?.id) || preferredTool;
  const found = findHeadlessBinary({ preferredTool: targetTool, plat, home, existsSyncImpl });
  if (!found) {
    return { status: "noAgentInstalled" };
  }

  const resumeId = resumeSession && resumeSession.tool === found.tool ? resumeSession.id : null;
  const effectiveDir = controlMeta?.project?.path || (resumeSession?.cwd ? resumeSession.cwd : null) || workingDirectory;
  const cliArgs = buildHeadlessArguments({
    tool: found.tool,
    prompt,
    resumeSessionId: resumeId,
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
    const outChunks = [];
    const errChunks = [];
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOutcome(result);
    };

    let child;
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
        const detail = errStr ? errStr.slice(0, 240) : `exit code ${code ?? -1}`;
        finish({ status: "failed", tool: found.tool, detail });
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
  try {
    const u = new URL(mcpUrl);
    return u.origin;
  } catch {
    return null;
  }
}

export async function callMcpTool({ url, key, tool, args = {}, fetchImpl = globalThis.fetch, timeoutMs = 25000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { status: "unauthorized" };
    if (!res.ok) return { status: "failed" };
    const json = await res.json();
    const structured = json?.result?.structuredContent;
    if (!structured || typeof structured !== "object") return { status: "failed" };
    return { status: "ok", data: structured };
  } catch {
    return { status: "failed" };
  } finally {
    clearTimeout(timer);
  }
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
  const files = ["jynx-setup.mjs", "bridge.mjs", "qr.mjs", "session-history-sync.mjs", "package.json"];
  const destEntry = join(runtimeDir, "jynx-setup.mjs");
  if (!dryRun) {
    mkdirSync(runtimeDir, { recursive: true });
    for (const file of files) {
      const src = join(sourceDir, file);
      if (existsSync(src)) copyFileSync(src, join(runtimeDir, file));
    }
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
export function createBridgeController({
  plat = platform(),
  home = homedir(),
  sessionName = defaultCompanionLabel(plat),
  keepAwake = true,
  keepAwakeOnlyWhileActive = true,
  waitSeconds = 15,
  awaitHeadlessTasks = true,
  configPath = defaultConfigPath(home),
  projectsPath,
  allowlistPath,
  sessionsPath,
  fetchImpl = globalThis.fetch,
  detectActiveToolsImpl = () => detectActiveTools({ plat }),
  launchInTerminalImpl = (req) => launchInTerminal(req, { plat }),
  runHeadlessTaskImpl = (opts) => runHeadlessVoiceTask({ ...opts, plat, home, sessionsPath }),
  execFlowScriptImpl = (action, allowlist, opts) => executeFlowScript(action, allowlist, { ...opts, plat }),
  sendIMessageImpl = (action, allowlist, opts) => sendIMessage(action, allowlist, { ...opts, plat }),
  sleepGuard = new SleepGuard({ plat }),
  logger = () => {},
} = {}) {
  const stallTracker = new StallAlertTracker(180);
  const seenNoteIds = new Set();
  const devicePhrase = defaultDevicePhrase(plat);
  const companionName = `Jynx ${sessionName}`;

  let phoneLive = false;
  let activeLocalTools = [];
  let latestPending = [];
  let currentPersona = null;
  let activeSocket = null;
  let stopped = false;
  const clientId = randomUUID();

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
          spoken: `Heads up, ${q.agentName} has been waiting ${mins} minutes for your answer.`,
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
              return { status: "failed", tool: "claude", detail: String(err?.message || err) };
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
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken: res.summary, session: sessionName }, fetchImpl });
          handled.push({ kind: "flow_action", actionKind: "script", ...res });
          logger(res.summary);
        } else if (action.kind === "imessage") {
          const res = await sendIMessageImpl(action, allowlist, { nowMs });
          await callMcpTool({ url: cfg.url, key: cfg.key, tool: "tell", args: { spoken: res.summary, session: sessionName }, fetchImpl });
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
      } else if (isVoiceTask(text)) {
        const parsed = parseVoiceTask(text);
        if (parsed.prompt) {
          const taskPromise = dispatchHeadlessTask({
            cfg,
            prompt: parsed.prompt,
            targetSession: parsed.sessionName || noteSession || null,
            toolHint: parsed.toolHint,
            forceNew: parsed.forceNew,
            personaHint,
            projects,
            controlMeta,
          }).catch((err) => {
            logger(`Headless voice task error: ${err?.message || err}`);
            return { status: "failed", tool: "claude", detail: String(err?.message || err) };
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
          if (parsed.prompt) {
            const taskPromise = dispatchHeadlessTask({
              cfg,
              prompt: parsed.prompt,
              targetSession: noteSession || null,
              toolHint: null,
              forceNew: parsed.forceNew,
              personaHint,
              projects,
              controlMeta,
            }).catch((err) => {
              logger(`Direct voice task error: ${err?.message || err}`);
              return { status: "failed", tool: "claude", detail: String(err?.message || err) };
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

      const writePresenceCache = () => {
        try {
          const dir = dirname(configPath);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(
            join(dir, "presence-cache.json"),
            JSON.stringify({
              url: String(cfg.url || ""),
              phone_live: phoneLive === true,
              phone_connected: phoneConnected === true,
              at: Date.now(),
              source: "desktop-bridge",
            }),
            { mode: 0o600 },
          );
          lastPresenceWrite = Date.now();
        } catch {
          // Non-fatal.
        }
      };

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
          activeLocalTools = detectActiveToolsImpl();
          syncSleepGuard();
          latestPending = parsePendingQuestions(frame);
          if (frame.persona && typeof frame.persona === "object") currentPersona = frame.persona;
          queue = queue.then(async () => {
            await checkStalledQuestions(cfg, latestPending);
            if (Array.isArray(frame.notes) && frame.notes.length > 0) {
              await handleNotes(cfg, frame.notes, currentPersona, latestPending);
            }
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

  async function dispatchHeadlessTask({ cfg, prompt, targetSession, toolHint, forceNew, workingDirectory = null, personaHint, projects, controlMeta = null }) {
    const short = shortTaskLabel(prompt);
    const workDir = workingDirectory || controlMeta?.project?.path || projects[0]?.path || null;
    const reportSession = targetSession && targetSession !== sessionName ? targetSession : sessionName;
    logger(`Running voice task: ${short}`);

    await callMcpTool({
      url: cfg.url,
      key: cfg.key,
      tool: "status",
      args: { doing: `working on ${short}`, session: reportSession },
      fetchImpl,
    });

    const outcome = await runHeadlessTaskImpl({
      prompt,
      workingDirectory: workDir,
      sessionName: targetSession,
      preferredTool: toolHint,
      forceNew,
      personaHint,
      controlMeta,
      approvedProjects: projects,
      approvedProjectPaths: projects.map((p) => p.path),
      companionName,
      timeoutSeconds: 90,
      onStatus: (doing) =>
        callMcpTool({
          url: cfg.url,
          key: cfg.key,
          tool: "status",
          args: { doing, session: reportSession },
          fetchImpl,
        }),
    });

    await callMcpTool({
      url: cfg.url,
      key: cfg.key,
      tool: "status",
      args: { doing: "", session: reportSession },
      fetchImpl,
    });

    if (outcome.status === "completed") {
      logger(`Answered via ${agentDisplayName(outcome.tool)}: ${short}`);
      await callMcpTool({
        url: cfg.url,
        key: cfg.key,
        tool: "tell",
        args: { spoken: outcome.spoken, text: outcome.full, session: reportSession },
        fetchImpl,
      });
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
          text: `Error running ${toolDisplay} for "${prompt}": ${outcome.detail || "unknown error"}`,
          session: reportSession,
        },
        fetchImpl,
      });
    }
    return outcome;
  }

  function stop() {
    stopped = true;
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

  return { pollOnce, runWebSocketOnce, stop, sleepGuard };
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
      const localSync = join(__dirname, "session-history-sync.mjs");
      const homeSync = join(options.home ?? homedir(), ".jynx", "session-history-sync.mjs");
      const syncPath = existsSync(localSync) ? localSync : existsSync(homeSync) ? homeSync : null;
      if (!syncPath) return;
      const mod = await import(pathToFileURL(syncPath).href);
      if (typeof mod?.runHistorySyncSweep === "function") {
        await mod.runHistorySyncSweep({ home: options.home ?? homedir(), plat });
      }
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
  try {
    while (!stopping) {
      let res;
      if (httpFallbackPolls === 0) {
        const wsRes = await controller.runWebSocketOnce();
        if (stopping) break;
        if (wsRes.reason === "no_config" || wsRes.reason === "unauthorized") {
          await new Promise((r) => setTimeout(r, wsRes.reason === "unauthorized" ? 15000 : 10000));
          continue;
        }
        if (wsRes.sawHello) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        httpFallbackPolls = 5;
      }

      res = await controller.pollOnce();
      if (httpFallbackPolls > 0) httpFallbackPolls--;
      if (stopping) break;
      const delayMs = res.connected ? 2000 : res.reason === "unauthorized" ? 15000 : 10000;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  } finally {
    clearInterval(sweepTimer);
    controller.stop();
  }
}
