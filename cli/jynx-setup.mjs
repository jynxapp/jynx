#!/usr/bin/env node
/**
 * getjynx (jynx-setup): one-command auto-installer connecting coding agents to Jynx.
 *
 * Defaults to zero-key OAuth 2.1 pairing against https://api.getjynx.app/mcp so you
 * never have to paste bearer keys manually. Pass --key agt_... to configure headless
 * bearer-token auth (and Claude Code voice permission hooks) instead.
 *
 * Supported tools:
 *   - claude         (Claude Code in ~/.claude.json + optional hooks in ~/.claude/settings.json)
 *   - grok-build     (Grok Build / Cursor in ~/.cursor/mcp.json; alias: cursor)
 *   - codex          (OpenAI Codex CLI in ~/.codex/config.toml)
 *   - windsurf       (Windsurf in ~/.codeium/windsurf/mcp_config.json)
 *   - vscode         (VS Code Copilot Agent Mode in User/mcp.json)
 *   - cline          (Cline VS Code extension in globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json)
 *   - roo            (Roo Code VS Code extension in globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json)
 *   - gemini         (Gemini CLI in ~/.gemini/settings.json)
 *   - antigravity    (Antigravity in ~/.gemini/config/mcp_config.json)
 *   - opencode       (OpenCode in ~/.config/opencode/opencode.json)
 *   - claude-desktop (Claude Desktop config)
 *
 * Usage:
 *   npx getjynx [--tools claude,grok-build,codex,...] [--url https://api.getjynx.app/mcp] [--key agt_...] [--preserve-existing] [--dry-run] [--uninstall]
 *   npx getjynx doctor [--ping] [--json]
 *   npx getjynx test [--message "Hello from Jynx"] [--key agt_...] [--json]
 */

import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MCP_URL = "https://api.getjynx.app/mcp";

function defaultHookSource() {
  const bundled = resolve(__dirname, "hook.mjs");
  if (existsSync(bundled)) return bundled;
  return resolve(__dirname, "..", "claude-code", "hook.mjs");
}

function defaultSkillSource() {
  const bundled = resolve(__dirname, "SKILL.md");
  if (existsSync(bundled)) return bundled;
  return resolve(__dirname, "..", "skills", "jynx-setup", "SKILL.md");
}

function defaultSidecarSource() {
  return resolve(__dirname, "jynx-antigravity-sidecar.mjs");
}

function defaultAntigravityHookSource() {
  return resolve(__dirname, "jynx-antigravity-hook.mjs");
}

/**
 * Installs or removes the native Antigravity `jynx-voice-listener` sidecar
 * (`~/.gemini/config/sidecars/jynx-voice-listener/`), its SessionStart/Stop
 * session-tracker hook (`~/.gemini/config/hooks.json`), and enables it in `~/.gemini/config/config.json`.
 * Preserves existing projectId and all unrelated user settings, hooks, and sidecars.
 */
export function installAntigravitySidecar({
  home = homedir(),
  dryRun = false,
  uninstall = false,
  nodeBin = process.execPath,
  sidecarSource,
  agHookSource,
} = {}) {
  const src = sidecarSource ?? defaultSidecarSource();
  const hookSrc = agHookSource ?? defaultAntigravityHookSource();
  if (!uninstall && !existsSync(src)) {
    throw new Error(`Antigravity sidecar script not found at ${src}`);
  }
  const configDir = join(home, ".gemini", "config");
  const sidecarDir = join(configDir, "sidecars", "jynx-voice-listener");
  const listenerDest = join(sidecarDir, "listener.mjs");
  const hookDest = join(sidecarDir, "hook.mjs");
  const manifestPath = join(sidecarDir, "sidecar.json");
  const configJsonPath = join(configDir, "config.json");
  const hooksJsonPath = join(configDir, "hooks.json");
  const files = [manifestPath, listenerDest, hookDest, hooksJsonPath, configJsonPath];

  if (!dryRun) {
    if (uninstall) {
      if (existsSync(sidecarDir)) rmSync(sidecarDir, { recursive: true, force: true });
      if (existsSync(configJsonPath)) {
        const cfg = readJsonSafe(configJsonPath);
        if (cfg.sidecars && cfg.sidecars["jynx-voice-listener"]) {
          delete cfg.sidecars["jynx-voice-listener"];
          writeJsonSafe(configJsonPath, cfg);
        }
      }
      if (existsSync(hooksJsonPath)) {
        const hooksDoc = readJsonSafe(hooksJsonPath);
        if (hooksDoc["jynx-session-tracker"]) {
          delete hooksDoc["jynx-session-tracker"];
          writeJsonSafe(hooksJsonPath, hooksDoc);
        }
      }
    } else {
      mkdirSync(sidecarDir, { recursive: true });
      copyFileSync(src, listenerDest);
      if (existsSync(hookSrc)) copyFileSync(hookSrc, hookDest);
      try {
        chmodSync(listenerDest, 0o755);
        if (existsSync(hookDest)) chmodSync(hookDest, 0o755);
      } catch {
        // Windows ignores POSIX mode bits.
      }
      const accessGrants = [
        "mcp(jynx/presence)",
        "mcp(jynx/tell)",
        "mcp(jynx/ask)",
        "mcp(jynx/get_answer)",
        "mcp(jynx/status)",
      ];
      const manifest = {
        display_name: "Jynx Voice Listener",
        description:
          "Always-on Jynx AirPods voice bridge (zero LLM tokens while idle). Routes voice requests directly into existing Antigravity conversations via agentapi send-message or starts new ones.",
        command: nodeBin,
        args: [listenerDest],
        restart_policy: "always",
        agent_permissions: {
          access_grants: accessGrants,
        },
      };
      writeJsonSafe(manifestPath, manifest);

      if (existsSync(hookDest)) {
        const hooksDoc = readJsonSafe(hooksJsonPath);
        const hookCmd = `${JSON.stringify(nodeBin)} ${JSON.stringify(hookDest)}`;
        hooksDoc["jynx-session-tracker"] = {
          enabled: true,
          SessionStart: [{ type: "command", command: hookCmd, timeout: 5 }],
          Stop: [{ type: "command", command: hookCmd, timeout: 5 }],
          PostToolUse: [
            {
              matcher: "call_mcp_tool|mcp__jynx__.*",
              hooks: [{ type: "command", command: hookCmd, timeout: 5 }],
            },
          ],
        };
        writeJsonSafe(hooksJsonPath, hooksDoc);
      }

      const cfg = readJsonSafe(configJsonPath);
      cfg.sidecars = cfg.sidecars ?? {};
      const existing = cfg.sidecars["jynx-voice-listener"] ?? {};
      const existingGrants = Array.isArray(existing.resolvedPermissions?.accessGrants)
        ? existing.resolvedPermissions.accessGrants
        : [];
      const mergedGrants = [...new Set([...existingGrants, ...accessGrants])];
      cfg.sidecars["jynx-voice-listener"] = {
        ...existing,
        enabled: true,
        projectId: existing.projectId || randomUUID(),
        resolvedPermissions: {
          ...(existing.resolvedPermissions ?? {}),
          accessGrants: mergedGrants,
        },
        schemaVersion: existing.schemaVersion ?? 1,
      };
      writeJsonSafe(configJsonPath, cfg);
    }
  }

  return { files, action: uninstall ? "removed" : "configured" };
}

export const JYNX_VOICE_RULE_BLOCK = `<!-- BEGIN JYNX VOICE RULE -->
## Jynx Voice Companion
Before asking a question, requesting approval, or finishing a long task, call \`jynx.presence\`.
If the user is Live (or away from their desk):
- Call \`jynx.status\` with a short 3 to 5 word label while working on multi-step tasks.
- Call \`jynx.ask\` followed by \`jynx.get_answer\` for decisions or approvals instead of waiting silently on screen. Keep spoken prompts to 1 to 2 natural sentences; pass code diffs or details in structured context rather than reading them aloud.
- Call \`jynx.tell\` with a brief 1 to 2 sentence spoken update when a task finishes, tests fail, or a PR is ready.
- Never read raw markdown, backticks, or full file paths aloud.
If the user is not Live (or is in Quiet mode for non-urgent updates), stay quiet and reply normally on screen.
<!-- END JYNX VOICE RULE -->`;

/** Installs or removes the jynx-setup Agent Skill across detected agent skill directories. */
export function installSkill({ home = homedir(), dryRun = false, uninstall = false, skillSource } = {}) {
  const src = skillSource ?? defaultSkillSource();
  if (!uninstall && !existsSync(src)) {
    throw new Error(`Skill file not found at ${src}`);
  }
  const roots = [join(home, ".agents", "skills")];
  const conditional = [
    [join(home, ".claude"), join(home, ".claude", "skills")],
    [join(home, ".gemini", "config"), join(home, ".gemini", "config", "skills")],
    [join(home, ".gemini"), join(home, ".gemini", "skills")],
    [join(home, ".codex"), join(home, ".codex", "skills")],
    [join(home, ".cursor"), join(home, ".cursor", "skills")],
  ];
  for (const [marker, target] of conditional) {
    if (existsSync(marker)) roots.push(target);
  }
  const files = [];
  for (const root of roots) {
    const dir = join(root, "jynx-setup");
    const dest = join(dir, "SKILL.md");
    files.push(dest);
    if (!dryRun) {
      if (uninstall) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      } else {
        mkdirSync(dir, { recursive: true });
        copyFileSync(src, dest);
      }
    }
  }
  return { files, action: uninstall ? "removed" : "installed" };
}

/** Idempotently patches or removes the Jynx Voice Rule block in a markdown instructions file. */
export function patchVoiceRuleMarkdown(existing, uninstall = false) {
  const cleaned = String(existing || "")
    .replace(/\n?<!-- BEGIN JYNX VOICE RULE -->[\s\S]*?<!-- END JYNX VOICE RULE -->\n?/g, "\n")
    .trim();
  if (uninstall) return cleaned ? `${cleaned}\n` : "";
  return cleaned ? `${cleaned}\n\n${JYNX_VOICE_RULE_BLOCK}\n` : `${JYNX_VOICE_RULE_BLOCK}\n`;
}

/** Installs or removes the proactive Jynx Voice Rule in detected global agent instruction files. */
export function installVoiceRules({ home = homedir(), dryRun = false, uninstall = false } = {}) {
  const targets = [
    [join(home, ".claude"), join(home, ".claude", "CLAUDE.md"), "md"],
    [join(home, ".codex"), join(home, ".codex", "AGENTS.md"), "md"],
    [join(home, ".gemini", "config"), join(home, ".gemini", "config", "AGENTS.md"), "md"],
    [join(home, ".gemini"), join(home, ".gemini", "GEMINI.md"), "md"],
    [join(home, ".cursor"), join(home, ".cursor", "rules", "jynx.mdc"), "mdc"],
    [join(home, "Documents", "Cline"), join(home, "Documents", "Cline", "Rules", "jynx.md"), "md"],
    [join(home, ".roo"), join(home, ".roo", "rules", "jynx.md"), "md"],
  ];
  const files = [];
  for (const [marker, path, kind] of targets) {
    if (!existsSync(marker)) continue;
    files.push(path);
    if (!dryRun) {
      if (kind === "mdc") {
        if (uninstall) {
          if (existsSync(path)) rmSync(path, { force: true });
        } else {
          mkdirSync(dirname(path), { recursive: true });
          const mdc = `---\ndescription: Use Jynx voice tools proactively when the user is Live\nalwaysApply: true\n---\n\n${JYNX_VOICE_RULE_BLOCK}\n`;
          writeFileSync(path, mdc);
        }
      } else {
        const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
        const next = patchVoiceRuleMarkdown(existing, uninstall);
        if (uninstall && !next && existsSync(path)) {
          rmSync(path, { force: true });
        } else if (!uninstall || existsSync(path)) {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, next);
        }
      }
    }
  }
  return { files, action: uninstall ? "removed" : "configured" };
}
export const SUPPORTED_TOOLS = [
  "claude",
  "grok-build",
  "codex",
  "windsurf",
  "vscode",
  "cline",
  "roo",
  "gemini",
  "antigravity",
  "opencode",
  "claude-desktop",
];

const TOOL_ALIASES = {
  cursor: "grok-build",
  grok: "grok-build",
  "claude-code": "claude",
  "vs-code": "vscode",
  "roo-code": "roo",
  "cline-vscode": "cline",
};

export function normalizeTool(name) {
  const lower = String(name || "").trim().toLowerCase();
  return TOOL_ALIASES[lower] || lower;
}

function readJsonSafe(path) {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJsonSafe(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, mode ? { mode } : undefined);
}

function vsCodeUserDir(home) {
  if (platform() === "darwin") return join(home, "Library", "Application Support", "Code", "User");
  if (platform() === "win32") return join(home, "AppData", "Roaming", "Code", "User");
  return join(home, ".config", "Code", "User");
}

function vsCodeUserMcpPath(home) {
  return join(vsCodeUserDir(home), "mcp.json");
}

function clineConfigPath(home) {
  return join(vsCodeUserDir(home), "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");
}

function rooConfigPath(home) {
  return join(vsCodeUserDir(home), "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json");
}

function claudeDesktopConfigPath(home) {
  if (platform() === "darwin") return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (platform() === "win32") return join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json");
  return join(home, ".config", "Claude", "claude_desktop_config.json");
}

/** Upserts or removes a `[mcp_servers.jynx]` section (and optional notify hook) in Codex's config.toml cleanly. */
export function patchCodexToml(existing, { url, key, hookPath = "", uninstall = false }) {
  const cleaned = existing
    .replace(/\n?# BEGIN JYNX MCP[\s\S]*?# END JYNX MCP\n?/g, "\n")
    .replace(/\n?\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/g, "")
    .trimEnd();
  if (uninstall) return cleaned ? `${cleaned}\n` : "";
  const lines = ["# BEGIN JYNX MCP"];
  if (key && hookPath) {
    lines.push(`notify = ["node", ${JSON.stringify(hookPath)}, "Notification"]`);
  }
  lines.push("[mcp_servers.jynx]", `url = ${JSON.stringify(url)}`);
  if (key) lines.push(`http_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }`);
  lines.push("# END JYNX MCP");
  const block = lines.join("\n");
  return cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
}

/** Patches Cursor / Grok Build hooks.json idempotently (preserving all non-Jynx hooks). */
export function patchCursorHooks(hooksDoc, hookPath, uninstall = false) {
  const next = structuredClone(hooksDoc ?? {});
  next.version = next.version ?? 1;
  const hooks = next.hooks ?? {};
  const isJynx = (entry) => String(entry?.command ?? "").includes("hook.mjs") && String(entry?.command ?? "").includes(".jynx");
  for (const [cursorEvent, jynxEvent] of [["stop", "Stop"], ["beforeShellExecution", "PreToolUse"]]) {
    const existing = Array.isArray(hooks[cursorEvent]) ? hooks[cursorEvent].filter((e) => !isJynx(e)) : [];
    if (!uninstall) {
      existing.push({ command: `node ${JSON.stringify(hookPath)} ${jynxEvent}` });
    }
    if (existing.length > 0) hooks[cursorEvent] = existing;
    else delete hooks[cursorEvent];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Patches Gemini CLI settings.json hooks idempotently (preserving all non-Jynx hooks). */
export function patchGeminiHooks(settings, hookPath, uninstall = false) {
  const next = structuredClone(settings ?? {});
  const hooks = next.hooks ?? {};
  const isJynxEntry = (entry) =>
    Array.isArray(entry?.hooks) &&
    entry.hooks.some((h) => String(h.command ?? "").includes("hook.mjs") && String(h.command ?? "").includes(".jynx"));
  for (const [geminiEvent, jynxEvent] of [["Notification", "Notification"], ["AfterAgent", "Stop"]]) {
    const existing = Array.isArray(hooks[geminiEvent]) ? hooks[geminiEvent].filter((e) => !isJynxEntry(e)) : [];
    if (!uninstall) {
      existing.push({ hooks: [{ type: "command", command: `node ${JSON.stringify(hookPath)} ${jynxEvent}`, timeout: 10 }] });
    }
    if (existing.length > 0) hooks[geminiEvent] = existing;
    else delete hooks[geminiEvent];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Detects which supported coding agents appear to be installed in `home`. */
export function detectTools(home = homedir()) {
  const checks = [
    ["claude", join(home, ".claude")],
    ["grok-build", join(home, ".cursor")],
    ["codex", join(home, ".codex")],
    ["windsurf", join(home, ".codeium", "windsurf")],
    ["vscode", dirname(vsCodeUserMcpPath(home))],
    ["cline", join(vsCodeUserDir(home), "globalStorage", "saoudrizwan.claude-dev")],
    ["roo", join(vsCodeUserDir(home), "globalStorage", "rooveterinaryinc.roo-cline")],
    ["gemini", join(home, ".gemini", "settings.json")],
    ["antigravity", join(home, ".gemini", "config")],
    ["opencode", join(home, ".config", "opencode")],
    ["claude-desktop", dirname(claudeDesktopConfigPath(home))],
  ];
  return checks.filter(([, p]) => existsSync(p)).map(([name]) => name);
}

/** Patches Claude Code's settings.json hooks idempotently (preserving all non-Jynx hooks). */
export function patchClaudeHooks(settings, hookPath, uninstall = false) {
  const next = structuredClone(settings ?? {});
  const hooks = next.hooks ?? {};
  const isJynxEntry = (entry) =>
    Array.isArray(entry?.hooks) &&
    entry.hooks.some((h) => String(h.command ?? "").includes("hook.mjs") && String(h.command ?? "").includes(".jynx"));

  const events = ["SessionStart", "PermissionRequest", "PreToolUse", "UserPromptSubmit", "Stop", "PreCompact", "Notification", "SessionEnd"];
  for (const event of events) {
    const existing = Array.isArray(hooks[event]) ? hooks[event].filter((e) => !isJynxEntry(e)) : [];
    if (!uninstall) {
      const cmd = `node ${JSON.stringify(hookPath)} ${event}`;
      if (event === "Stop") {
        existing.push({
          hooks: [
            { type: "command", command: cmd, timeout: 10 },
            { type: "command", command: `node ${JSON.stringify(hookPath)} Listen`, timeout: 600 },
          ],
        });
      } else {
        existing.push({
          hooks: [{ type: "command", command: cmd, timeout: event === "PermissionRequest" ? 105 : 10 }],
        });
      }
    }
    if (existing.length > 0) hooks[event] = existing;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Masks a bearer token so diagnostics never leak secrets. */
export function maskSecret(token) {
  const s = String(token || "").trim();
  if (!s) return null;
  if (s.length <= 10) return "***";
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function tryReadJson(path) {
  if (!existsSync(path)) return { exists: false, data: null, error: null };
  try {
    const raw = readFileSync(path, "utf8").trim();
    return { exists: true, data: raw ? JSON.parse(raw) : {}, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || "Invalid JSON" };
  }
}

function extractBearerFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      return v.replace(/^Bearer\s+/i, "").trim();
    }
  }
  return "";
}

function toolConfigDescriptor(tool, home) {
  switch (tool) {
    case "claude":
      return { path: join(home, ".claude.json"), section: "mcpServers", urlKeys: ["url"] };
    case "grok-build":
      return { path: join(home, ".cursor", "mcp.json"), section: "mcpServers", urlKeys: ["url"] };
    case "windsurf":
      return { path: join(home, ".codeium", "windsurf", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] };
    case "vscode":
      return { path: vsCodeUserMcpPath(home), section: "servers", urlKeys: ["url"] };
    case "cline":
      return { path: clineConfigPath(home), section: "mcpServers", urlKeys: ["url"] };
    case "roo":
      return { path: rooConfigPath(home), section: "mcpServers", urlKeys: ["url"] };
    case "gemini":
      return { path: join(home, ".gemini", "settings.json"), section: "mcpServers", urlKeys: ["httpUrl", "url"] };
    case "antigravity":
      return { path: join(home, ".gemini", "config", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] };
    case "opencode":
      return { path: join(home, ".config", "opencode", "opencode.json"), section: "mcp", urlKeys: ["url"] };
    case "claude-desktop":
      return { path: claudeDesktopConfigPath(home), section: "mcpServers", urlKeys: ["url"] };
    case "codex":
      return { path: join(home, ".codex", "config.toml"), toml: true };
    default:
      return null;
  }
}

/** Inspects a single tool's Jynx MCP configuration without modifying any files. */
export function inspectToolConfig(rawTool, home = homedir()) {
  const tool = normalizeTool(rawTool);
  const spec = toolConfigDescriptor(tool, home);
  if (!spec) throw new Error(`Unknown tool: ${rawTool}. Supported: ${SUPPORTED_TOOLS.join(", ")}`);
  const installed = detectTools(home).includes(tool);

  if (spec.toml) {
    if (!existsSync(spec.path)) {
      return { tool, installed, configured: false, auth: "none", url: null, keyHint: null, configPath: spec.path };
    }
    const raw = readFileSync(spec.path, "utf8");
    const blockMatch = raw.match(/\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/);
    if (!blockMatch) {
      return { tool, installed, configured: false, auth: "none", url: null, keyHint: null, configPath: spec.path };
    }
    const block = blockMatch[0];
    const urlMatch = block.match(/^\s*url\s*=\s*"([^"]+)"/m);
    const bearerMatch = block.match(/Authorization\s*=\s*"Bearer\s+([^"]+)"/i);
    const token = bearerMatch ? bearerMatch[1].trim() : "";
    return {
      tool,
      installed,
      configured: true,
      auth: token ? "bearer" : "oauth",
      url: urlMatch ? urlMatch[1] : null,
      keyHint: maskSecret(token),
      configPath: spec.path,
    };
  }

  const read = tryReadJson(spec.path);
  if (read.error) {
    return { tool, installed, configured: false, auth: "none", url: null, keyHint: null, configPath: spec.path, error: read.error };
  }
  const entry = read.data?.[spec.section]?.jynx;
  if (!entry || typeof entry !== "object") {
    return { tool, installed, configured: false, auth: "none", url: null, keyHint: null, configPath: spec.path };
  }
  const url = spec.urlKeys.map((k) => entry[k]).find((v) => typeof v === "string" && v.trim()) || null;
  const token = extractBearerFromHeaders(entry.headers);
  return {
    tool,
    installed,
    configured: true,
    auth: token ? "bearer" : "oauth",
    url,
    keyHint: maskSecret(token),
    configPath: spec.path,
  };
}

/** Applies configuration for a single tool inside `home`. Returns a summary object. */
export function configureTool(
  rawTool,
  { url = DEFAULT_MCP_URL, key = "", home = homedir(), dryRun = false, uninstall = false, preserveExisting = false, hookSource } = {},
) {
  const tool = normalizeTool(rawTool);
  if (!SUPPORTED_TOOLS.includes(tool)) {
    throw new Error(`Unknown tool: ${rawTool}. Supported: ${SUPPORTED_TOOLS.join(", ")}`);
  }
  if (preserveExisting && !uninstall) {
    const existing = inspectToolConfig(tool, home);
    if (existing.configured && (existing.auth === "bearer" || !key)) {
      return {
        tool,
        files: [existing.configPath],
        action: "skipped",
        reason: "already_configured",
        auth: existing.auth,
      };
    }
  }
  const mcpHeader = key ? { Authorization: `Bearer ${key}` } : null;

  switch (tool) {
    case "claude": {
      const jynxDir = join(home, ".jynx");
      const configPath = join(jynxDir, "config.json");
      const hookDest = join(jynxDir, "hook.mjs");
      const settingsPath = join(home, ".claude", "settings.json");
      const claudeJsonPath = join(home, ".claude.json");
      const src = hookSource ?? defaultHookSource();
      const files = [claudeJsonPath];

      if (!dryRun) {
        if (key || uninstall) {
          if (!uninstall && key) {
            mkdirSync(jynxDir, { recursive: true });
            writeJsonSafe(configPath, { url, key }, 0o600);
            if (existsSync(src)) copyFileSync(src, hookDest);
          }
          if (key || existsSync(settingsPath)) {
            const settings = patchClaudeHooks(readJsonSafe(settingsPath), hookDest, uninstall);
            writeJsonSafe(settingsPath, settings);
          }
        }
        const claudeJson = readJsonSafe(claudeJsonPath);
        claudeJson.mcpServers = claudeJson.mcpServers ?? {};
        if (uninstall) delete claudeJson.mcpServers.jynx;
        else claudeJson.mcpServers.jynx = mcpHeader ? { type: "http", url, headers: mcpHeader } : { type: "http", url };
        writeJsonSafe(claudeJsonPath, claudeJson);
      }
      if (key) files.unshift(configPath, settingsPath);
      return { tool, files, action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "codex": {
      const path = join(home, ".codex", "config.toml");
      const jynxDir = join(home, ".jynx");
      const hookDest = join(jynxDir, "hook.mjs");
      const src = hookSource ?? defaultHookSource();
      if (!dryRun) {
        if (!uninstall && key) {
          mkdirSync(jynxDir, { recursive: true });
          writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) copyFileSync(src, hookDest);
        }
        const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
        const next = patchCodexToml(existing, { url, key, hookPath: key ? hookDest : "", uninstall });
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, next, { mode: 0o600 });
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "grok-build": {
      const path = join(home, ".cursor", "mcp.json");
      const hooksPath = join(home, ".cursor", "hooks.json");
      const jynxDir = join(home, ".jynx");
      const hookDest = join(jynxDir, "hook.mjs");
      const src = hookSource ?? defaultHookSource();
      const files = [path];
      if (!dryRun) {
        if (!uninstall && key) {
          mkdirSync(jynxDir, { recursive: true });
          writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) copyFileSync(src, hookDest);
          writeJsonSafe(hooksPath, patchCursorHooks(readJsonSafe(hooksPath), hookDest, false));
        } else if (uninstall && existsSync(hooksPath)) {
          writeJsonSafe(hooksPath, patchCursorHooks(readJsonSafe(hooksPath), hookDest, true));
        }
        const doc = readJsonSafe(path);
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else doc.mcpServers.jynx = mcpHeader ? { url, headers: mcpHeader } : { url };
        writeJsonSafe(path, doc, 0o600);
      }
      if (key) files.push(hooksPath);
      return { tool, files, action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "windsurf": {
      const path = join(home, ".codeium", "windsurf", "mcp_config.json");
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else doc.mcpServers.jynx = mcpHeader ? { serverUrl: url, headers: mcpHeader } : { serverUrl: url };
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "vscode": {
      const path = vsCodeUserMcpPath(home);
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.servers = doc.servers ?? {};
        if (uninstall) delete doc.servers.jynx;
        else doc.servers.jynx = mcpHeader ? { type: "http", url, headers: mcpHeader } : { type: "http", url };
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "cline":
    case "roo": {
      const path = tool === "cline" ? clineConfigPath(home) : rooConfigPath(home);
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else {
          doc.mcpServers.jynx = mcpHeader
            ? { type: "streamableHttp", url, headers: mcpHeader, disabled: false }
            : { type: "streamableHttp", url, disabled: false };
        }
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "gemini": {
      const path = join(home, ".gemini", "settings.json");
      const jynxDir = join(home, ".jynx");
      const hookDest = join(jynxDir, "hook.mjs");
      const src = hookSource ?? defaultHookSource();
      if (!dryRun) {
        if (!uninstall && key) {
          mkdirSync(jynxDir, { recursive: true });
          writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) copyFileSync(src, hookDest);
        }
        let doc = readJsonSafe(path);
        if (key || uninstall) {
          doc = patchGeminiHooks(doc, hookDest, uninstall);
        }
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else doc.mcpServers.jynx = mcpHeader ? { httpUrl: url, headers: mcpHeader } : { httpUrl: url };
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "antigravity": {
      const path = join(home, ".gemini", "config", "mcp_config.json");
      const files = [path];
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else doc.mcpServers.jynx = mcpHeader ? { serverUrl: url, headers: mcpHeader } : { serverUrl: url };
        writeJsonSafe(path, doc, 0o600);
      }
      const sidecarRes = installAntigravitySidecar({ home, dryRun, uninstall });
      files.push(...sidecarRes.files);
      return { tool, files, action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "opencode": {
      const path = join(home, ".config", "opencode", "opencode.json");
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.mcp = doc.mcp ?? {};
        if (uninstall) delete doc.mcp.jynx;
        else doc.mcp.jynx = mcpHeader ? { type: "remote", url, headers: mcpHeader, enabled: true } : { type: "remote", url, enabled: true };
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    case "claude-desktop": {
      const path = claudeDesktopConfigPath(home);
      if (!dryRun) {
        const doc = readJsonSafe(path);
        doc.mcpServers = doc.mcpServers ?? {};
        if (uninstall) delete doc.mcpServers.jynx;
        else doc.mcpServers.jynx = mcpHeader ? { url, headers: mcpHeader } : { url };
        writeJsonSafe(path, doc, 0o600);
      }
      return { tool, files: [path], action: uninstall ? "removed" : "configured", auth: key ? "bearer" : "oauth" };
    }
    default:
      throw new Error(`Unknown tool: ${rawTool}. Supported: ${SUPPORTED_TOOLS.join(", ")}`);
  }
}

export function parseArgs(argv) {
  const opts = {
    command: "setup",
    tools: null,
    url: DEFAULT_MCP_URL,
    key: "",
    message: "",
    dryRun: false,
    uninstall: false,
    preserveExisting: false,
    skill: false,
    rules: false,
    sidecar: false,
    ping: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "doctor" || arg === "--doctor") opts.command = "doctor";
    else if (arg === "test" || arg === "hello") opts.command = "test";
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--preserve-existing") opts.preserveExisting = true;
    else if (arg === "--skill") opts.skill = true;
    else if (arg === "--rules" || arg === "--with-rules") opts.rules = true;
    else if (arg === "--sidecar") opts.sidecar = true;
    else if (arg === "--ping") opts.ping = true;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--tools=")) opts.tools = arg.slice(8).split(",").filter(Boolean).map(normalizeTool);
    else if (arg === "--tools" && argv[i + 1]) opts.tools = argv[++i].split(",").filter(Boolean).map(normalizeTool);
    else if (arg.startsWith("--url=")) opts.url = arg.slice(6);
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg.startsWith("--key=")) opts.key = arg.slice(6);
    else if (arg === "--key" && argv[i + 1]) opts.key = argv[++i];
    else if (arg.startsWith("--message=")) opts.message = arg.slice(10);
    else if ((arg === "--message" || arg === "-m") && argv[i + 1]) opts.message = argv[++i];
    else if (opts.command === "test" && !arg.startsWith("-") && !opts.message) opts.message = arg;
  }
  return opts;
}

/**
 * Audits Jynx configuration, hooks, sidecars, skills, rules, Mac Companion,
 * and optional live MCP connectivity without modifying any files.
 */
export async function diagnoseSetup({
  home = homedir(),
  ping = false,
  fetchImpl = globalThis.fetch,
  macAppPath = "/Applications/Jynx Mac.app",
} = {}) {
  const configPath = join(home, ".jynx", "config.json");
  const cfgRead = tryReadJson(configPath);
  const rawUrl = typeof cfgRead.data?.url === "string" ? cfgRead.data.url.trim() : "";
  const rawKey = typeof cfgRead.data?.key === "string" ? cfgRead.data.key.trim() : "";
  const config = {
    path: configPath,
    exists: cfgRead.exists,
    url: rawUrl || null,
    hasKey: Boolean(rawKey),
    keyHint: maskSecret(rawKey),
    hasE2ee: Boolean(typeof cfgRead.data?.e2eePublicKey === "string" && cfgRead.data.e2eePublicKey.trim()),
    error: cfgRead.error,
  };

  const tools = SUPPORTED_TOOLS.map((tool) => inspectToolConfig(tool, home));

  const claudeSettings = tryReadJson(join(home, ".claude", "settings.json")).data;
  const claudeHooksInstalled = Boolean(
    Array.isArray(claudeSettings?.hooks?.PermissionRequest) &&
      claudeSettings.hooks.PermissionRequest.some((entry) =>
        Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command ?? "").includes(".jynx")),
      ),
  );
  const cursorHooks = tryReadJson(join(home, ".cursor", "hooks.json")).data;
  const cursorHooksInstalled = Boolean(
    Array.isArray(cursorHooks?.hooks?.stop) &&
      cursorHooks.hooks.stop.some((entry) => String(entry?.command ?? "").includes(".jynx")),
  );
  const geminiSettings = tryReadJson(join(home, ".gemini", "settings.json")).data;
  const geminiHooksInstalled = Boolean(
    Array.isArray(geminiSettings?.hooks?.Notification) &&
      geminiSettings.hooks.Notification.some((entry) =>
        Array.isArray(entry?.hooks) && entry.hooks.some((h) => String(h?.command ?? "").includes(".jynx")),
      ),
  );
  const codexTomlPath = join(home, ".codex", "config.toml");
  const codexHooksInstalled = existsSync(codexTomlPath) && readFileSync(codexTomlPath, "utf8").includes(".jynx/hook.mjs");

  const agDir = join(home, ".gemini", "config");
  const agSidecarDir = join(agDir, "sidecars", "jynx-voice-listener");
  const agConfig = tryReadJson(join(agDir, "config.json")).data;
  const agHooks = tryReadJson(join(agDir, "hooks.json")).data;
  const antigravitySidecar = {
    installed: existsSync(join(agSidecarDir, "listener.mjs")) && existsSync(join(agSidecarDir, "sidecar.json")),
    enabled: agConfig?.sidecars?.["jynx-voice-listener"]?.enabled === true,
    sessionTrackerEnabled: agHooks?.["jynx-session-tracker"]?.enabled === true,
  };

  const skillCandidates = [
    join(home, ".agents", "skills", "jynx-setup", "SKILL.md"),
    join(home, ".claude", "skills", "jynx-setup", "SKILL.md"),
    join(home, ".gemini", "config", "skills", "jynx-setup", "SKILL.md"),
    join(home, ".gemini", "skills", "jynx-setup", "SKILL.md"),
    join(home, ".codex", "skills", "jynx-setup", "SKILL.md"),
    join(home, ".cursor", "skills", "jynx-setup", "SKILL.md"),
  ];
  const skills = skillCandidates.filter((p) => existsSync(p));

  const ruleCandidates = [
    join(home, ".claude", "CLAUDE.md"),
    join(home, ".codex", "AGENTS.md"),
    join(home, ".gemini", "config", "AGENTS.md"),
    join(home, ".gemini", "GEMINI.md"),
    join(home, ".cursor", "rules", "jynx.mdc"),
    join(home, "Documents", "Cline", "Rules", "jynx.md"),
    join(home, ".roo", "rules", "jynx.md"),
  ];
  const voiceRules = ruleCandidates.filter((p) => existsSync(p) && readFileSync(p, "utf8").includes("BEGIN JYNX VOICE RULE"));

  const macApp = { path: macAppPath, installed: existsSync(macAppPath) };

  let pingResult = null;
  if (ping) {
    if (!rawUrl || !rawKey) {
      pingResult = {
        attempted: false,
        ok: false,
        error: "No bearer key in ~/.jynx/config.json (OAuth-only tools authenticate inside each client).",
      };
    } else {
      const started = Date.now();
      try {
        const res = await fetchImpl(rawUrl, {
          method: "POST",
          headers: { Authorization: `Bearer ${rawKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "presence", arguments: {} } }),
          signal: AbortSignal.timeout(4_000),
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) {
          pingResult = { attempted: true, ok: false, status: res.status, latencyMs, error: `MCP HTTP ${res.status}` };
        } else {
          const body = await res.json();
          const sc = body?.result?.structuredContent ?? {};
          const errMsg = body?.error?.message || (body?.result?.isError ? "MCP tool error" : null);
          pingResult = {
            attempted: true,
            ok: !errMsg,
            status: res.status,
            latencyMs,
            phoneConnected: Boolean(sc.phone_connected),
            phoneLive: Boolean(sc.phone_live),
            ...(errMsg ? { error: errMsg } : {}),
          };
        }
      } catch (err) {
        pingResult = {
          attempted: true,
          ok: false,
          latencyMs: Date.now() - started,
          error: err?.message || "MCP ping failed",
        };
      }
    }
  }

  const recommendations = [];
  const unconfigured = tools.filter((t) => t.installed && !t.configured).map((t) => t.tool);
  if (unconfigured.length > 0) {
    recommendations.push(`Configure detected but unlinked tools: npx getjynx --tools ${unconfigured.join(",")} --preserve-existing`);
  }
  const claudeTool = tools.find((t) => t.tool === "claude");
  if (claudeTool?.installed && !claudeHooksInstalled) {
    recommendations.push("Install Claude Code AirPods permission hooks: npx -y jynx-claude-code");
  }
  const agTool = tools.find((t) => t.tool === "antigravity");
  if (agTool?.installed && (!antigravitySidecar.installed || !antigravitySidecar.enabled)) {
    recommendations.push("Install/enable the Antigravity Voice Listener sidecar: npx getjynx --sidecar");
  }
  if (tools.some((t) => t.installed) && voiceRules.length === 0) {
    recommendations.push("Add proactive Jynx voice rules: npx getjynx --with-rules");
  }
  if (platform() === "darwin" && !macApp.installed) {
    recommendations.push("Install Jynx Mac Companion for keep-awake and session resume: curl -fsSL https://getjynx.app/install-mac.sh | sh");
  }

  return {
    config,
    tools,
    hooks: {
      claude: claudeHooksInstalled,
      "grok-build": cursorHooksInstalled,
      gemini: geminiHooksInstalled,
      codex: codexHooksInstalled,
    },
    antigravitySidecar,
    skills,
    voiceRules,
    macApp,
    ping: pingResult,
    recommendations,
  };
}

/** Formats a `diagnoseSetup` report as clean, terminal-friendly text without em-dashes. */
export function formatDoctorReport(report) {
  const lines = ["Jynx Doctor", ""];
  lines.push(
    `Shared config (${report.config.path}): ${
      report.config.exists
        ? report.config.error
          ? `invalid (${report.config.error})`
          : `ok (url=${report.config.url || "unset"}, key=${report.config.keyHint || "none"}, e2ee=${report.config.hasE2ee ? "on" : "off"})`
        : "not created (ok when using per-client OAuth 2.1)"
    }`,
  );
  lines.push("");
  lines.push("Detected & Supported Clients:");
  for (const t of report.tools) {
    if (!t.installed && !t.configured) continue;
    const status = t.configured ? `configured (${t.auth}${t.keyHint ? `, ${t.keyHint}` : ""})` : "installed, not configured";
    const errPart = t.error ? ` [error: ${t.error}]` : "";
    lines.push(`  - ${t.tool}: ${status}${errPart} (${t.configPath})`);
  }
  if (report.tools.every((t) => !t.installed && !t.configured)) {
    lines.push("  (none detected)");
  }
  lines.push("");
  lines.push(
    `Hooks: claude=${report.hooks.claude ? "on" : "off"}, grok-build=${report.hooks["grok-build"] ? "on" : "off"}, gemini=${report.hooks.gemini ? "on" : "off"}, codex=${report.hooks.codex ? "on" : "off"}`,
  );
  lines.push(
    `Antigravity sidecar: installed=${report.antigravitySidecar.installed ? "yes" : "no"}, enabled=${report.antigravitySidecar.enabled ? "yes" : "no"}, session-tracker=${report.antigravitySidecar.sessionTrackerEnabled ? "yes" : "no"}`,
  );
  lines.push(`Skills installed: ${report.skills.length} | Voice rules installed: ${report.voiceRules.length}`);
  lines.push(`Jynx Mac Companion: ${report.macApp.installed ? "installed" : "not installed"} (${report.macApp.path})`);
  if (report.ping) {
    if (!report.ping.attempted) {
      lines.push(`Live MCP ping: skipped (${report.ping.error})`);
    } else if (report.ping.ok) {
      lines.push(
        `Live MCP ping: ok (${report.ping.latencyMs}ms, phone_connected=${report.ping.phoneConnected}, phone_live=${report.ping.phoneLive})`,
      );
    } else {
      lines.push(`Live MCP ping: failed (${report.ping.error})`);
    }
  }
  if (report.recommendations.length > 0) {
    lines.push("");
    lines.push("Recommended Next Steps:");
    for (const rec of report.recommendations) lines.push(`  * ${rec}`);
  }
  return lines.join("\n");
}

/** Writes ~/.jynx/config.json with strict 0600 permissions so Jynx Mac Companion & hooks pair cleanly. */
export function writeJynxConfig({ url = DEFAULT_MCP_URL, key = "", home = homedir(), dryRun = false } = {}) {
  if (!key) return null;
  const jynxDir = join(home, ".jynx");
  const configPath = join(jynxDir, "config.json");
  if (!dryRun) {
    mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
    writeJsonSafe(configPath, { url, key }, 0o600);
  }
  return configPath;
}

const DEFAULT_TEST_GREETING = "Jynx is all set up and ready to talk to you.";

/**
 * Resolves a bearer key + MCP URL from explicit flags, ~/.jynx/config.json, or
 * a paired agent config, then checks presence and sends a brief spoken test greeting
 * via MCP `tell` so users hear Jynx immediately even before restarting their IDE.
 */
export async function sendTestGreeting({
  home = homedir(),
  url = "",
  key = "",
  message = DEFAULT_TEST_GREETING,
  fetchImpl = globalThis.fetch,
} = {}) {
  const spoken = (message || DEFAULT_TEST_GREETING).trim() || DEFAULT_TEST_GREETING;
  let targetUrl = (url || "").trim();
  let targetKey = (key || "").trim();
  let source = targetKey ? "flag" : "";

  if (!targetKey) {
    const cfg = tryReadJson(join(home, ".jynx", "config.json")).data;
    if (typeof cfg?.key === "string" && cfg.key.trim()) {
      targetKey = cfg.key.trim();
      if (!targetUrl && typeof cfg?.url === "string" && cfg.url.trim()) targetUrl = cfg.url.trim();
      source = "~/.jynx/config.json";
    }
  }
  if (!targetKey) {
    // Fallback: inspect common JSON MCP configs for an existing Jynx bearer token.
    const candidates = [
      { path: join(home, ".claude.json"), label: "~/.claude.json" },
      { path: join(home, ".gemini", "config", "mcp_config.json"), label: "~/.gemini/config/mcp_config.json" },
      { path: join(home, ".cursor", "mcp.json"), label: "~/.cursor/mcp.json" },
    ];
    for (const c of candidates) {
      const data = tryReadJson(c.path).data;
      const entry = data?.mcpServers?.jynx;
      const auth = String(entry?.headers?.Authorization ?? entry?.headers?.authorization ?? "");
      if (auth.startsWith("Bearer ") && auth.slice(7).trim()) {
        targetKey = auth.slice(7).trim();
        if (!targetUrl && typeof (entry?.url || entry?.serverUrl) === "string") {
          targetUrl = String(entry.url || entry.serverUrl).trim();
        }
        source = c.label;
        break;
      }
    }
  }
  if (!targetUrl) targetUrl = DEFAULT_MCP_URL;

  if (!targetKey) {
    return {
      ok: false,
      url: targetUrl,
      spoken,
      error: "No bearer key found in ~/.jynx/config.json or paired client configs. Pass --key <agent_key> or test inside an OAuth-paired agent after restarting it.",
    };
  }

  const started = Date.now();
  let phoneConnected = false;
  let phoneLive = false;
  try {
    const presRes = await fetchImpl(targetUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${targetKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "presence", arguments: {} } }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!presRes.ok) {
      return { ok: false, url: targetUrl, source, status: presRes.status, latencyMs: Date.now() - started, spoken, error: `MCP HTTP ${presRes.status}` };
    }
    const presBody = await presRes.json();
    if (presBody?.error?.message) {
      return { ok: false, url: targetUrl, source, latencyMs: Date.now() - started, spoken, error: presBody.error.message };
    }
    const psc = presBody?.result?.structuredContent ?? {};
    phoneConnected = Boolean(psc.phone_connected);
    phoneLive = Boolean(psc.phone_live);

    const tellRes = await fetchImpl(targetUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${targetKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tell", arguments: { spoken, session: "Jynx Setup" } },
      }),
      signal: AbortSignal.timeout(8_000),
    });
    const latencyMs = Date.now() - started;
    if (!tellRes.ok) {
      return { ok: false, url: targetUrl, source, status: tellRes.status, latencyMs, phoneConnected, phoneLive, spoken, error: `MCP tell HTTP ${tellRes.status}` };
    }
    const tellBody = await tellRes.json();
    const errMsg = tellBody?.error?.message || (tellBody?.result?.isError ? "MCP tell error" : null);
    if (errMsg) {
      return { ok: false, url: targetUrl, source, latencyMs, phoneConnected, phoneLive, spoken, error: errMsg };
    }
    const tsc = tellBody?.result?.structuredContent ?? {};
    return {
      ok: true,
      url: targetUrl,
      source,
      latencyMs,
      phoneConnected,
      phoneLive,
      spoken,
      messageId: tsc.id ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      url: targetUrl,
      source,
      latencyMs: Date.now() - started,
      spoken,
      error: err?.message || "MCP voice test failed",
    };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      `getjynx: connect your coding agents to Jynx in one command\n\n` +
        `Usage:\n` +
        `  npx getjynx [options]\n` +
        `  npx getjynx doctor [--ping] [--json]\n` +
        `  npx getjynx test [--message <text>] [--key <agent_key>] [--json]\n\n` +
        `Options:\n` +
        `  --tools <list>       Subset of: ${SUPPORTED_TOOLS.join(", ")} (default: auto-detect)\n` +
        `  --url <mcp_url>      MCP endpoint (default: ${DEFAULT_MCP_URL})\n` +
        `  --key <agent_key>    Optional bearer key (omit to use OAuth 2.1 pairing)\n` +
        `  --preserve-existing  Skip tools that already have a configured Jynx entry\n` +
        `  --skill              Install the jynx-setup Agent Skill across detected agents\n` +
        `  --with-rules         Also add global "talk via Jynx when Live" rules to detected agents\n` +
        `  --sidecar            Install/enable the Antigravity Jynx Voice Listener sidecar\n` +
        `  --dry-run            Preview changes without writing files\n` +
        `  --uninstall          Remove Jynx from selected tools\n` +
        `  --ping               (doctor) Test live MCP presence and round-trip latency\n` +
        `  --message <text>     (test) Custom spoken test greeting to send to your AirPods\n` +
        `  --json               (doctor/test) Output machine-readable JSON\n`,
    );
    return;
  }

  if (opts.command === "doctor") {
    const report = await diagnoseSetup({ ping: opts.ping });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDoctorReport(report));
    return;
  }

  if (opts.command === "test") {
    const result = await sendTestGreeting({
      url: opts.url === DEFAULT_MCP_URL ? "" : opts.url,
      key: opts.key,
      message: opts.message || undefined,
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      if (result.phoneLive) {
        console.log(`  ok  Jynx voice check spoken in your AirPods (${result.latencyMs}ms): "${result.spoken}"`);
      } else {
        console.log(`  ok  Jynx relay connected (${result.latencyMs}ms) and queued: "${result.spoken}"`);
        console.log(`      Pop in your AirPods and tap Go live in the Jynx iPhone app to hear it.`);
      }
    } else {
      console.error(`  err Jynx voice check failed: ${result.error}`);
      process.exitCode = 1;
    }
    return;
  }

  if ((opts.skill || opts.sidecar || opts.rules) && !opts.tools && !opts.key && !opts.uninstall && !opts.preserveExisting) {
    if (opts.skill) {
      const skillRes = installSkill({ dryRun: opts.dryRun, uninstall: opts.uninstall });
      const tag = opts.dryRun ? `[dry-run] would ${opts.uninstall ? "remove" : "install"}` : skillRes.action;
      for (const file of skillRes.files) console.log(`  ok  skill: ${tag} (${file})`);
    }
    if (opts.rules) {
      const ruleRes = installVoiceRules({ dryRun: opts.dryRun, uninstall: opts.uninstall });
      const tag = opts.dryRun ? `[dry-run] would ${opts.uninstall ? "remove" : "configure"}` : ruleRes.action;
      for (const file of ruleRes.files) console.log(`  ok  rule: ${tag} (${file})`);
    }
    if (opts.sidecar || (opts.skill && existsSync(join(homedir(), ".gemini", "config")))) {
      const sidecarRes = installAntigravitySidecar({ dryRun: opts.dryRun, uninstall: opts.uninstall });
      const tag = opts.dryRun ? `[dry-run] would ${opts.uninstall ? "remove" : "configure"}` : sidecarRes.action;
      console.log(`  ok  antigravity-sidecar: ${tag} (${sidecarRes.files.join(", ")})`);
    }
    return;
  }

  if (opts.key && !opts.uninstall) {
    const cfg = writeJynxConfig({ url: opts.url, key: opts.key, dryRun: opts.dryRun });
    if (cfg) console.log(`  ok  jynx: ${opts.dryRun ? "[dry-run] would write" : "saved"} (${cfg})`);
  }

  const tools = opts.tools?.length ? [...new Set(opts.tools)] : detectTools();
  if (tools.length === 0) {
    console.log(`No supported coding agents auto-detected on this machine.`);
    console.log(`Pass --tools=${SUPPORTED_TOOLS.join(",")} to configure specific clients.`);
  } else {
    console.log(`Jynx setup (${opts.key ? "bearer key" : "OAuth 2.1"} -> ${opts.url})\n`);
    for (const tool of tools) {
      const res = configureTool(tool, {
        url: opts.url,
        key: opts.key,
        dryRun: opts.dryRun,
        uninstall: opts.uninstall,
        preserveExisting: opts.preserveExisting,
      });
      if (res.action === "skipped") {
        console.log(`  skip ${res.tool}: already configured (${res.auth}, preserved)`);
      } else {
        const verb = res.action === "configured" ? "configure" : "remove";
        const tag = opts.dryRun ? `[dry-run] would ${verb}` : res.action;
        console.log(`  ok  ${res.tool}: ${tag} (${res.files.join(", ")})`);
      }
    }
  }

  if (opts.skill) {
    const skillRes = installSkill({ dryRun: opts.dryRun, uninstall: opts.uninstall });
    const verb = opts.uninstall ? "remove" : "install";
    const tag = opts.dryRun ? `[dry-run] would ${verb}` : skillRes.action;
    for (const file of skillRes.files) console.log(`  ok  skill: ${tag} (${file})`);
  }

  if (opts.rules) {
    const ruleRes = installVoiceRules({ dryRun: opts.dryRun, uninstall: opts.uninstall });
    const verb = opts.uninstall ? "remove" : "configure";
    const tag = opts.dryRun ? `[dry-run] would ${verb}` : ruleRes.action;
    for (const file of ruleRes.files) console.log(`  ok  rule: ${tag} (${file})`);
  }

  if (!opts.uninstall && !opts.dryRun && !opts.key && tools.length > 0) {
    console.log(`\nNext step: open your agent (e.g. type /mcp in Claude Code) and enter the 8-letter pairing code from the Jynx iOS app.`);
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
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
