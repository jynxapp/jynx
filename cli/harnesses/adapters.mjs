import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { basename, join } from "node:path";
import { sessionHookStateFilePaths, vsCodeUserDir } from "../core/paths.mjs";
import {
  canonicalHarnessId,
  GENERIC_MCP,
  getFailoverModelChain,
  getHarness,
  HARNESSES,
  MCP_TOOLS,
} from "./registry.mjs";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function removeMatchingFilesRecursive(dir, predicate, maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !existsSync(dir)) return 0;
  let removed = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        removed += removeMatchingFilesRecursive(full, predicate, maxDepth, depth + 1);
      } else if (predicate(entry.name, full)) {
        rmSync(full, { force: true });
        removed += 1;
      }
    }
  } catch {
    // Non-fatal.
  }
  return removed;
}

function findMatchingFilesRecursive(rootDir, predicate, maxDepth = 5) {
  const matches = [];
  if (!existsSync(rootDir)) return matches;
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && predicate(ent.name, full)) matches.push(full);
    }
  };
  walk(rootDir, 0);
  return matches;
}

function removeJsonlSessionEntries(historyPath, sessionId) {
  if (!existsSync(historyPath) || !sessionId) return;
  try {
    const raw = readFileSync(historyPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const kept = [];
    let removed = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && (parsed.sessionId === sessionId || parsed.session_id === sessionId)) {
          removed = true;
          continue;
        }
      } catch {
        // Preserve unparseable lines.
      }
      kept.push(line);
    }
    if (removed) {
      writeFileSync(historyPath, kept.length > 0 ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
    }
  } catch {
    // Non-fatal.
  }
}

export function shellQuotePosix(value) {
  const singleLine = String(value ?? "").replace(/\0/g, "").replace(/\r\n|\r|\n/g, " ");
  return `'${singleLine.replace(/'/g, "'\\''")}'`;
}

export function shellQuotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Formats a PreToolUse deny response in the wire format expected by `harnessId`. */
export function formatPreToolDenyForHarness(
  harnessId,
  reason = "The user said stop by voice, through Jynx. Stop what you are doing now, say briefly where you got to, and wait for them.",
) {
  const id = canonicalHarnessId(harnessId) || GENERIC_MCP.id;
  if (id === "grok-build") {
    return { permission: "deny", userMessage: reason, agentMessage: reason };
  }
  if (id === "gemini" || id === "antigravity") {
    return { decision: "deny", reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/** Formats a workspace write-boundary decision for any hook-capable harness. */
export function formatWorkspaceWriteDecisionForHarness(harnessId, { decision, reason = "" }) {
  const id = canonicalHarnessId(harnessId) || GENERIC_MCP.id;
  if (id === "antigravity") {
    return reason ? { decision, reason } : { decision };
  }
  if (id === "gemini") {
    if (decision === "allow") return { decision: "allow" };
    if (decision === "deny") return { decision: "deny", reason };
    return null;
  }
  if (id === "grok-build") {
    if (decision === "allow") return { permission: "allow" };
    if (decision === "deny") return { permission: "deny", userMessage: reason, agentMessage: reason };
    return null;
  }
  if (id === "claude") {
    if (decision === "allow") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
        },
      };
    }
    if (decision === "deny") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
    }
    if (decision === "force_ask") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: reason,
        },
      };
    }
    return null;
  }
  if (decision === "deny") {
    return formatPreToolDenyForHarness(id, reason);
  }
  return null;
}

/** Formats a mid-flight steering hook output for any hook-capable harness. */
export function formatSteerOutputForHarness({
  harness = GENERIC_MCP.id,
  hookEventName = "PostToolUse",
  texts = [],
  isStopRedirect = false,
} = {}) {
  const id = canonicalHarnessId(harness) || GENERIC_MCP.id;
  const joined = (Array.isArray(texts) ? texts : [texts])
    .map((t) => String(t ?? "").trim())
    .filter(Boolean)
    .join(" ");
  if (!joined) return null;
  const message = `Mid-flight steering from user via Jynx: ${joined}`;
  const isPreTool = hookEventName === "PreToolUse" || hookEventName === "BeforeTool";

  if (id === "gemini") {
    const geminiEvent = isPreTool ? "BeforeTool" : "AfterTool";
    if (isPreTool && isStopRedirect) {
      return {
        decision: "deny",
        reason: `${message} Stop the pending tool call and follow this redirect immediately.`,
        hookSpecificOutput: {
          hookEventName: geminiEvent,
          additionalContext: message,
        },
        systemMessage: message,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName: geminiEvent,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  if (id === "grok-build") {
    if (isPreTool && isStopRedirect) {
      return {
        permission: "deny",
        userMessage: message,
        agentMessage: `${message} Stop the pending tool call and follow this redirect immediately.`,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  if (id === "antigravity") {
    if (isPreTool && isStopRedirect) {
      return {
        decision: "deny",
        reason: `${message} Stop the pending tool call and follow this redirect immediately.`,
        systemMessage: message,
      };
    }
    return {
      hookSpecificOutput: {
        hookEventName,
        additionalContext: message,
      },
      systemMessage: message,
    };
  }

  // Claude Code & generic-mcp default hook format
  if (isPreTool && isStopRedirect) {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${message} Stop the pending tool call and follow this redirect immediately.`,
      },
      systemMessage: message,
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: isPreTool ? "PreToolUse" : "PostToolUse",
      additionalContext: message,
    },
    systemMessage: message,
  };
}

const CLAUDE_DISALLOWED_JYNX_TOOLS = MCP_TOOLS.map((t) => `mcp__jynx__${t}`);

/** Builds headless CLI arguments for a harness, enforcing read-only sandboxes where supported. */
export function buildHeadlessArgsForHarness({
  tool,
  prompt,
  resumeSessionId = null,
  newSessionId = null,
  addDirs = [],
  effectiveSystemPrompt = "",
  meta = null,
  safeEffort = null,
}) {
  const id = canonicalHarnessId(tool) || String(tool || "").trim().toLowerCase();
  const safeModel = meta?.model || null;

  switch (id) {
    case "claude": {
      const args = resumeSessionId
        ? ["--resume", resumeSessionId]
        : newSessionId
          ? ["--session-id", newSessionId]
          : ["--no-session-persistence"];
      if (safeModel) args.push("--model", safeModel);
      if (safeEffort) args.push("--effort", safeEffort);
      for (const dir of Array.isArray(addDirs) ? addDirs : []) {
        if (typeof dir === "string" && dir.trim()) {
          args.push("--add-dir", dir.trim());
        }
      }
      const permMode =
        meta?.mode_values?.plan_mode === true || meta?.mode_values?.permissions === "plan" ? "plan" : "dontAsk";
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
        ...CLAUDE_DISALLOWED_JYNX_TOOLS,
        "--append-system-prompt",
        effectiveSystemPrompt,
        "--",
        prompt,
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
            ...(safeEffort ? ["-c", `model_reasoning_effort=${safeEffort}`] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ]
        : [
            "exec",
            "--sandbox",
            "read-only",
            ...(safeModel ? ["--model", safeModel] : []),
            ...(safeEffort ? ["-c", `model_reasoning_effort=${safeEffort}`] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ];
    case "gemini":
      return resumeSessionId
        ? [
            "--approval-mode",
            "plan",
            "--resume",
            resumeSessionId,
            ...(safeModel ? ["--model", safeModel] : []),
            "-p",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ]
        : [
            "--approval-mode",
            "plan",
            ...(safeModel ? ["--model", safeModel] : []),
            "-p",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ];
    case "opencode":
      return resumeSessionId
        ? [
            "run",
            "--session",
            resumeSessionId,
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ]
        : [
            "run",
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ];
    case "grok-build":
      return resumeSessionId
        ? [
            "--resume",
            resumeSessionId,
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ]
        : [
            ...(safeModel ? ["--model", safeModel] : []),
            "--",
            `${effectiveSystemPrompt}\n\nUser request: ${prompt}`,
          ];
    case "antigravity":
      return ["chat", "--mode", "agent", "--quiet", ...(safeModel ? ["--model", safeModel] : []), "--", prompt];
    default:
      return ["--", prompt];
  }
}

/** Builds an injection-safe interactive terminal launch command across Windows PowerShell and POSIX shells. */
export function buildInteractiveLaunchCommandForHarness({
  tool,
  dirPath,
  prompt = "",
  meta = null,
  safeEffort = null,
  plat = platform(),
}) {
  const id = canonicalHarnessId(tool);
  if (!id) {
    throw new Error(`Cannot launch unknown or unsupported harness: ${tool || "(none)"}`);
  }
  const hasControls = Boolean(meta?.model || meta?.effort || meta?.mode_values);
  const permValue = typeof meta?.mode_values?.permissions === "string" ? meta.mode_values.permissions : null;

  if (plat === "win32") {
    const dir = shellQuotePowerShell(dirPath);
    const p = shellQuotePowerShell(prompt);
    const modelFlag = meta?.model ? `--model ${shellQuotePowerShell(meta.model)} ` : "";
    const claudeEffortFlag = safeEffort ? `--effort ${shellQuotePowerShell(safeEffort)} ` : "";
    const codexEffortFlag = safeEffort ? `-c ${shellQuotePowerShell(`model_reasoning_effort=${safeEffort}`)} ` : "";
    const claudePermFlag =
      id === "claude"
        ? permValue && ["default", "acceptEdits", "plan", "auto"].includes(permValue)
          ? `--permission-mode ${shellQuotePowerShell(permValue)} `
          : meta?.mode_values?.plan_mode === true
            ? "--permission-mode plan "
            : ""
        : "";
    const codexPermFlag =
      id === "codex"
        ? permValue === "full-auto"
          ? "--full-auto "
          : permValue === "read-only"
            ? "-s read-only "
            : permValue === "on-request"
              ? "-a on-request "
              : ""
        : "";
    const geminiPermFlag =
      id === "gemini" && permValue && ["default", "auto_edit", "plan"].includes(permValue)
        ? `--approval-mode ${shellQuotePowerShell(permValue)} `
        : "";
    switch (id) {
      case "claude":
        return prompt
          ? hasControls
            ? `Set-Location -LiteralPath ${dir}; claude ${modelFlag}${claudeEffortFlag}${claudePermFlag}-- ${p}`
            : `Set-Location -LiteralPath ${dir}; claude ${p}`
          : `Set-Location -LiteralPath ${dir}; claude ${modelFlag}${claudeEffortFlag}${claudePermFlag}`.trimEnd();
      case "codex":
        return prompt
          ? hasControls
            ? `Set-Location -LiteralPath ${dir}; codex ${modelFlag}${codexEffortFlag}${codexPermFlag}-- ${p}`
            : `Set-Location -LiteralPath ${dir}; codex ${p}`
          : `Set-Location -LiteralPath ${dir}; codex ${modelFlag}${codexEffortFlag}${codexPermFlag}`.trimEnd();
      case "antigravity":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; if (Get-Command agy -ErrorAction SilentlyContinue) { agy ${modelFlag}-- ${p} } else { antigravity . }`
          : `Set-Location -LiteralPath ${dir}; if (Get-Command agy -ErrorAction SilentlyContinue) { agy ${modelFlag}. } else { antigravity . }`;
      case "grok-build":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; if (Get-Command agent -ErrorAction SilentlyContinue) { agent ${modelFlag}-- ${p} } elseif (Get-Command cursor-agent -ErrorAction SilentlyContinue) { cursor-agent ${modelFlag}-- ${p} } else { cursor . }`
          : `Set-Location -LiteralPath ${dir}; cursor .`;
      case "gemini":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; gemini ${modelFlag}${geminiPermFlag}-i ${p}`
          : `Set-Location -LiteralPath ${dir}; gemini ${modelFlag}${geminiPermFlag}`.trimEnd();
      case "opencode":
        return prompt
          ? `Set-Location -LiteralPath ${dir}; opencode run ${modelFlag}-- ${p}`
          : `Set-Location -LiteralPath ${dir}; opencode ${modelFlag}`.trimEnd();
      case "windsurf":
        return `Set-Location -LiteralPath ${dir}; windsurf .`;
      case "vscode":
      case "cline":
      case "roo":
        return `Set-Location -LiteralPath ${dir}; code .`;
      case "claude-desktop":
        return `Set-Location -LiteralPath ${dir}; if (Test-Path "$env:LOCALAPPDATA\\AnthropicClaude\\claude.exe") { & "$env:LOCALAPPDATA\\AnthropicClaude\\claude.exe" } else { Start-Process 'claude:' }`;
      default:
        throw new Error(`No interactive launch command for harness: ${id}`);
    }
  }

  const dir = shellQuotePosix(dirPath);
  const p = shellQuotePosix(prompt);
  const modelFlag = meta?.model ? `--model ${shellQuotePosix(meta.model)} ` : "";
  const claudeEffortFlag = safeEffort ? `--effort ${shellQuotePosix(safeEffort)} ` : "";
  const codexEffortFlag = safeEffort ? `-c ${shellQuotePosix(`model_reasoning_effort=${safeEffort}`)} ` : "";
  const claudePermFlag =
    id === "claude"
      ? permValue && ["default", "acceptEdits", "plan", "auto"].includes(permValue)
        ? `--permission-mode ${shellQuotePosix(permValue)} `
        : meta?.mode_values?.plan_mode === true
          ? "--permission-mode plan "
          : ""
      : "";
  const codexPermFlag =
    id === "codex"
      ? permValue === "full-auto"
        ? "--full-auto "
        : permValue === "read-only"
          ? "-s read-only "
          : permValue === "on-request"
            ? "-a on-request "
            : ""
      : "";
  const geminiPermFlag =
    id === "gemini" && permValue && ["default", "auto_edit", "plan"].includes(permValue)
      ? `--approval-mode ${shellQuotePosix(permValue)} `
      : "";
  const agyFallback = plat === "darwin" ? "open -a Antigravity ." : "antigravity .";
  const grokMacFallback = "([ -d '/Applications/Grok Build.app' ] && open -a 'Grok Build' . || open -a Cursor .)";
  const grokFallback = plat === "darwin" ? grokMacFallback : "cursor .";

  switch (id) {
    case "claude":
      return prompt
        ? hasControls
          ? `cd ${dir} && claude ${modelFlag}${claudeEffortFlag}${claudePermFlag}-- ${p}`
          : `cd ${dir} && claude ${p}`
        : `cd ${dir} && claude ${modelFlag}${claudeEffortFlag}${claudePermFlag}`.trimEnd();
    case "codex":
      return prompt
        ? hasControls
          ? `cd ${dir} && codex ${modelFlag}${codexEffortFlag}${codexPermFlag}-- ${p}`
          : `cd ${dir} && codex ${p}`
        : `cd ${dir} && codex ${modelFlag}${codexEffortFlag}${codexPermFlag}`.trimEnd();
    case "antigravity":
      return prompt
        ? `cd ${dir} && (command -v agy >/dev/null 2>&1 && agy ${modelFlag}-- ${p} || ${agyFallback})`
        : `cd ${dir} && (command -v agy >/dev/null 2>&1 && agy ${modelFlag}. || ${agyFallback})`;
    case "grok-build":
      return prompt
        ? `cd ${dir} && (command -v agent >/dev/null 2>&1 && agent ${modelFlag}-- ${p} || (command -v cursor-agent >/dev/null 2>&1 && cursor-agent ${modelFlag}-- ${p} || ${grokFallback}))`
        : `cd ${dir} && (command -v cursor >/dev/null 2>&1 && cursor . || ${grokFallback})`;
    case "gemini":
      return prompt
        ? `cd ${dir} && gemini ${modelFlag}${geminiPermFlag}-i ${p}`
        : `cd ${dir} && gemini ${modelFlag}${geminiPermFlag}`.trimEnd();
    case "opencode":
      return prompt
        ? `cd ${dir} && opencode run ${modelFlag}-- ${p}`
        : `cd ${dir} && opencode ${modelFlag}`.trimEnd();
    case "windsurf":
      return plat === "darwin"
        ? `cd ${dir} && (command -v windsurf >/dev/null 2>&1 && windsurf . || open -a Windsurf .)`
        : `cd ${dir} && windsurf .`;
    case "vscode":
    case "cline":
    case "roo":
      return plat === "darwin"
        ? `cd ${dir} && (command -v code >/dev/null 2>&1 && code . || open -a 'Visual Studio Code' .)`
        : `cd ${dir} && code .`;
    case "claude-desktop":
      return plat === "darwin"
        ? `cd ${dir} && open -a Claude`
        : `cd ${dir} && (command -v claude-desktop >/dev/null 2>&1 && claude-desktop || claude)`;
    default:
      throw new Error(`No interactive launch command for harness: ${id}`);
  }
}

/** Cleans up canonical hook state files (`stop-<id>.json`, `name-<id>.txt`, legacy prefixes) and harness session files. */
export function cleanupNativeSessionForHarness({ tool, id, home = homedir() }) {
  const safeTool = canonicalHarnessId(tool) || String(tool || "").trim().toLowerCase();
  const safeId = String(id || "").trim();
  if (!safeTool || !SAFE_SESSION_ID_RE.test(safeId) || safeId === "." || safeId === "..") return 0;

  let removed = 0;
  const jynxDir = join(home, ".jynx");
  for (const p of sessionHookStateFilePaths(safeId, jynxDir)) {
    if (existsSync(p)) {
      rmSync(p, { force: true });
      removed += 1;
    }
  }

  if (safeTool === "claude") {
    const claudeProjects = join(home, ".claude", "projects");
    if (existsSync(claudeProjects)) {
      for (const entry of readdirSync(claudeProjects, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const projDir = join(claudeProjects, entry.name);
        for (const f of readdirSync(projDir, { withFileTypes: true })) {
          if (f.name === `${safeId}.jsonl` || f.name.startsWith(`${safeId}.`)) {
            rmSync(join(projDir, f.name), { recursive: true, force: true });
            removed += 1;
          }
        }
      }
    }
    for (const sub of ["session-env", "file-history"]) {
      const target = join(home, ".claude", sub, safeId);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
        removed += 1;
      }
    }
    removeJsonlSessionEntries(join(home, ".claude", "history.jsonl"), safeId);
  } else if (safeTool === "codex") {
    removed += removeMatchingFilesRecursive(join(home, ".codex", "sessions"), (name) => name.includes(safeId));
    removed += removeMatchingFilesRecursive(join(home, ".codex", "archived_sessions"), (name) => name.includes(safeId));
    removeJsonlSessionEntries(join(home, ".codex", "history.jsonl"), safeId);
  } else if (safeTool === "gemini") {
    const geminiTmp = join(home, ".gemini", "tmp");
    if (existsSync(geminiTmp)) {
      for (const entry of readdirSync(geminiTmp, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        removed += removeMatchingFilesRecursive(join(geminiTmp, entry.name, "chats"), (name) => name.includes(safeId), 2);
      }
    }
  } else if (safeTool === "opencode") {
    removed += removeMatchingFilesRecursive(join(home, ".local", "share", "opencode", "storage", "session"), (name) => name.includes(safeId));
    removed += removeMatchingFilesRecursive(join(home, ".local", "share", "opencode", "storage", "message"), (name) => name.includes(safeId));
  } else if (safeTool === "grok-build") {
    removed += removeMatchingFilesRecursive(join(home, ".cursor", "chats"), (name) => name.includes(safeId));
    removed += removeMatchingFilesRecursive(join(home, ".cursor", "projects"), (name) => name.includes(safeId), 4);
  }
  return removed;
}

/** Mirrors Jynx archive/unarchive natively for harnesses with an on-disk archive representation (Codex, OpenCode). */
export function setNativeSessionArchivedForHarness({ tool, id, archived = true, home = homedir() }) {
  const safeTool = canonicalHarnessId(tool) || String(tool || "").trim().toLowerCase();
  const safeId = String(id || "").trim();
  if (!safeTool || !SAFE_SESSION_ID_RE.test(safeId) || safeId === "." || safeId === "..") return 0;

  let updated = 0;
  if (safeTool === "codex") {
    const sessionsDir = join(home, ".codex", "sessions");
    const archivedDir = join(home, ".codex", "archived_sessions");
    if (archived) {
      const files = findMatchingFilesRecursive(sessionsDir, (name) => name.endsWith(".jsonl") && name.includes(safeId));
      for (const src of files) {
        try {
          mkdirSync(archivedDir, { recursive: true, mode: 0o700 });
          renameSync(src, join(archivedDir, basename(src)));
          updated += 1;
        } catch {
          // Non-fatal.
        }
      }
    } else {
      const files = findMatchingFilesRecursive(archivedDir, (name) => name.endsWith(".jsonl") && name.includes(safeId));
      for (const src of files) {
        try {
          const base = basename(src);
          const dateMatch = /rollout-(\d{4})-(\d{2})-(\d{2})/.exec(base);
          const now = new Date();
          const yyyy = dateMatch ? dateMatch[1] : String(now.getUTCFullYear());
          const mm = dateMatch ? dateMatch[2] : String(now.getUTCMonth() + 1).padStart(2, "0");
          const dd = dateMatch ? dateMatch[3] : String(now.getUTCDate()).padStart(2, "0");
          const targetDir = join(sessionsDir, yyyy, mm, dd);
          mkdirSync(targetDir, { recursive: true, mode: 0o700 });
          renameSync(src, join(targetDir, base));
          updated += 1;
        } catch {
          // Non-fatal.
        }
      }
    }
  } else if (safeTool === "opencode") {
    const sessRoot = join(home, ".local", "share", "opencode", "storage", "session");
    const files = findMatchingFilesRecursive(sessRoot, (name) => name === `${safeId}.json`, 2);
    for (const file of files) {
      try {
        const doc = JSON.parse(readFileSync(file, "utf8"));
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
        const time = doc.time && typeof doc.time === "object" && !Array.isArray(doc.time) ? { ...doc.time } : {};
        if (archived) {
          time.archived = Date.now();
          doc.time = time;
        } else {
          delete time.archived;
          doc.time = time;
          if ("archived" in doc) delete doc.archived;
        }
        writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
        updated += 1;
      } catch {
        // Non-fatal.
      }
    }
  }
  return updated;
}

function makeAdapter(spec) {
  const id = spec.id;
  const caps = spec.capabilities || {};
  return Object.freeze({
    id,
    displayName: spec.displayName,
    shortName: spec.shortName,
    spec,
    capabilities: caps,
    setup: spec.setup || {},
    detection: spec.detection || {},
    supportsHeadless: Boolean(caps.supportsHeadless),
    supportsRemoteLaunch: Boolean(caps.supportsRemoteLaunch),
    hasNativeHooks: Boolean(caps.hasNativeHooks),
    ownsSessionLifecycle: Boolean(caps.ownsSessionLifecycle),
    isRemoteMcpOnly: Boolean(caps.isRemoteMcpOnly),
    supportsAttachments: Boolean(caps.supportsAttachments),
    getFailoverModels: () => getFailoverModelChain(id),
    formatPreToolDeny: (reason) => formatPreToolDenyForHarness(id, reason),
    formatSteerOutput: (opts) => formatSteerOutputForHarness({ ...opts, harness: id }),
    formatWorkspaceWriteOutput: (opts) => formatWorkspaceWriteDecisionForHarness(id, opts),
    buildHeadlessArgs: (opts) => buildHeadlessArgsForHarness({ ...opts, tool: id }),
    buildInteractiveLaunchCommand: (opts) => buildInteractiveLaunchCommandForHarness({ ...opts, tool: id }),
    cleanupNativeSession: ({ id: sessionId, home }) => cleanupNativeSessionForHarness({ tool: id, id: sessionId, home }),
    setNativeSessionArchived: ({ id: sessionId, archived, home }) =>
      setNativeSessionArchivedForHarness({ tool: id, id: sessionId, archived, home }),
    vsCodeUserDir,
  });
}

const ADAPTER_MAP = new Map(HARNESSES.map((h) => [h.id, makeAdapter(h)]));
export const GENERIC_MCP_ADAPTER = makeAdapter(GENERIC_MCP);

/** Returns the harness adapter for any canonical ID/alias, falling back cleanly to the first-class `generic-mcp` adapter. */
export function getHarnessAdapter(rawId) {
  const spec = getHarness(rawId);
  if (spec && ADAPTER_MAP.has(spec.id)) return ADAPTER_MAP.get(spec.id);
  return GENERIC_MCP_ADAPTER;
}

export function listHarnessAdapters() {
  return [...ADAPTER_MAP.values()];
}
