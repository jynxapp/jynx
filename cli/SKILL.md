---
name: jynx-setup
description: >-
  Set up Jynx hands-free AirPods voice control across all coding agents on the
  user's machine (Claude Code, Antigravity, Codex CLI, Grok Build / Cursor,
  Windsurf, VS Code Copilot, Gemini CLI, OpenCode, Claude Desktop), install
  Claude Code voice permission hooks and the Jynx Mac Companion, add global
  rules so every agent proactively speaks through Jynx when the user is Live,
  and verify the end-to-end voice loop. Use whenever a user asks to set up,
  install, connect, configure, or troubleshoot Jynx.
---

# Jynx Setup & Voice Companion Skill

Connect every coding agent on the user's machine to **Jynx** (`https://api.getjynx.app/mcp`) so agents automatically speak updates and ask for approvals in the user's AirPods, Apple Watch, or CarPlay whenever the user is Live.

## Prerequisites
- The user has the **Jynx** iOS app installed (iOS 18+, no account required).
- Node.js 20+ for `npx` setup commands.
- macOS 14+ (optional) for the **Jynx Mac Companion** (smart keep-awake, voice session launcher, and webhook auto-fix).

## Step 1: Audit Existing Setup (Never Clobber Existing Keys)

Before modifying any config file, inspect what is already installed and paired:

```bash
npx -y getjynx --dry-run
ls -la ~/.jynx /Applications/"Jynx Mac.app" 2>/dev/null || true
```

Check whether any detected client already has a `jynx` MCP entry with a bearer `Authorization` header (for example in `~/.claude.json`, `~/.gemini/config/mcp_config.json`, `~/.cursor/mcp.json`, `~/.codex/config.toml`, or `~/Library/Application Support/Claude/claude_desktop_config.json`).

**Important:** Do NOT overwrite an agent that is already paired with a working bearer key unless the user explicitly asks to re-pair it. Pass `--tools <only-unconfigured-tools>` to `npx getjynx` instead.

## Step 2: Connect Missing Agents via MCP

- **Fastest 1-step setup (when the user gave you a Jynx key `agt_...` or `jynx_...` from the iPhone app):**
  ```bash
  npx -y getjynx --key <USER_KEY> --skill --with-rules
  ```
  (If some agents are already paired with their own separate keys, pass `--tools <only-unconfigured-tools>` alongside `--key <USER_KEY> --skill --with-rules` so existing keys stay intact.)
  This automatically wires MCP, installs hooks + `~/.jynx/config.json`, installs the `jynx-setup` skill, and adds the proactive voice rule across all detected agents in one command.

- **Zero-key OAuth 2.1 pairing (when no key was provided):**
  ```bash
  npx -y getjynx --tools <comma-separated-missing-tools> --skill --with-rules
  ```
  Supported tool names: `claude`, `grok-build` (alias `cursor`), `codex`, `windsurf`, `vscode`, `gemini`, `antigravity`, `opencode`, `claude-desktop`.
  Then guide the user to open each newly configured agent (for example `/mcp` in Claude Code) and enter the 8-letter one-time pairing code shown in the Jynx iPhone app (**Settings -> Agents -> +**).

- **Per-agent distinct voices (optional Pro upgrade):**
  If the user wants each agent to speak in a different voice (for example Bella for Claude Code and George for Codex), instruct them to create a separate entry in the Jynx iPhone app (**Settings -> Agents -> +**) and pass that agent's key with `--key <AGENT_KEY>`.

## Step 3: Install Hooks & Always-On Voice Listeners

- **Antigravity Voice Sidecar (automatic):** Whenever `antigravity` is configured with `npx -y getjynx` (or run `npx -y getjynx --sidecar`), Jynx installs and enables `~/.gemini/config/sidecars/jynx-voice-listener/`. This native Antigravity sidecar runs in the background with zero LLM tokens while idle, listens on Antigravity's Jynx key, and wakes a real Antigravity conversation via `agentapi` the moment you speak to Antigravity through AirPods.
- **Claude Code Voice Hooks:** If Claude Code is installed (`~/.claude` exists) and the user has paired Claude Code with a bearer key in `~/.claude.json` or `~/.jynx/config.json`, run:

```bash
npx -y jynx-claude-code
```

This installs or refreshes `~/.jynx/hook.mjs` and hooks Claude Code's `PermissionRequest`, `PreToolUse`, `UserPromptSubmit`, `Stop` (plus background `Listen`), `PreCompact`, `Notification`, and `SessionEnd` events so permission prompts, completions, and voice follow-ups speak in the user's AirPods when Live (while staying silent if the user touched the keyboard/mouse within the last 20 seconds or is not Live). Tell the user to start a new Claude Code session for updated hooks to take effect.

## Step 4: Install & Pair Jynx Mac Companion (macOS 14+)

If `/Applications/Jynx Mac.app` is not installed on macOS, offer the user two paths:

1. **Guided auto-pair from iPhone (easiest):** Open **Jynx -> Settings -> Mac Companion -> Send to Mac** and AirDrop the one-line install + pairing command to the Mac.
2. **Direct Terminal install:**
   ```bash
   curl -fsSL https://getjynx.app/install-mac.sh | sh
   ```

After `Jynx Mac.app` opens in the menu bar, remind the user to click its menu bar icon and approve the specific local project folders they want voice-launching and webhook auto-fix to access.

## Step 5: Add the Proactive "Talk Through Jynx When Live" Global Rule

Connecting MCP gives agents the tools, but adding a short global rule ensures every agent *proactively* checks `jynx.presence` and speaks through Jynx whenever the user is Live.

Ask the user for confirmation, then append this exact idempotent block (replace if markers already exist) to each applicable global rules file on their machine:

- **Claude Code:** `~/.claude/CLAUDE.md`
- **Codex CLI:** `~/.codex/AGENTS.md`
- **Gemini CLI:** `~/.gemini/GEMINI.md`
- **Grok Build / Cursor:** `~/.cursor/rules/jynx.mdc` (with `alwaysApply: true` frontmatter)
- **Antigravity:** `~/.gemini/config/AGENTS.md` (loaded automatically as Global Agent Rules)
- **Claude Desktop:** Guide the user to paste the rule under **Settings -> Profile -> Personal preferences**.

Rule block to install:

```markdown
<!-- BEGIN JYNX VOICE RULE -->
## Jynx Voice Companion
Before asking a question, requesting approval, or finishing a long task, call `jynx.presence`.
If the user is Live (or away from their desk):
- Call `jynx.status` with a short 3 to 5 word label while working on multi-step tasks.
- Call `jynx.ask` followed by `jynx.get_answer` for decisions or approvals instead of waiting silently on screen. Keep spoken prompts to 1 to 2 natural sentences; pass code diffs or details in structured context rather than reading them aloud.
- Call `jynx.tell` with a brief 1 to 2 sentence spoken update when a task finishes, tests fail, or a PR is ready.
- Never read raw markdown, backticks, or full file paths aloud.
If the user is not Live (or is in Quiet mode for non-urgent updates), stay quiet and reply normally on screen.
<!-- END JYNX VOICE RULE -->
```

## Step 6: Verify the End-to-End Voice Loop

Verify every piece actually works before finishing:

1. Confirm `jynx` MCP tools (`tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`) are available in the active agent session.
2. Ask the user to pop in their AirPods and tap **Go live** in the Jynx iPhone app.
3. Call `jynx.presence` to verify the phone is connected and Live.
4. Send a brief test greeting via `jynx.tell` (for example: `"Jynx is all set up and every agent is ready to talk to you."`) and ask the user to confirm they heard it clearly.
5. Summarize which agents are connected, which global rules were added, and any manual OAuth pairing step left (such as restarting Claude Desktop or running `/mcp`).

## Troubleshooting Quick Reference
- **Agent does not see `jynx` tools:** Restart the agent/IDE after editing its MCP config so it reloads servers.
- **No sound when Live:** Confirm the iPhone is not muted on an unintended Bluetooth route, check **Jynx -> Settings -> Test AirPods & Voice**, and confirm the agent is paired to the same inbox as the phone.
- **Music sounds muddy in car or AirPods:** Enable **Auto-Stereo A2DP** in Jynx Settings (keeps Spotify/YouTube Music in stereo A2DP while Jynx waits).
- **Mac went to sleep mid-task:** Confirm **Jynx Mac Companion** is running in the macOS menu bar with Smart Keep-Awake enabled.
- **Full docs:** `https://getjynx.app/llms-full.txt` and `https://getjynx.app/support`.
