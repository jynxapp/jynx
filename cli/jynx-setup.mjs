#!/usr/bin/env node
/**
 * getjynx (jynx-setup): one-command auto-installer connecting coding agents to Jynx.
 *
 * Defaults to zero-key OAuth 2.1 pairing against https://api.getjynx.app/mcp so you
 * never have to paste bearer keys manually. Pass --pair <setup_token> or --key agt_...
 * to configure per-harness bearer-token auth and voice permission hooks instead.
 *
 * Supported tools (driven by cli/harnesses.json):
 *   - claude         (Claude Code in ~/.claude.json + optional hooks in ~/.claude/settings.json)
 *   - antigravity    (Antigravity in ~/.gemini/config/mcp_config.json + sidecar/hooks)
 *   - codex          (Codex in ~/.codex/config.toml + optional notify hook)
 *   - grok-build     (Grok Build in ~/.cursor/mcp.json + optional hooks; aliases: cursor, grok)
 *   - gemini         (Gemini CLI in ~/.gemini/settings.json + optional hooks)
 *   - opencode       (OpenCode in ~/.config/opencode/opencode.json)
 *   - windsurf       (Windsurf in ~/.codeium/windsurf/mcp_config.json)
 *   - vscode         (VS Code Copilot Agent Mode in User/mcp.json)
 *   - cline          (Cline VS Code extension in globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json)
 *   - roo            (Roo Code VS Code extension in globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json)
 *   - claude-desktop (Claude Desktop config)
 *
 * Usage:
 *   npx getjynx [--pair jynx_setup_...] [--tools claude,grok-build,codex,...] [--url https://api.getjynx.app/mcp] [--key agt_...] [--preserve-existing] [--dry-run] [--uninstall]
 *   npx getjynx doctor [--ping] [--json]
 *   npx getjynx test [--message "Hello from Jynx"] [--key agt_...] [--json]
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, platform } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageCoreModules } from "./core/fs-atomic.mjs";
import {
  claudeDesktopDir,
  expandHarnessPath,
  getHarnessMcpConfigSpec,
  resolvePrincipalKey,
  vsCodeUserDir,
} from "./core/paths.mjs";
import { apiOriginFromMcpUrl } from "./core/transport.mjs";
import {
  canonicalHarnessId,
  getHarnessDisplayName,
  HARNESS_IDS,
  HARNESSES,
  NATIVE_HOOK_HARNESS_IDS,
  resolveDefaultHarness,
} from "./harnesses/registry.mjs";
import { encodeQrMatrix, renderQrUnicode } from "./qr.mjs";
import {
  atomicWriteFileSync,
  atomicWriteJsonSync,
  harnessKeysPath,
  readHarnessKeys,
  readPrincipalKey,
  writeHarnessKey,
  writePrincipalKey,
} from "./session-history-sync.mjs";
import {
  addApprovedProject,
  agentDisplayName,
  defaultCompanionLabel,
  detectInstalledTools,
  installBridgeService,
  isBridgeServiceInstalled,
  loadApprovedProjects,
  removeApprovedProject,
  runBridgeLoop,
} from "./bridge.mjs";
import { collectUsageAnalytics, formatUsageStatsReport } from "./usage-analytics.mjs";

export { encodeQrMatrix, renderQrUnicode };

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MCP_URL = "https://api.getjynx.app/mcp";

function defaultHookSource() {
  return resolve(__dirname, "hook.mjs");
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

function defaultSyncSource() {
  return resolve(__dirname, "session-history-sync.mjs");
}

/**
 * Installs or removes ~/.jynx/session-history-sync.mjs and persists process.execPath
 * to ~/.jynx/node-path (used by Jynx Mac Companion for background sweeps).
 */
export function installSyncRuntime({
  home = homedir(),
  dryRun = false,
  uninstall = false,
  syncSource,
  nodeBin = process.execPath,
} = {}) {
  const jynxDir = join(home, ".jynx");
  const syncDest = join(jynxDir, "session-history-sync.mjs");
  const nodePathFile = join(jynxDir, "node-path");
  const hkPath = harnessKeysPath(home);
  const src = syncSource ?? defaultSyncSource();

  if (!dryRun) {
    if (uninstall) {
      for (const p of [
        syncDest,
        nodePathFile,
        hkPath,
        join(jynxDir, "harnesses.json"),
        join(jynxDir, "core"),
        join(jynxDir, "harnesses"),
      ]) {
        try {
          if (existsSync(p) && !lstatSync(p).isSymbolicLink()) rmSync(p, { recursive: true, force: true });
        } catch {
          // Ignore.
        }
      }
    } else {
      mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(jynxDir, 0o700);
      } catch {
        // Ignore on Windows.
      }
      stageCoreModules(jynxDir, __dirname);
      if (existsSync(src)) {
        const content = readFileSync(src);
        atomicWriteFileSync(syncDest, content, 0o755);
      }
      if (nodeBin) {
        atomicWriteFileSync(nodePathFile, `${String(nodeBin).trim()}\n`, 0o600);
      }
    }
  }

  return {
    files: [syncDest, nodePathFile],
    action: uninstall ? "removed" : "installed",
  };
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
  const guardHookDest = join(sidecarDir, "guard-hook.mjs");
  const manifestPath = join(sidecarDir, "sidecar.json");
  const configJsonPath = join(configDir, "config.json");
  const hooksJsonPath = join(configDir, "hooks.json");
  const files = [manifestPath, listenerDest, hookDest, guardHookDest, hooksJsonPath, configJsonPath];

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
      stageCoreModules(sidecarDir, __dirname);
      copyFileSync(src, listenerDest);
      if (existsSync(hookSrc)) copyFileSync(hookSrc, hookDest);
      const guardSrc = defaultHookSource();
      if (existsSync(guardSrc)) copyFileSync(guardSrc, guardHookDest);
      try {
        chmodSync(listenerDest, 0o755);
        if (existsSync(hookDest)) chmodSync(hookDest, 0o755);
        if (existsSync(guardHookDest)) chmodSync(guardHookDest, 0o755);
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
        const guardBase = existsSync(guardHookDest) ? `${JSON.stringify(nodeBin)} ${JSON.stringify(guardHookDest)} --harness antigravity` : "";
        hooksDoc["jynx-session-tracker"] = {
          enabled: true,
          SessionStart: [{ type: "command", command: hookCmd, timeout: 5 }],
          ...(guardBase
            ? {
                PreInvocation: [{ type: "command", command: `${guardBase} AntigravityPreInvocation`, timeout: 5 }],
                PreToolUse: [
                  {
                    matcher: "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file",
                    hooks: [{ type: "command", command: `${guardBase} AntigravityPreTool`, timeout: 105 }],
                  },
                  {
                    matcher: "run_command|update_focus|update_steps|read_file|search_web|invoke_subagent|grep_search|find_by_name|run_workflow",
                    hooks: [{ type: "command", command: `${guardBase} AntigravityPreTool`, timeout: 5 }],
                  },
                  {
                    matcher: "ask_question",
                    hooks: [{ type: "command", command: `${guardBase} AntigravityAskQuestion`, timeout: 105 }],
                  },
                ],
              }
            : {}),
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
      installSyncRuntime({ home, dryRun, uninstall: false, nodeBin });
    }
  }

  return { files, action: uninstall ? "removed" : "configured" };
}

export const JYNX_VOICE_RULE_BLOCK = `<!-- BEGIN JYNX VOICE RULE -->
## Jynx Voice Companion
Before asking a question, requesting approval, or finishing a long task, call \`jynx.presence\`.
- Whenever Jynx is reachable (the user is Live, their phone is connected, or their Desktop Companion is active, whether at their desk or away), NEVER open an IDE-only option-picker modal (such as \`ask_question\`, \`AskUserQuestion\`, \`ask_user\`, \`request_user_input\`, or \`ask_followup_question\`). Instead, send the question and its options directly to \`jynx.ask\` (passing \`choices\`, \`recommend\`, \`choice_aliases\`, \`acks\`, \`reprompt\`, \`terms\`, \`skip_intro: true\` when \`spoken\` introduces itself, and \`listen_seconds\`/\`pause_seconds\` sized to the question) followed by \`jynx.get_answer\` so the user can choose from either their phone or their desk.
If the user is Live (or away from their desk):
- Always pass a short, speakable 2 to 4 word plain-English \`session\` name (e.g. \`"Keep calls alive"\`, \`"Auth login fix"\`) on every Jynx call instead of raw PR titles, issue IDs, or repo slugs.
- Call \`jynx.status\` with a short 3 to 5 word label (plus optional \`progress\` 0..1 and \`step\` like \`"Step 2 of 4"\`) only on meaningful phase changes or milestones (for example researching, editing files, running tests, building, or deploying), roughly every 10 to 20 seconds on longer tasks. Never spam rapid intermediate file reads or trivial steps. Status updates stay visual-only on the user's phone and Lock Screen by default without interrupting.
- Craft \`spoken\` like a sharp teammate talking to the user while walking: 1 to 2 concise, natural plain-English sentences that go straight into the substance with zero filler openers (never start with \`"Heads up!"\`, \`"Quick update!"\`, or \`"Good news!"\`). Always include brief natural plain-English context for what the update is about (for example \`"Your pull request for changing user names is merged."\`) instead of vague summaries or reading raw branch names or long automation titles verbatim. NEVER put branch names, raw automation titles, PR/issue numbers, commit SHAs, UUIDs, filenames/extensions, package versions, URLs, API paths, commands, markdown, or code symbols in \`spoken\`; put all technical details in \`text\` (or \`context\`) for the screen, and optional 2 to 4 sentence spoken deep-dives in \`spoken_details\` for when the user says "tell me more".
- Call \`jynx.tell\` with a brief 1 to 2 sentence spoken update (optional \`tone\`: \`"celebrate"\`, \`"heads_up"\`, or \`"blocked"\`, plus \`expect_reply: true\` when inviting a response or \`false\` for fire-and-forget) when a task finishes, tests fail, or a PR is ready.
- If this client connects over MCP without local Jynx hooks (such as Windsurf, Claude Desktop, or OAuth-only sessions), call \`jynx.register_capabilities\` once per session and \`jynx.sync_history\` after key turns so your mobile thread stays in sync.
If the user is not Live (or is in Quiet mode for non-urgent updates), keep routine spoken updates quiet and reply normally on screen while still routing interactive option selections through \`jynx.ask\` whenever their phone or Desktop Companion is connected.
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
export const SUPPORTED_TOOLS = [...HARNESS_IDS];

export function normalizeTool(name) {
  const lower = String(name || "").trim().toLowerCase();
  if (!lower) return "";
  return canonicalHarnessId(lower) || lower;
}

function readJsonSafe(path) {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJsonSafe(path, data, mode) {
  atomicWriteJsonSync(path, data, mode ?? 0o600);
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
  return join(claudeDesktopDir(home), "claude_desktop_config.json");
}

/** Upserts or removes a `[mcp_servers.jynx]` section (and optional top-level notify hook) in Codex's config.toml cleanly. */
export function patchCodexToml(existing, { url, key, hookPath = "", uninstall = false }) {
  const cleaned = existing
    .replace(/\n?# BEGIN JYNX NOTIFY[\s\S]*?# END JYNX NOTIFY\n?/g, "\n")
    .replace(/\n?# BEGIN JYNX MCP[\s\S]*?# END JYNX MCP\n?/g, "\n")
    .replace(/\n?\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/g, "")
    .trim();
  if (uninstall) return cleaned ? `${cleaned}\n` : "";

  const mcpLines = ["# BEGIN JYNX MCP", "[mcp_servers.jynx]", `url = ${JSON.stringify(url)}`];
  if (key) mcpLines.push(`http_headers = { Authorization = ${JSON.stringify(`Bearer ${key}`)} }`);
  mcpLines.push("# END JYNX MCP");
  const mcpBlock = mcpLines.join("\n");

  // In TOML, `notify` is a top-level key and MUST appear before any `[table]` header.
  let body = cleaned;
  if (key && hookPath) {
    const firstTableIdx = body.search(/^\s*\[/m);
    const topSection = firstTableIdx === -1 ? body : body.slice(0, firstTableIdx);
    const hasTopLevelNotify = /^\s*notify\s*=/m.test(topSection);
    if (!hasTopLevelNotify) {
      const notifyBlock = `# BEGIN JYNX NOTIFY\nnotify = ["node", ${JSON.stringify(hookPath)}, "--harness", "codex", "Notification"]\n# END JYNX NOTIFY`;
      body = body ? `${notifyBlock}\n\n${body}` : notifyBlock;
    }
  }

  return body ? `${body}\n\n${mcpBlock}\n` : `${mcpBlock}\n`;
}

/** Patches Grok Build (Cursor) hooks.json idempotently (preserving all non-Jynx hooks). */
export function patchCursorHooks(hooksDoc, hookPath, uninstall = false) {
  const next = structuredClone(hooksDoc ?? {});
  next.version = next.version ?? 1;
  const hooks = next.hooks ?? {};
  const isJynx = (entry) => String(entry?.command ?? "").includes("hook.mjs") && String(entry?.command ?? "").includes(".jynx");
  for (const [cursorEvent, jynxEvent] of [
    ["stop", "Stop"],
    ["beforeShellExecution", "PreToolUse"],
    ["afterFileEdit", "afterFileEdit"],
    ["beforeSubmitPrompt", "UserPromptSubmit"],
  ]) {
    const existing = Array.isArray(hooks[cursorEvent]) ? hooks[cursorEvent].filter((e) => !isJynx(e)) : [];
    if (!uninstall) {
      existing.push({ command: `node ${JSON.stringify(hookPath)} --harness grok-build ${jynxEvent}` });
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
  for (const [geminiEvent, jynxEvent] of [
    ["Notification", "Notification"],
    ["BeforeAgent", "UserPromptSubmit"],
    ["BeforeTool", "PreToolUse"],
    ["AfterTool", "AfterTool"],
    ["AfterAgent", "Stop"],
  ]) {
    const existing = Array.isArray(hooks[geminiEvent]) ? hooks[geminiEvent].filter((e) => !isJynxEntry(e)) : [];
    if (!uninstall) {
      existing.push({ hooks: [{ type: "command", command: `node ${JSON.stringify(hookPath)} --harness gemini ${jynxEvent}`, timeout: 10 }] });
      if (geminiEvent === "BeforeTool") {
        existing.push({
          matcher: "ask_user",
          hooks: [{ type: "command", command: `node ${JSON.stringify(hookPath)} --harness gemini AskQuestion`, timeout: 105 }],
        });
      }
    }
    if (existing.length > 0) hooks[geminiEvent] = existing;
    else delete hooks[geminiEvent];
  }
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/** Detects which supported coding agents appear to be installed in `home` using `cli/harnesses.json`. */
export function detectTools(home = homedir()) {
  const found = [];
  for (const h of HARNESSES) {
    const dirs = Array.isArray(h.detection?.configDirs) ? h.detection.configDirs : [];
    if (dirs.some((template) => existsSync(expandHarnessPath(template, { home })))) {
      found.push(h.id);
    }
  }
  return found;
}

/** Patches Claude Code's settings.json hooks idempotently (preserving all non-Jynx hooks). */
export function patchClaudeHooks(settings, hookPath, uninstall = false) {
  const next = structuredClone(settings ?? {});
  const hooks = next.hooks ?? {};
  const isJynxEntry = (entry) =>
    Array.isArray(entry?.hooks) &&
    entry.hooks.some((h) => String(h.command ?? "").includes("hook.mjs") && String(h.command ?? "").includes(".jynx"));

  const events = [
    "SessionStart",
    "PermissionRequest",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "UserPromptSubmit",
    "Stop",
    "PreCompact",
    "Notification",
    "SessionEnd",
  ];
  for (const event of events) {
    const existing = Array.isArray(hooks[event]) ? hooks[event].filter((e) => !isJynxEntry(e)) : [];
    if (!uninstall) {
      const cmd = `node ${JSON.stringify(hookPath)} --harness claude ${event}`;
      if (event === "Stop") {
        existing.push({
          hooks: [
            { type: "command", command: cmd, timeout: 10 },
            { type: "command", command: `node ${JSON.stringify(hookPath)} --harness claude Listen`, timeout: 600, asyncRewake: true },
          ],
        });
      } else if (event === "PreToolUse") {
        existing.push({
          hooks: [{ type: "command", command: cmd, timeout: 10 }],
        });
        existing.push({
          matcher: "AskUserQuestion",
          hooks: [{ type: "command", command: `node ${JSON.stringify(hookPath)} --harness claude AskQuestion`, timeout: 105 }],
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
  return getHarnessMcpConfigSpec(tool, { home });
}

/** Internal reader returning raw token details for local profile snapshots (never log raw keys). */
function readToolConfigRaw(rawTool, home = homedir()) {
  const tool = normalizeTool(rawTool);
  const spec = toolConfigDescriptor(tool, home);
  if (!spec) throw new Error(`Unknown tool: ${rawTool}. Supported: ${SUPPORTED_TOOLS.join(", ")}`);
  const installed = detectTools(home).includes(tool);

  if (spec.toml) {
    if (!existsSync(spec.path)) {
      return { tool, installed, configured: false, auth: "none", url: null, key: "", configPath: spec.path };
    }
    const raw = readFileSync(spec.path, "utf8");
    const blockMatch = raw.match(/\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/);
    if (!blockMatch) {
      return { tool, installed, configured: false, auth: "none", url: null, key: "", configPath: spec.path };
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
      key: token,
      configPath: spec.path,
    };
  }

  const read = tryReadJson(spec.path);
  if (read.error) {
    return { tool, installed, configured: false, auth: "none", url: null, key: "", configPath: spec.path, error: read.error };
  }
  const entry = read.data?.[spec.section]?.jynx;
  if (!entry || typeof entry !== "object") {
    return { tool, installed, configured: false, auth: "none", url: null, key: "", configPath: spec.path };
  }
  const url = spec.urlKeys.map((k) => entry[k]).find((v) => typeof v === "string" && v.trim()) || null;
  const token = extractBearerFromHeaders(entry.headers);
  return {
    tool,
    installed,
    configured: true,
    auth: token ? "bearer" : "oauth",
    url,
    key: token,
    configPath: spec.path,
  };
}

/** Inspects a single tool's Jynx MCP configuration without modifying any files. */
export function inspectToolConfig(rawTool, home = homedir()) {
  const raw = readToolConfigRaw(rawTool, home);
  return {
    tool: raw.tool,
    installed: raw.installed,
    configured: raw.configured,
    auth: raw.auth,
    url: raw.url,
    keyHint: maskSecret(raw.key),
    configPath: raw.configPath,
    ...(raw.error ? { error: raw.error } : {}),
  };
}

/** Applies configuration for a single tool inside `home`. Returns a summary object. */
export function configureTool(
  rawTool,
  { url = DEFAULT_MCP_URL, key = "", home = homedir(), dryRun = false, uninstall = false, preserveExisting = false, force = false, hookSource } = {},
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
  // Never silently downgrade an existing bearer key to OAuth when refreshing hooks/sidecars without --key.
  if (!uninstall && !key && !force) {
    const existingRaw = readToolConfigRaw(tool, home);
    if (existingRaw.configured && existingRaw.auth === "bearer" && existingRaw.key) {
      key = existingRaw.key;
      if (url === DEFAULT_MCP_URL && existingRaw.url) {
        url = existingRaw.url;
      }
    }
  }
  const mcpHeader = key ? { Authorization: `Bearer ${key}` } : null;
  const sharedCfg = tryReadJson(join(home, ".jynx", "config.json")).data;
  const sharedKey = typeof sharedCfg?.key === "string" ? sharedCfg.key.trim() : "";
  const hasPrincipalKeyFile = Boolean(readPrincipalKey(tool, home)?.key);
  const isDistinctPerHarnessKey = Boolean(key && (hasPrincipalKeyFile || (sharedKey && key !== sharedKey)));

  if (!dryRun) {
    if (uninstall || !key || !isDistinctPerHarnessKey) {
      if (existsSync(harnessKeysPath(home))) {
        writeHarnessKey(home, tool, null);
      }
    } else {
      writeHarnessKey(home, tool, { url, key });
    }
    if (!uninstall) {
      installSyncRuntime({ home, dryRun: false, uninstall: false });
    }
  }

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
            mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
            if (!isDistinctPerHarnessKey) writeJsonSafe(configPath, { url, key }, 0o600);
            if (existsSync(src)) {
              stageCoreModules(jynxDir, __dirname);
              copyFileSync(src, hookDest);
            }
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
          mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
          if (!isDistinctPerHarnessKey) writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) {
            stageCoreModules(jynxDir, __dirname);
            copyFileSync(src, hookDest);
          }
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
          mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
          if (!isDistinctPerHarnessKey) writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) {
            stageCoreModules(jynxDir, __dirname);
            copyFileSync(src, hookDest);
          }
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
          mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
          if (!isDistinctPerHarnessKey) writeJsonSafe(join(jynxDir, "config.json"), { url, key }, 0o600);
          if (existsSync(src)) {
            stageCoreModules(jynxDir, __dirname);
            copyFileSync(src, hookDest);
          }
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
    profileAction: "",
    profileName: "",
    bridgeAction: "",
    bridgeTarget: "",
    bridgeTool: "",
    keepAwake: true,
    keepAwakeOnlyWhileActive: true,
    pairCode: "",
    pairToken: "",
    name: "",
    tools: null,
    url: DEFAULT_MCP_URL,
    key: "",
    message: "",
    timeoutSeconds: 180,
    noTest: false,
    dryRun: false,
    uninstall: false,
    preserveExisting: false,
    skill: false,
    rules: false,
    sidecar: false,
    ping: false,
    list: false,
    force: false,
    undoTarget: "",
    days: 30,
    refresh: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "doctor" || arg === "--doctor") opts.command = "doctor";
    else if (arg === "test" || arg === "hello") opts.command = "test";
    else if (arg === "stats" || arg === "usage" || arg === "roi") opts.command = "stats";
    else if (arg === "bridge" || arg === "companion") opts.command = "bridge";
    else if (arg === "undo" || arg === "checkpoints") {
      opts.command = "undo";
      if (arg === "checkpoints") opts.list = true;
    } else if (arg === "profile" || arg === "profiles") {
      opts.command = "profile";
      if (arg === "profiles") opts.profileAction = "list";
    } else if (arg === "pair") opts.command = "pair";
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--preserve-existing") opts.preserveExisting = true;
    else if (arg === "--skill") opts.skill = true;
    else if (arg === "--rules" || arg === "--with-rules") opts.rules = true;
    else if (arg === "--sidecar") opts.sidecar = true;
    else if (arg === "--ping") opts.ping = true;
    else if (arg === "--list" || arg === "--ls") opts.list = true;
    else if (arg === "--force" || arg === "-f") opts.force = true;
    else if (arg === "--refresh" || arg === "--no-cache") opts.refresh = true;
    else if (arg === "--no-test") opts.noTest = true;
    else if (arg === "--no-keep-awake") opts.keepAwake = false;
    else if (arg === "--always-awake") opts.keepAwakeOnlyWhileActive = false;
    else if (arg === "--json") opts.json = true;
    else if (arg.startsWith("--days=")) opts.days = Math.max(1, Math.min(365, Number(arg.slice(7)) || 30));
    else if (arg === "--days" && argv[i + 1]) opts.days = Math.max(1, Math.min(365, Number(argv[++i]) || 30));
    else if (arg.startsWith("--tool=")) opts.bridgeTool = normalizeTool(arg.slice(7));
    else if (arg === "--tool" && argv[i + 1]) opts.bridgeTool = normalizeTool(argv[++i]);
    else if (arg.startsWith("--tools=")) opts.tools = arg.slice(8).split(",").filter(Boolean).map(normalizeTool);
    else if (arg === "--tools" && argv[i + 1]) opts.tools = argv[++i].split(",").filter(Boolean).map(normalizeTool);
    else if (arg.startsWith("--url=")) opts.url = arg.slice(6);
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg.startsWith("--key=")) opts.key = arg.slice(6);
    else if (arg === "--key" && argv[i + 1]) opts.key = argv[++i];
    else if (arg.startsWith("--code=")) opts.pairCode = arg.slice(7);
    else if (arg === "--code" && argv[i + 1]) opts.pairCode = argv[++i];
    else if (arg.startsWith("--pair=")) opts.pairToken = arg.slice(7);
    else if (arg === "--pair" && argv[i + 1]) opts.pairToken = argv[++i];
    else if (arg.startsWith("--name=")) opts.name = arg.slice(7);
    else if (arg === "--name" && argv[i + 1]) opts.name = argv[++i];
    else if (arg.startsWith("--timeout=")) opts.timeoutSeconds = Math.max(5, Number(arg.slice(10)) || 180);
    else if (arg === "--timeout" && argv[i + 1]) opts.timeoutSeconds = Math.max(5, Number(argv[++i]) || 180);
    else if (arg.startsWith("--message=")) opts.message = arg.slice(10);
    else if ((arg === "--message" || arg === "-m") && argv[i + 1]) opts.message = argv[++i];
    else if (opts.command === "test" && !arg.startsWith("-") && !opts.message) opts.message = arg;
    else if (opts.command === "undo" && !arg.startsWith("-") && !opts.undoTarget) {
      if (arg.toLowerCase() === "list" || arg.toLowerCase() === "ls") opts.list = true;
      else opts.undoTarget = arg;
    } else if (opts.command === "bridge" && !arg.startsWith("-")) {
      if (!opts.bridgeAction) opts.bridgeAction = arg.toLowerCase();
      else if (!opts.bridgeTarget) opts.bridgeTarget = arg;
    } else if (opts.command === "profile" && !arg.startsWith("-")) {
      if (!opts.profileAction) opts.profileAction = arg.toLowerCase();
      else if (!opts.profileName) opts.profileName = arg;
    } else if (opts.command === "pair" && !arg.startsWith("-") && !opts.pairCode) opts.pairCode = arg;
  }
  if (opts.command === "profile" && !opts.profileAction) opts.profileAction = "list";
  if (opts.command === "bridge" && !opts.bridgeAction) opts.bridgeAction = "start";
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
  const codexHooksInstalled = existsSync(codexTomlPath) && /\.jynx[\\/]+hook\.mjs/i.test(readFileSync(codexTomlPath, "utf8"));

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
  const desktopBridge = {
    installed: isBridgeServiceInstalled({ home }),
    approvedProjects: loadApprovedProjects({ home }).length,
  };
  const profileSummary = listProfiles({ home });
  const harnessKeys = readHarnessKeys(home);
  const sessionSync = {
    installed: existsSync(join(home, ".jynx", "session-history-sync.mjs")),
    nodePathRecorded: existsSync(join(home, ".jynx", "node-path")),
    harnessKeysPath: harnessKeysPath(home),
    harnessKeys: Object.entries(harnessKeys).map(([tool, entry]) => ({
      tool,
      url: entry.url,
      keyHint: maskSecret(entry.key),
    })),
  };

  const mixedAuthWarnings = [];
  for (const t of tools) {
    if (t.configured && t.auth === "oauth") {
      if (harnessKeys[t.tool]) {
        mixedAuthWarnings.push(
          `${t.tool} uses OAuth in its native config while ~/.jynx/harness-keys.json has a bearer key (history sync and MCP calls may split across two agents).`,
        );
      } else if (
        rawKey &&
        ((t.tool === "claude" && claudeHooksInstalled) ||
          (t.tool === "grok-build" && cursorHooksInstalled) ||
          (t.tool === "gemini" && geminiHooksInstalled) ||
          (t.tool === "codex" && codexHooksInstalled) ||
          (t.tool === "antigravity" && antigravitySidecar.enabled))
      ) {
        mixedAuthWarnings.push(
          `${t.tool} uses OAuth in its native config while local hooks/sidecar fall back to ~/.jynx/config.json (separate agent_id). Reconfigure ${t.tool} with a dedicated bearer key or remove the split hook.`,
        );
      }
    }
  }

  let pingResult = null;
  if (ping) {
    const pingCreds =
      rawUrl && rawKey
        ? { url: rawUrl, key: rawKey, source: "~/.jynx/config.json" }
        : resolvePrincipalKey("companion", {
            home,
            allowCompanionFallback: true,
            allowSharedFallback: true,
            allowAnyHarnessFallback: true,
          });
    if (!pingCreds?.url || !pingCreds?.key) {
      pingResult = {
        attempted: false,
        ok: false,
        error: "No bearer key in ~/.jynx/keys/ or ~/.jynx/config.json (OAuth-only tools authenticate inside each client).",
      };
    } else {
      const started = Date.now();
      try {
        const res = await fetchImpl(pingCreds.url, {
          method: "POST",
          headers: { Authorization: `Bearer ${pingCreds.key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "presence", arguments: {} } }),
          signal: AbortSignal.timeout(4_000),
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) {
          pingResult = { attempted: true, ok: false, source: pingCreds.source, status: res.status, latencyMs, error: `MCP HTTP ${res.status}` };
        } else {
          const body = await res.json();
          const sc = body?.result?.structuredContent ?? {};
          const errMsg = body?.error?.message || (body?.result?.isError ? "MCP tool error" : null);
          pingResult = {
            attempted: true,
            ok: !errMsg,
            source: pingCreds.source,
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
          source: pingCreds.source,
          latencyMs: Date.now() - started,
          error: err?.message || "MCP ping failed",
        };
      }
    }
  }

  const hooksStatusMap = {
    claude: claudeHooksInstalled,
    "grok-build": cursorHooksInstalled,
    gemini: geminiHooksInstalled,
    codex: codexHooksInstalled,
    antigravity: antigravitySidecar.installed && antigravitySidecar.enabled,
  };

  const recommendations = [];
  const unconfigured = tools.filter((t) => t.installed && !t.configured).map((t) => t.tool);
  if (unconfigured.length > 0) {
    recommendations.push(`Configure detected but unlinked tools: npx getjynx --tools ${unconfigured.join(",")} --preserve-existing`);
  }
  for (const hookHarness of NATIVE_HOOK_HARNESS_IDS) {
    const t = tools.find((item) => item.tool === hookHarness);
    if (!t?.installed) continue;
    if (hookHarness === "antigravity") {
      if (!antigravitySidecar.installed || !antigravitySidecar.enabled) {
        recommendations.push("Install/enable the Antigravity Voice Listener sidecar: npx getjynx --sidecar");
      }
    } else if (!hooksStatusMap[hookHarness]) {
      recommendations.push(
        `Install ${getHarnessDisplayName(hookHarness)} AirPods permission hooks: npx -y getjynx --tools ${hookHarness} --preserve-existing`,
      );
    }
  }
  if (tools.some((t) => t.installed) && voiceRules.length === 0) {
    recommendations.push("Add proactive Jynx voice rules: npx getjynx --with-rules");
  }
  if (platform() === "darwin" && !macApp.installed) {
    recommendations.push("Install Jynx Mac Companion for keep-awake and session resume: curl -fsSL https://getjynx.app/install-mac.sh | sh");
  }
  if (platform() !== "darwin" && !desktopBridge.installed) {
    recommendations.push("Install Jynx Desktop Bridge for keep-awake, voice launching, and session resume: npx getjynx bridge install");
  }
  for (const warn of mixedAuthWarnings) {
    recommendations.push(warn);
  }

  const checkpoints = listCheckpoints({ home });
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
    sessionSync,
    mixedAuthWarnings,
    skills,
    voiceRules,
    macApp,
    desktopBridge,
    profiles: {
      active: profileSummary.active,
      count: profileSummary.profiles.length,
      names: profileSummary.profiles.map((p) => p.name),
    },
    checkpoints: {
      count: checkpoints.length,
      latestSession: checkpoints[0]?.session || null,
    },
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
  if (report.sessionSync) {
    lines.push(
      `Session history sync: installed=${report.sessionSync.installed ? "yes" : "no"}, node-path=${report.sessionSync.nodePathRecorded ? "yes" : "no"}, per-harness-keys=${report.sessionSync.harnessKeys.length}`,
    );
  }
  if (Array.isArray(report.mixedAuthWarnings) && report.mixedAuthWarnings.length > 0) {
    lines.push("Mixed Auth Warnings:");
    for (const w of report.mixedAuthWarnings) lines.push(`  ! ${w}`);
  }
  lines.push(`Skills installed: ${report.skills.length} | Voice rules installed: ${report.voiceRules.length}`);
  lines.push(`Jynx Mac Companion: ${report.macApp.installed ? "installed" : "not installed"} (${report.macApp.path})`);
  if (report.desktopBridge) {
    lines.push(
      `Jynx Desktop Bridge: auto-start=${report.desktopBridge.installed ? "installed" : "not installed"}, approved-folders=${report.desktopBridge.approvedProjects}`,
    );
  }
  if (report.profiles && report.profiles.count > 0) {
    lines.push(
      `Profiles: active=${report.profiles.active || "none"} (${report.profiles.count} saved: ${report.profiles.names.join(", ")})`,
    );
  }
  if (report.checkpoints && report.checkpoints.count > 0) {
    lines.push(
      `Undo checkpoints: ${report.checkpoints.count} pre-turn snapshot(s) ready (latest: ${report.checkpoints.latestSession || "unknown"}; run \`npx getjynx undo\`)`,
    );
  }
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

/** Writes non-secret shared metadata (`url` + `e2eePublicKey`) to `~/.jynx/config.json` (no bearer key). */
export function writeSharedJynxConfig({ url = DEFAULT_MCP_URL, e2eePublicKey = "", home = homedir(), dryRun = false } = {}) {
  const jynxDir = join(home, ".jynx");
  const configPath = join(jynxDir, "config.json");
  if (!dryRun) {
    mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
    const existing = tryReadJson(configPath).data ?? {};
    const next = { url };
    const pub = e2eePublicKey || (typeof existing?.e2eePublicKey === "string" ? existing.e2eePublicKey.trim() : "");
    if (pub) next.e2eePublicKey = pub;
    writeJsonSafe(configPath, next, 0o600);
  }
  return configPath;
}

/**
 * Redeems a 10-minute single-use setup token (`jynx_setup_...`) to provision dedicated per-harness
 * keys under `~/.jynx/keys/<harness>.json` plus `~/.jynx/keys/companion.json`, leaving `~/.jynx/config.json`
 * strictly non-secret (`url` + `e2eePublicKey`).
 */
export async function provisionWithSetupToken({
  token,
  url = DEFAULT_MCP_URL,
  tools = null,
  home = homedir(),
  plat = platform(),
  force = false,
  dryRun = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanToken = String(token || "").trim();
  if (!cleanToken) return { ok: false, error: "Missing setup token." };
  const detected = tools?.length ? [...new Set(tools)] : detectTools(home);
  const neededHarnesses = force ? detected : detected.filter((h) => !readPrincipalKey(h, home));
  const needsCompanion = force || !readPrincipalKey("companion", home);
  const companionKind = needsCompanion
    ? plat === "darwin"
      ? "mac"
      : plat === "win32"
        ? "windows"
        : "linux"
    : null;

  if (neededHarnesses.length === 0 && !companionKind) {
    return {
      ok: true,
      alreadyConfigured: true,
      mcpUrl: url,
      agents: {},
      companion: null,
      skipped: [],
      configuredTools: [],
    };
  }

  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    return { ok: false, error: `Invalid Jynx URL: ${url}` };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mcpUrl: `${origin}/mcp`,
      requestedHarnesses: neededHarnesses,
      requestedCompanion: companionKind,
      agents: {},
      companion: null,
      skipped: [],
      configuredTools: [],
    };
  }

  let res;
  try {
    res = await fetchImpl(`${origin}/v1/pair/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: cleanToken,
        harnesses: neededHarnesses,
        companion: companionKind,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const msg =
      res.status === 401
        ? "Setup token is invalid, expired, or already used. Generate a fresh 1-command setup in the Jynx iOS app."
        : data?.message || data?.error || `HTTP ${res.status}`;
    return { ok: false, error: msg };
  }

  const mcpUrl = typeof data.mcp_url === "string" && data.mcp_url.trim() ? data.mcp_url.trim() : `${origin}/mcp`;
  const e2eePublicKey = typeof data.e2ee_public_key === "string" ? data.e2ee_public_key.trim() : "";
  writeSharedJynxConfig({ url: mcpUrl, e2eePublicKey, home, dryRun: false });
  installSyncRuntime({ home, dryRun: false, uninstall: false });

  const provisionedAgents = data.agents && typeof data.agents === "object" ? data.agents : {};
  const configuredTools = [];
  for (const [harness, info] of Object.entries(provisionedAgents)) {
    if (!info?.key) continue;
    writePrincipalKey(home, harness, { url: mcpUrl, key: info.key });
    try {
      const cfgRes = configureTool(harness, {
        url: mcpUrl,
        key: info.key,
        home,
        dryRun: false,
        preserveExisting: false,
        force: true,
      });
      configuredTools.push(cfgRes);
    } catch (err) {
      configuredTools.push({ tool: harness, action: "error", error: err?.message || String(err), files: [] });
    }
  }

  const companion = data.companion && data.companion.key ? data.companion : null;
  if (companion) {
    writePrincipalKey(home, "companion", { url: mcpUrl, key: companion.key });
  }

  return {
    ok: true,
    mcpUrl,
    e2eePublicKey,
    agents: provisionedAgents,
    companion,
    skipped: Array.isArray(data.skipped) ? data.skipped : [],
    configuredTools,
  };
}

/** Writes ~/.jynx/config.json with strict 0600 permissions so Jynx Mac Companion & hooks pair cleanly. */
export function writeJynxConfig({ url = DEFAULT_MCP_URL, key = "", e2eePublicKey = "", home = homedir(), dryRun = false } = {}) {
  if (!key) return null;
  const jynxDir = join(home, ".jynx");
  const configPath = join(jynxDir, "config.json");
  if (!dryRun) {
    mkdirSync(jynxDir, { recursive: true, mode: 0o700 });
    const existing = tryReadJson(configPath).data ?? {};
    const next = { url, key };
    const pub = e2eePublicKey || (typeof existing?.e2eePublicKey === "string" ? existing.e2eePublicKey.trim() : "");
    if (pub) next.e2eePublicKey = pub;
    writeJsonSafe(configPath, next, 0o600);
  }
  return configPath;
}

function profilesFilePath(home = homedir()) {
  return join(home, ".jynx", "profiles.json");
}

function readProfilesStore(home = homedir()) {
  const path = profilesFilePath(home);
  const res = tryReadJson(path);
  if (!res.exists || !res.data || typeof res.data !== "object") {
    return { path, store: { version: 1, active: null, profiles: {} } };
  }
  const active = typeof res.data.active === "string" && res.data.active.trim() ? res.data.active.trim() : null;
  const profiles = res.data.profiles && typeof res.data.profiles === "object" && !Array.isArray(res.data.profiles) ? res.data.profiles : {};
  return { path, store: { version: 1, active, profiles } };
}

function writeProfilesStore(path, store) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeJsonSafe(path, store, 0o600);
}

/** Validates and normalizes a profile name (e.g. "work", "personal", "client-acme"). */
export function normalizeProfileName(raw) {
  const name = String(raw ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)) {
    throw new Error(`Invalid profile name "${raw}". Use 1-32 lowercase letters, numbers, dots, hyphens, or underscores.`);
  }
  return name;
}

/** Snapshots the current ~/.jynx/config.json and configured per-tool keys into a named profile. */
export function saveProfile(
  rawName,
  { home = homedir(), url = "", key = "", tools = null, dryRun = false } = {},
) {
  const name = normalizeProfileName(rawName);
  const { path, store } = readProfilesStore(home);
  const currentCfg = tryReadJson(join(home, ".jynx", "config.json")).data ?? {};

  const resolvedUrl = (url || (typeof currentCfg.url === "string" ? currentCfg.url : "") || DEFAULT_MCP_URL).trim();
  const resolvedKey = (key || (typeof currentCfg.key === "string" ? currentCfg.key : "")).trim();
  const e2eePublicKey = typeof currentCfg.e2eePublicKey === "string" ? currentCfg.e2eePublicKey.trim() : "";

  const toolMap = {};
  const targetTools = Array.isArray(tools) && tools.length > 0 ? [...new Set(tools.map(normalizeTool))] : SUPPORTED_TOOLS;
  for (const t of targetTools) {
    if (key) {
      if (Array.isArray(tools) && tools.length > 0 || detectTools(home).includes(t)) {
        toolMap[t] = { url: resolvedUrl, key: resolvedKey, auth: "bearer" };
      }
      continue;
    }
    const raw = readToolConfigRaw(t, home);
    if (raw.configured) {
      toolMap[t] = {
        url: raw.url || resolvedUrl,
        key: raw.key || "",
        auth: raw.auth,
      };
    }
  }

  const existingHarnessKeys = readHarnessKeys(home);
  const companionKey = readPrincipalKey("companion", home);
  const harnessKeysSnapshot = {};
  for (const [tool, entry] of Object.entries(existingHarnessKeys)) {
    if (!tools || tools.map(normalizeTool).includes(tool)) {
      harnessKeysSnapshot[tool] = entry;
    }
  }
  for (const [tool, entry] of Object.entries(toolMap)) {
    if (entry.auth === "bearer" && entry.key) {
      harnessKeysSnapshot[tool] = { url: entry.url, key: entry.key };
    } else {
      delete harnessKeysSnapshot[tool];
    }
  }

  if (!resolvedKey && !companionKey && Object.keys(toolMap).length === 0 && Object.keys(harnessKeysSnapshot).length === 0) {
    throw new Error("Nothing to save: no ~/.jynx/keys/, ~/.jynx/config.json key, or configured tools found. Pass --key <agent_key> or configure Jynx first.");
  }

  const record = {
    updatedAt: new Date().toISOString(),
    config: {
      url: resolvedUrl,
      key: resolvedKey,
      ...(e2eePublicKey ? { e2eePublicKey } : {}),
    },
    ...(companionKey ? { companionKey } : {}),
    tools: toolMap,
    harnessKeys: harnessKeysSnapshot,
  };

  if (!dryRun) {
    store.profiles[name] = record;
    store.active = name;
    writeProfilesStore(path, store);
  }

  return {
    name,
    active: name,
    path,
    dryRun,
    url: resolvedUrl,
    keyHint: maskSecret(resolvedKey || companionKey?.key || ""),
    hasE2ee: Boolean(e2eePublicKey),
    hasCompanionKey: Boolean(companionKey),
    toolCount: Object.keys(toolMap).length,
    tools: Object.entries(toolMap).map(([tool, entry]) => ({
      tool,
      auth: entry.auth,
      keyHint: maskSecret(entry.key),
    })),
  };
}

/** Switches ~/.jynx/config.json, ~/.jynx/keys/*.json, and all saved tools to the named profile, preserving distinct per-agent keys. */
export function useProfile(rawName, { home = homedir(), dryRun = false, hookSource } = {}) {
  const name = normalizeProfileName(rawName);
  const { path, store } = readProfilesStore(home);
  const profile = store.profiles[name];
  if (!profile) {
    const names = Object.keys(store.profiles);
    const hint = names.length > 0 ? ` Available profiles: ${names.join(", ")}.` : " No profiles saved yet.";
    throw new Error(`Unknown profile "${name}".${hint}`);
  }

  const cfg = profile.config ?? {};
  const cfgUrl = String(cfg.url || DEFAULT_MCP_URL).trim();
  const cfgKey = String(cfg.key || "").trim();
  const cfgE2ee = typeof cfg.e2eePublicKey === "string" ? cfg.e2eePublicKey.trim() : "";
  const cfgCompanion =
    profile.companionKey && typeof profile.companionKey === "object" && profile.companionKey.url && profile.companionKey.key
      ? { url: String(profile.companionKey.url).trim(), key: String(profile.companionKey.key).trim() }
      : null;

  let configPath = null;
  if (cfgKey || cfgE2ee || cfgCompanion) {
    configPath = join(home, ".jynx", "config.json");
    if (!dryRun) {
      const next = { url: cfgUrl, ...(cfgKey ? { key: cfgKey } : {}), ...(cfgE2ee ? { e2eePublicKey: cfgE2ee } : {}) };
      mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
      writeJsonSafe(configPath, next, 0o600);
    }
  }

  const applied = [];
  const savedTools = profile.tools && typeof profile.tools === "object" ? profile.tools : {};
  for (const [rawTool, entry] of Object.entries(savedTools)) {
    const tool = normalizeTool(rawTool);
    if (!SUPPORTED_TOOLS.includes(tool)) continue;
    const entryUrl = String(entry?.url || cfgUrl || DEFAULT_MCP_URL).trim();
    const entryKey = entry?.auth === "oauth" ? "" : String(entry?.key || "").trim();
    const res = configureTool(tool, {
      url: entryUrl,
      key: entryKey,
      home,
      dryRun,
      force: true,
      hookSource,
    });
    applied.push({
      tool: res.tool,
      auth: res.auth,
      keyHint: maskSecret(entryKey),
      files: res.files,
    });
  }

  // Restore ~/.jynx/keys/<harness>.json, ~/.jynx/keys/companion.json, and ~/.jynx/harness-keys.json
  // from the target profile so switching profiles never leaks keys across accounts.
  if (!dryRun) {
    const nextHarnessKeys = {};
    if (profile.harnessKeys && typeof profile.harnessKeys === "object" && !Array.isArray(profile.harnessKeys)) {
      for (const [rawTool, entry] of Object.entries(profile.harnessKeys)) {
        const tool = normalizeTool(rawTool);
        if (SUPPORTED_TOOLS.includes(tool) && entry?.url && entry?.key) {
          nextHarnessKeys[tool] = { url: String(entry.url).trim(), key: String(entry.key).trim() };
        }
      }
    } else {
      for (const [rawTool, entry] of Object.entries(savedTools)) {
        const tool = normalizeTool(rawTool);
        if (SUPPORTED_TOOLS.includes(tool) && entry?.auth !== "oauth" && entry?.key) {
          nextHarnessKeys[tool] = { url: String(entry.url || cfgUrl || DEFAULT_MCP_URL).trim(), key: String(entry.key).trim() };
        }
      }
    }
    for (const h of SUPPORTED_TOOLS) {
      writePrincipalKey(home, h, nextHarnessKeys[h] || null);
    }
    writePrincipalKey(home, "companion", cfgCompanion);
    atomicWriteJsonSync(harnessKeysPath(home), { version: 1, harnesses: nextHarnessKeys }, 0o600);
  }

  // Re-write ~/.jynx/config.json last so hooks/sidecar keep the profile's shared key and E2EE key even if a tool used a distinct per-agent key.
  if (configPath && !dryRun) {
    const next = { url: cfgUrl, ...(cfgKey ? { key: cfgKey } : {}), ...(cfgE2ee ? { e2eePublicKey: cfgE2ee } : {}) };
    writeJsonSafe(configPath, next, 0o600);
  }

  if (!dryRun) {
    store.active = name;
    writeProfilesStore(path, store);
  }

  return {
    name,
    active: name,
    dryRun,
    configPath,
    keyHint: maskSecret(cfgKey || cfgCompanion?.key || ""),
    hasE2ee: Boolean(cfgE2ee),
    hasCompanionKey: Boolean(cfgCompanion),
    applied,
  };
}

/** Lists saved profiles with masked key hints (never exposes raw secrets). */
export function listProfiles({ home = homedir() } = {}) {
  const { path, store } = readProfilesStore(home);
  const profiles = Object.entries(store.profiles)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, rec]) => {
      const cfg = rec?.config ?? {};
      const toolsObj = rec?.tools && typeof rec.tools === "object" ? rec.tools : {};
      return {
        name,
        active: store.active === name,
        updatedAt: rec?.updatedAt || null,
        url: cfg.url || DEFAULT_MCP_URL,
        keyHint: maskSecret(cfg.key),
        hasE2ee: Boolean(typeof cfg.e2eePublicKey === "string" && cfg.e2eePublicKey.trim()),
        toolCount: Object.keys(toolsObj).length,
        tools: Object.entries(toolsObj).map(([tool, entry]) => ({
          tool,
          auth: entry?.auth || (entry?.key ? "bearer" : "oauth"),
          keyHint: maskSecret(entry?.key),
        })),
      };
    });
  return { path, active: store.active, profiles };
}

/** Removes a saved profile cleanly from ~/.jynx/profiles.json. */
export function deleteProfile(rawName, { home = homedir(), dryRun = false } = {}) {
  const name = normalizeProfileName(rawName);
  const { path, store } = readProfilesStore(home);
  if (!store.profiles[name]) {
    throw new Error(`Unknown profile "${name}".`);
  }
  if (!dryRun) {
    delete store.profiles[name];
    if (store.active === name) store.active = null;
    writeProfilesStore(path, store);
  }
  return {
    deleted: true,
    name,
    dryRun,
    remaining: Object.keys(store.profiles).filter((n) => !dryRun || n !== name),
  };
}

/** Formats saved profiles as clean terminal output without secrets or em-dashes. */
export function formatProfileList(list) {
  const lines = ["Jynx Profiles", ""];
  if (!list.profiles.length) {
    lines.push("No saved profiles yet.");
    lines.push("Run `npx getjynx profile save work` to snapshot your current keys and tool setup.");
    return lines.join("\n");
  }
  for (const p of list.profiles) {
    const marker = p.active ? "*" : " ";
    const keyPart = p.keyHint ? `key=${p.keyHint}` : "oauth";
    const e2eePart = p.hasE2ee ? ", e2ee=on" : "";
    lines.push(`${marker} ${p.name} (${keyPart}${e2eePart}, ${p.toolCount} tools)`);
    if (p.tools.length > 0) {
      const summary = p.tools.map((t) => `${t.tool}:${t.auth}${t.keyHint ? `(${t.keyHint})` : ""}`).join(", ");
      lines.push(`    tools: ${summary}`);
    }
  }
  return lines.join("\n");
}

function checkpointsDirectory(home = homedir()) {
  return join(home, ".jynx", "checkpoints");
}

/** Lists saved pre-turn git checkpoints ordered newest-first. */
export function listCheckpoints({ home = homedir() } = {}) {
  const dir = checkpointsDirectory(home);
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json") || file === "index.json") continue;
    const parsed = tryReadJson(join(dir, file));
    if (!parsed.data || typeof parsed.data !== "object" || !parsed.data.repoRoot) continue;
    entries.push(parsed.data);
  }
  entries.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  return entries;
}

export function formatCheckpointList(entries) {
  if (!entries.length) {
    return "No pre-turn Jynx checkpoints saved yet. Checkpoints are created automatically when hooks run a prompt in a git repo.";
  }
  const lines = ["Saved Pre-Turn Checkpoints:"];
  for (const c of entries) {
    const when = c.createdAt ? new Date(c.createdAt).toISOString() : "unknown";
    const snap = c.stashSha ? "dirty snapshot" : "clean HEAD";
    lines.push(`  - ${c.session || basename(c.repoRoot)} | ${c.repoRoot} | ${snap} | ${when}`);
  }
  return lines.join("\n");
}

/**
 * Restores the last pre-turn git checkpoint for a matching session (or latest checkpoint).
 * Refuses to rewind past new commits unless `force` is true, and never deletes untracked
 * files that already existed before the turn started.
 */
export function restoreTurnCheckpoint(
  query = "",
  { home = homedir(), dryRun = false, force = false } = {},
) {
  const entries = listCheckpoints({ home });
  if (!entries.length) {
    return { ok: false, error: "No pre-turn checkpoints found." };
  }
  const q = String(query ?? "").trim().toLowerCase();
  let match = entries[0];
  if (q) {
    match =
      entries.find((c) => String(c.session || "").toLowerCase() === q) ||
      entries.find((c) => String(c.sessionId || "").toLowerCase() === q) ||
      entries.find((c) => basename(String(c.repoRoot || "")).toLowerCase() === q) ||
      entries.find((c) => String(c.session || "").toLowerCase().includes(q) || String(c.repoRoot || "").toLowerCase().includes(q));
    if (!match) {
      return { ok: false, error: `No checkpoint matched "${query}". Run \`npx getjynx undo --list\` to inspect available checkpoints.` };
    }
  }
  const repoRoot = String(match.repoRoot || "");
  if (!repoRoot || !existsSync(repoRoot)) {
    return { ok: false, error: `Checkpoint repository directory no longer exists: ${repoRoot}` };
  }

  let currentHead = "";
  try {
    currentHead = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    currentHead = "";
  }
  if (match.headSha && currentHead && currentHead !== match.headSha && !force) {
    return {
      ok: false,
      error: `HEAD moved from ${match.headSha.slice(0, 7)} to ${currentHead.slice(0, 7)} since checkpoint. Re-run with --force to reset back to ${match.headSha.slice(0, 7)} and restore.`,
      session: match.session,
      repoRoot,
      headSha: match.headSha,
      currentHead,
    };
  }

  const targetRef = match.stashSha || match.headSha;
  if (!targetRef) {
    return { ok: false, error: "Checkpoint has neither a HEAD commit nor a stash snapshot to restore." };
  }

  const preExistingUntracked = new Set(Array.isArray(match.untrackedFiles) ? match.untrackedFiles : []);
  const diffRaw = execFileSync("git", ["-C", repoRoot, "diff", "--name-only", targetRef], { encoding: "utf8" }).trim();
  const stagedAddedRaw = match.headSha
    ? execFileSync("git", ["-C", repoRoot, "diff", "--cached", "--name-only", "--diff-filter=A"], { encoding: "utf8" }).trim()
    : "";
  const untrackedNowRaw = execFileSync("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard"], {
    encoding: "utf8",
  }).trim();

  const restoredFiles = diffRaw ? diffRaw.split(/\r?\n/).filter(Boolean) : [];
  const stagedAdded = stagedAddedRaw ? stagedAddedRaw.split(/\r?\n/).filter(Boolean) : [];
  const untrackedCandidates = new Set([
    ...stagedAdded,
    ...(untrackedNowRaw ? untrackedNowRaw.split(/\r?\n/).filter(Boolean) : []),
  ]);
  const removedUntrackedFiles = [...untrackedCandidates].filter((f) => !preExistingUntracked.has(f));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      session: match.session,
      repoRoot,
      headSha: match.headSha,
      stashSha: match.stashSha || "",
      restoredFiles,
      removedUntrackedFiles,
    };
  }

  if (match.headSha && currentHead && currentHead !== match.headSha && force) {
    execFileSync("git", ["-C", repoRoot, "reset", "--soft", match.headSha], { encoding: "utf8" });
  }
  if (match.headSha) {
    execFileSync("git", ["-C", repoRoot, "reset", "--mixed", match.headSha], { encoding: "utf8" });
  }
  execFileSync("git", ["-C", repoRoot, "checkout", targetRef, "--", "."], { encoding: "utf8" });

  const resolvedRoot = resolve(repoRoot);
  for (const rel of removedUntrackedFiles) {
    const abs = resolve(resolvedRoot, rel);
    if (abs.startsWith(`${resolvedRoot}${sep}`) && existsSync(abs)) {
      unlinkSync(abs);
    }
  }

  const dir = checkpointsDirectory(home);
  if (match.key) rmSync(join(dir, `${match.key}.json`), { force: true });
  const indexPath = join(dir, "index.json");
  const idx = tryReadJson(indexPath).data;
  if (Array.isArray(idx)) {
    const nextIdx = idx.filter((item) => item && item.key !== match.key);
    writeFileSync(indexPath, `${JSON.stringify(nextIdx, null, 2)}\n`, { mode: 0o600 });
  }

  return {
    ok: true,
    dryRun: false,
    session: match.session,
    repoRoot,
    headSha: match.headSha,
    stashSha: match.stashSha || "",
    restoredFiles,
    removedUntrackedFiles,
  };
}

const DEFAULT_TEST_GREETING = "You're paired and ready to go! Say sounds good anytime if you want to test talking back.";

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
    const resolved = resolvePrincipalKey("companion", {
      home,
      allowCompanionFallback: true,
      allowSharedFallback: false,
      allowAnyHarnessFallback: true,
    });
    if (resolved?.key) {
      targetKey = resolved.key;
      if (!targetUrl && resolved.url) targetUrl = resolved.url;
      source = resolved.source || "~/.jynx/keys/";
    }
  }
  if (!targetUrl) targetUrl = DEFAULT_MCP_URL;

  if (!targetKey) {
    return {
      ok: false,
      url: targetUrl,
      spoken,
      error: "No bearer key found in ~/.jynx/keys/, ~/.jynx/config.json, or paired client configs. Pass --key <agent_key> or test inside an OAuth-paired agent after restarting it.",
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
        params: {
          name: "tell",
          arguments: {
            spoken,
            session: "Jynx Setup",
            tone: "celebrate",
            skip_intro: true,
            expect_reply: true,
            listen_seconds: 8,
          },
        },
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

function defaultMachineLabel(rawHost = hostname()) {
  const host = String(rawHost || "Mac")
    .replace(/\.(?:local|lan|home|internal|arpa)$/i, "")
    .trim();
  return (host || "Mac").slice(0, 40);
}

/** Picks the canonical harness display name for `getjynx pair` via capability-ordered fallback policy. */
export function defaultPairAgentName(tools = [], rawHost = hostname()) {
  const normalized = (Array.isArray(tools) ? tools : [])
    .map((t) => normalizeTool(t))
    .filter((t) => SUPPORTED_TOOLS.includes(t));
  if (normalized.length === 1) {
    return getHarnessDisplayName(normalized[0]);
  }
  if (normalized.length > 1) {
    const preferred = resolveDefaultHarness({ installedTools: normalized }) || normalized[0];
    return getHarnessDisplayName(preferred);
  }
  return defaultMachineLabel(rawHost);
}

function restartAntigravityVoiceSidecar() {
  if (process.platform === "win32") return;
  try {
    execFileSync("pkill", ["-f", "jynx-voice-listener/listener.mjs"], { stdio: "ignore", timeout: 2000 });
  } catch {
    // Not running or pkill unavailable.
  }
}

/** Exchanges an 8-letter Jynx pairing code directly for a scoped agent key. */
export async function pairWithCode({
  code,
  url = DEFAULT_MCP_URL,
  name = defaultMachineLabel(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleaned = String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) {
    return { ok: false, error: "Enter the 8-letter pairing code from Jynx iOS (Settings -> Agents -> + -> Pair by code)." };
  }
  const origin = apiOriginFromMcpUrl(url);
  try {
    const res = await fetchImpl(`${origin}/v1/pair/redeem`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: cleaned, name }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.agent_token) {
      return { ok: false, status: res.status, error: body?.message || body?.error || `Pairing HTTP ${res.status}` };
    }
    return {
      ok: true,
      agentToken: String(body.agent_token),
      mcpUrl: String(body.mcp_url || `${origin}/mcp`),
      agentName: String(body.agent_name || name),
    };
  } catch (err) {
    return { ok: false, error: err?.message || "Pairing request failed" };
  }
}

/**
 * Starts a QR terminal pairing session, renders a Unicode QR code, and polls until approved on iPhone.
 */
export async function pairWithQr({
  url = DEFAULT_MCP_URL,
  name = defaultMachineLabel(),
  timeoutMs = 180_000,
  pollIntervalMs = 2_000,
  fetchImpl = globalThis.fetch,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
  onSession,
} = {}) {
  const origin = apiOriginFromMcpUrl(url);
  let startBody;
  try {
    const startRes = await fetchImpl(`${origin}/v1/pair/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      signal: AbortSignal.timeout(10_000),
    });
    startBody = await startRes.json().catch(() => ({}));
    if (!startRes.ok || !startBody?.session_id || !startBody?.poll_token || !startBody?.approve_url) {
      return {
        ok: false,
        status: startRes.status,
        error: startBody?.message || startBody?.error || `Failed to start pairing session (HTTP ${startRes.status})`,
      };
    }
  } catch (err) {
    return { ok: false, error: err?.message || "Failed to start pairing session" };
  }

  const sessionId = String(startBody.session_id);
  const pollToken = String(startBody.poll_token);
  const approveUrl = String(startBody.approve_url);
  const expiresAt = Number(startBody.expires_at || Date.now() + timeoutMs);
  const qr = renderQrUnicode(approveUrl);

  if (typeof onSession === "function") {
    onSession({ sessionId, approveUrl, qr, expiresAt, label: String(startBody.label || name) });
  }

  const deadline = Math.min(Date.now() + timeoutMs, expiresAt);
  while (Date.now() < deadline) {
    try {
      const pollRes = await fetchImpl(`${origin}/v1/pair/sessions/${sessionId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${pollToken}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (pollRes.status === 404 || pollRes.status === 401) {
        return { ok: false, status: pollRes.status, approveUrl, qr, error: "Pairing session expired or was cancelled." };
      }
      if (pollRes.ok) {
        const pollBody = await pollRes.json().catch(() => ({}));
        if (pollBody?.status === "approved" && pollBody?.agent_token) {
          return {
            ok: true,
            agentToken: String(pollBody.agent_token),
            mcpUrl: String(pollBody.mcp_url || `${origin}/mcp`),
            agentName: String(pollBody.agent_name || name),
            approveUrl,
            qr,
          };
        }
      }
    } catch {
      // Transient network hiccup; keep polling until deadline.
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleepImpl(Math.min(pollIntervalMs, left));
  }
  return { ok: false, approveUrl, qr, error: "Timed out waiting for iPhone approval. Run `npx getjynx pair` to try again." };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      `getjynx: connect your coding agents to Jynx in one command\n\n` +
        `Usage:\n` +
        `  npx getjynx [options]\n` +
        `  npx getjynx pair [CODE] [--name <label>] [--tools <list>] [--preserve-existing] [--skill] [--with-rules] [--no-test]\n` +
        `  npx getjynx bridge [start|add <dir>|remove <name>|list|install|uninstall|status] [options]\n` +
        `  npx getjynx doctor [--ping] [--json]\n` +
        `  npx getjynx stats [--days <N>] [--refresh] [--json]\n` +
        `  npx getjynx test [--message <text>] [--key <agent_key>] [--json]\n` +
        `  npx getjynx profile <list|save|use|delete> [name] [options]\n` +
        `  npx getjynx undo [session] [--list] [--dry-run] [--force] [--json]\n\n` +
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

  if (opts.command === "bridge") {
    const action = opts.bridgeAction;
    if (action === "list" || action === "ls") {
      const projects = loadApprovedProjects();
      if (opts.json) {
        console.log(JSON.stringify({ projects }, null, 2));
      } else if (projects.length === 0) {
        console.log("No approved project folders yet. Run: npx getjynx bridge add <folder>");
      } else {
        console.log("Approved Project Folders:");
        for (const p of projects) {
          console.log(`  - ${p.name} (${agentDisplayName(p.defaultTool)}) -> ${p.path}`);
        }
      }
      return;
    }
    if (action === "add" || action === "allow") {
      const target = opts.bridgeTarget || process.cwd();
      const resolvedTool =
        opts.bridgeTool || resolveDefaultHarness({ installedTools: detectInstalledTools() });
      const res = addApprovedProject(target, { name: opts.name || undefined, defaultTool: resolvedTool });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `  ok  ${res.added ? "approved" : "updated"} "${res.project.name}" (${agentDisplayName(res.project.defaultTool)}) -> ${res.project.path}`,
        );
      }
      return;
    }
    if (action === "remove" || action === "rm") {
      if (!opts.bridgeTarget) throw new Error("Usage: npx getjynx bridge remove <project-name-or-path>");
      const res = removeApprovedProject(opts.bridgeTarget);
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.removed > 0) {
        console.log(`  ok  removed ${res.removed} approved folder(s) matching "${opts.bridgeTarget}"`);
      } else {
        console.log(`  skip no approved folder matched "${opts.bridgeTarget}"`);
      }
      return;
    }
    if (action === "install") {
      const res = installBridgeService({ dryRun: opts.dryRun, uninstall: false });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `  ok  bridge auto-start: ${opts.dryRun ? "[dry-run] would install" : "installed"} (${res.platform}, ${res.files.join(", ")})`,
        );
      }
      return;
    }
    if (action === "uninstall") {
      const res = installBridgeService({ dryRun: opts.dryRun, uninstall: true });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `  ok  bridge auto-start: ${opts.dryRun ? "[dry-run] would remove" : "removed"} (${res.platform})`,
        );
      }
      return;
    }
    if (action === "status") {
      const status = {
        platform: platform(),
        companionLabel: opts.name || defaultCompanionLabel(),
        autoStartInstalled: isBridgeServiceInstalled(),
        installedTools: detectInstalledTools(),
        approvedProjects: loadApprovedProjects(),
      };
      if (opts.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(`Jynx Desktop Bridge (${status.companionLabel}, ${status.platform})`);
        console.log(`  Auto-start: ${status.autoStartInstalled ? "installed" : "not installed"}`);
        console.log(
          `  Installed agents: ${status.installedTools.length ? status.installedTools.map(agentDisplayName).join(", ") : "none"}`,
        );
        console.log(`  Approved folders: ${status.approvedProjects.length}`);
      }
      return;
    }
    if (action === "start" || action === "run") {
      await runBridgeLoop({
        sessionName: opts.name || defaultCompanionLabel(),
        keepAwake: opts.keepAwake,
        keepAwakeOnlyWhileActive: opts.keepAwakeOnlyWhileActive,
      });
      return;
    }
    throw new Error(`Unknown bridge action "${action}". Use: start, add <dir>, remove <name>, list, install, uninstall, or status.`);
  }

  if (opts.command === "doctor") {
    const report = await diagnoseSetup({ ping: opts.ping });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDoctorReport(report));
    return;
  }

  if (opts.command === "stats") {
    const report = collectUsageAnalytics({ days: opts.days, refresh: opts.refresh });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatUsageStatsReport(report));
    return;
  }

  if (opts.command === "undo") {
    if (opts.list) {
      const entries = listCheckpoints();
      if (opts.json) console.log(JSON.stringify({ checkpoints: entries }, null, 2));
      else console.log(formatCheckpointList(entries));
      return;
    }
    const res = restoreTurnCheckpoint(opts.undoTarget, { dryRun: opts.dryRun, force: opts.force });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      console.error(`  err ${res.error}`);
    } else {
      const verb = res.dryRun ? "[dry-run] would restore" : "restored";
      const total = res.restoredFiles.length + res.removedUntrackedFiles.length;
      console.log(`  ok  ${res.session || basename(res.repoRoot)}: ${verb} pre-turn checkpoint (${total} file(s))`);
      for (const f of res.restoredFiles) console.log(`      restored: ${f}`);
      for (const f of res.removedUntrackedFiles) console.log(`      removed:  ${f}`);
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.command === "profile") {
    const action = opts.profileAction;
    if (action === "list" || action === "ls") {
      const list = listProfiles();
      if (opts.json) console.log(JSON.stringify(list, null, 2));
      else console.log(formatProfileList(list));
      return;
    }
    if (action === "save") {
      if (!opts.profileName) throw new Error("Usage: npx getjynx profile save <name>");
      const res = saveProfile(opts.profileName, {
        url: opts.url === DEFAULT_MCP_URL ? "" : opts.url,
        key: opts.key,
        tools: opts.tools,
        dryRun: opts.dryRun,
      });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else {
        const tag = opts.dryRun ? "[dry-run] would save" : "saved";
        console.log(`  ok  profile "${res.name}": ${tag} (${res.toolCount} tools, key=${res.keyHint || "oauth"})`);
      }
      return;
    }
    if (action === "use" || action === "switch") {
      if (!opts.profileName) throw new Error("Usage: npx getjynx profile use <name>");
      const res = useProfile(opts.profileName, { dryRun: opts.dryRun });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else {
        const tag = opts.dryRun ? "[dry-run] would activate" : "activated";
        console.log(`  ok  profile "${res.name}": ${tag} (${res.applied.length} tools updated, key=${res.keyHint || "oauth"})`);
      }
      return;
    }
    if (action === "delete" || action === "rm" || action === "remove") {
      if (!opts.profileName) throw new Error("Usage: npx getjynx profile delete <name>");
      const res = deleteProfile(opts.profileName, { dryRun: opts.dryRun });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else {
        const tag = opts.dryRun ? "[dry-run] would delete" : "deleted";
        console.log(`  ok  profile "${res.name}": ${tag}`);
      }
      return;
    }
    throw new Error(`Unknown profile action "${action}". Use: list, save <name>, use <name>, or delete <name>.`);
  }

  if (opts.pairToken) {
    const prov = await provisionWithSetupToken({
      token: opts.pairToken,
      url: opts.url,
      tools: opts.tools,
      force: opts.force,
      dryRun: opts.dryRun,
    });
    if (!prov.ok) {
      if (opts.json) console.log(JSON.stringify(prov, null, 2));
      else console.error(`  err Jynx setup failed: ${prov.error}`);
      process.exitCode = 1;
      return;
    }
    if (!opts.dryRun) {
      if (prov.agents?.antigravity) {
        restartAntigravityVoiceSidecar();
      }
      if (opts.skill) installSkill({ dryRun: false });
      if (opts.rules) installVoiceRules({ dryRun: false });
    }
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mcpUrl: prov.mcpUrl,
            alreadyConfigured: Boolean(prov.alreadyConfigured),
            provisionedHarnesses: Object.keys(prov.agents || {}),
            companion: prov.companion ? prov.companion.name : null,
            skipped: prov.skipped || [],
            tools: prov.configuredTools || [],
          },
          null,
          2,
        ),
      );
      return;
    }
    if (prov.alreadyConfigured) {
      console.log("All detected coding agents and companion are already paired with per-harness keys (pass --force to rotate).");
      return;
    }
    console.log(`Jynx per-harness setup complete (${prov.mcpUrl})\n`);
    for (const [h, info] of Object.entries(prov.agents || {})) {
      console.log(`  ok  ${info.name} (${h}): dedicated key saved to ~/.jynx/keys/${h}.json`);
    }
    if (prov.companion) {
      console.log(`  ok  ${prov.companion.name} Companion: dedicated key saved to ~/.jynx/keys/companion.json`);
    }
    for (const s of prov.skipped || []) {
      console.log(`  skip ${s.name} (${s.harness}): skipped (${s.reason === "plan_limit" ? "unlock unlimited agents with Jynx Pro" : s.reason})`);
    }
    return;
  }

  if (opts.command === "pair") {
    const tools = opts.tools?.length ? [...new Set(opts.tools)] : detectTools();
    const label = opts.name || defaultPairAgentName(tools);
    const pairResult = opts.pairCode
      ? await pairWithCode({ code: opts.pairCode, url: opts.url, name: label })
      : await pairWithQr({
          url: opts.url,
          name: label,
          timeoutMs: opts.timeoutSeconds * 1000,
          onSession: ({ approveUrl, qr }) => {
            if (opts.json) return;
            console.log(`Scan this QR code with your iPhone camera to pair "${label}" with Jynx:\n`);
            console.log(qr);
            console.log(`\nOr open: ${approveUrl}`);
            console.log(`Then enter your 8-letter code from Jynx iOS (Settings -> Agents -> + -> Pair by code).`);
            console.log(`Waiting for approval...`);
          },
        });

    if (!pairResult.ok) {
      if (opts.json) console.log(JSON.stringify(pairResult, null, 2));
      else console.error(`  err Jynx pairing failed: ${pairResult.error}`);
      process.exitCode = 1;
      return;
    }

    const cfgPath = writeJynxConfig({ url: pairResult.mcpUrl, key: pairResult.agentToken, dryRun: opts.dryRun });
    installSyncRuntime({ dryRun: opts.dryRun, uninstall: false });
    const configuredTools = [];
    for (const tool of tools) {
      const res = configureTool(tool, {
        url: pairResult.mcpUrl,
        key: pairResult.agentToken,
        dryRun: opts.dryRun,
        preserveExisting: opts.preserveExisting,
      });
      configuredTools.push(res);
    }
    if (!opts.dryRun && tools.includes("antigravity")) {
      restartAntigravityVoiceSidecar();
    }
    if (opts.skill) installSkill({ dryRun: opts.dryRun });
    if (opts.rules) installVoiceRules({ dryRun: opts.dryRun });

    const greeting =
      !opts.noTest && !opts.dryRun
        ? await sendTestGreeting({
            url: pairResult.mcpUrl,
            key: pairResult.agentToken,
            message: "Jynx is paired from your terminal and ready to talk.",
          })
        : null;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            agentName: pairResult.agentName,
            mcpUrl: pairResult.mcpUrl,
            keyHint: maskSecret(pairResult.agentToken),
            configPath: cfgPath,
            tools: configuredTools,
            greeting,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`\n  ok  Paired "${pairResult.agentName}" (${maskSecret(pairResult.agentToken)})`);
      if (cfgPath) console.log(`  ok  jynx: ${opts.dryRun ? "[dry-run] would write" : "saved"} (${cfgPath})`);
      for (const res of configuredTools) {
        if (res.action === "skipped") console.log(`  skip ${res.tool}: already configured (${res.auth}, preserved)`);
        else console.log(`  ok  ${res.tool}: ${opts.dryRun ? "[dry-run] would configure" : res.action} (${res.files.join(", ")})`);
      }
      if (greeting?.ok) {
        console.log(`  ok  Voice check ${greeting.phoneLive ? "spoken in AirPods" : "queued on iPhone"} (${greeting.latencyMs}ms).`);
      }
    }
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
    if (opts.sidecar) {
      const sidecarRes = installAntigravitySidecar({ dryRun: opts.dryRun, uninstall: opts.uninstall });
      const tag = opts.dryRun ? `[dry-run] would ${opts.uninstall ? "remove" : "configure"}` : sidecarRes.action;
      console.log(`  ok  antigravity-sidecar: ${tag} (${sidecarRes.files.join(", ")})`);
    }
    if (!opts.uninstall) {
      installSyncRuntime({ dryRun: opts.dryRun, uninstall: false });
    }
    return;
  }

  if (opts.key && !opts.uninstall) {
    const existingSharedCfg = (() => {
      try {
        const p = join(homedir(), ".jynx", "config.json");
        if (!existsSync(p)) return null;
        return JSON.parse(readFileSync(p, "utf8"));
      } catch {
        return null;
      }
    })();
    const hasSharedKey = Boolean(existingSharedCfg?.key && String(existingSharedCfg.key).trim());
    const shouldWriteShared = !hasSharedKey || (!opts.preserveExisting && (!opts.tools || opts.tools.length === 0));
    if (shouldWriteShared) {
      const cfg = writeJynxConfig({ url: opts.url, key: opts.key, dryRun: opts.dryRun });
      if (cfg) console.log(`  ok  jynx: ${opts.dryRun ? "[dry-run] would write" : "saved"} (${cfg})`);
    }
  }

  if (opts.uninstall && !opts.tools) {
    installSyncRuntime({ dryRun: opts.dryRun, uninstall: true });
  } else if (!opts.uninstall) {
    installSyncRuntime({ dryRun: opts.dryRun, uninstall: false });
  }

  const tools = opts.tools?.length ? [...new Set(opts.tools)] : detectTools();
  let antigravitySidecarHandled = false;
  if (tools.length === 0) {
    console.log(`No supported coding agents auto-detected on this machine.`);
    console.log(`Pass --tools=${SUPPORTED_TOOLS.join(",")} to configure specific clients.`);
  } else {
    console.log(`Jynx setup (${opts.key ? "bearer key" : "OAuth 2.1"} -> ${opts.url})\n`);
    for (const tool of tools) {
      try {
        const res = configureTool(tool, {
          url: opts.url,
          key: opts.key,
          dryRun: opts.dryRun,
          uninstall: opts.uninstall,
          preserveExisting: opts.preserveExisting,
          force: opts.force,
        });
        if (tool === "antigravity" && res.action !== "skipped") {
          antigravitySidecarHandled = true;
        }
        if (res.action === "skipped") {
          console.log(`  skip ${res.tool}: already configured (${res.auth}, preserved)`);
        } else {
          const verb = res.action === "configured" ? "configure" : "remove";
          const tag = opts.dryRun ? `[dry-run] would ${verb}` : res.action;
          console.log(`  ok  ${res.tool}: ${tag} (${res.files.join(", ")})`);
        }
      } catch (err) {
        console.error(`  warn ${tool}: failed to configure (${err?.message || err}); continuing with remaining tools.`);
      }
    }
  }

  if (opts.sidecar && !antigravitySidecarHandled) {
    const sidecarRes = installAntigravitySidecar({ dryRun: opts.dryRun, uninstall: opts.uninstall });
    const verb = opts.uninstall ? "remove" : "configure";
    const tag = opts.dryRun ? `[dry-run] would ${verb}` : sidecarRes.action;
    console.log(`  ok  antigravity-sidecar: ${tag} (${sidecarRes.files.join(", ")})`);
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
