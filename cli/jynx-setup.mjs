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
 *   - gemini         (Gemini CLI in ~/.gemini/settings.json)
 *   - antigravity    (Antigravity in ~/.gemini/config/mcp_config.json)
 *   - opencode       (OpenCode in ~/.config/opencode/opencode.json)
 *   - claude-desktop (Claude Desktop config)
 *
 * Usage:
 *   npx getjynx [--tools claude,grok-build,codex,...] [--url https://api.getjynx.app/mcp] [--key agt_...] [--dry-run] [--uninstall]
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

function vsCodeUserMcpPath(home) {
  if (platform() === "darwin") return join(home, "Library", "Application Support", "Code", "User", "mcp.json");
  if (platform() === "win32") return join(home, "AppData", "Roaming", "Code", "User", "mcp.json");
  return join(home, ".config", "Code", "User", "mcp.json");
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

/** Applies configuration for a single tool inside `home`. Returns a summary object. */
export function configureTool(rawTool, { url = DEFAULT_MCP_URL, key = "", home = homedir(), dryRun = false, uninstall = false, hookSource } = {}) {
  const tool = normalizeTool(rawTool);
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
  const opts = { tools: null, url: DEFAULT_MCP_URL, key: "", dryRun: false, uninstall: false, skill: false, rules: false, sidecar: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--skill") opts.skill = true;
    else if (arg === "--rules" || arg === "--with-rules") opts.rules = true;
    else if (arg === "--sidecar") opts.sidecar = true;
    else if (arg.startsWith("--tools=")) opts.tools = arg.slice(8).split(",").filter(Boolean).map(normalizeTool);
    else if (arg === "--tools" && argv[i + 1]) opts.tools = argv[++i].split(",").filter(Boolean).map(normalizeTool);
    else if (arg.startsWith("--url=")) opts.url = arg.slice(6);
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg.startsWith("--key=")) opts.key = arg.slice(6);
    else if (arg === "--key" && argv[i + 1]) opts.key = argv[++i];
  }
  return opts;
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

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      `getjynx: connect your coding agents to Jynx in one command\n\n` +
        `Usage:\n` +
        `  npx getjynx [options]\n\n` +
        `Options:\n` +
        `  --tools <list>      Subset of: ${SUPPORTED_TOOLS.join(", ")} (default: auto-detect)\n` +
        `  --url <mcp_url>     MCP endpoint (default: ${DEFAULT_MCP_URL})\n` +
        `  --key <agent_key>   Optional bearer key (omit to use OAuth 2.1 pairing)\n` +
        `  --skill             Install the jynx-setup Agent Skill across detected agents\n` +
        `  --with-rules        Also add global "talk via Jynx when Live" rules to detected agents\n` +
        `  --sidecar           Install/enable the Antigravity Jynx Voice Listener sidecar\n` +
        `  --dry-run           Preview changes without writing files\n` +
        `  --uninstall         Remove Jynx from selected tools\n`,
    );
    return;
  }

  if ((opts.skill || opts.sidecar) && !opts.tools && !opts.key) {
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
    if (opts.sidecar || existsSync(join(homedir(), ".gemini", "config"))) {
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
      const res = configureTool(tool, { url: opts.url, key: opts.key, dryRun: opts.dryRun, uninstall: opts.uninstall });
      const verb = res.action === "configured" ? "configure" : "remove";
      const tag = opts.dryRun ? `[dry-run] would ${verb}` : res.action;
      console.log(`  ok  ${res.tool}: ${tag} (${res.files.join(", ")})`);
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
