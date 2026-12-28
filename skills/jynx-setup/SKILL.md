---
name: jynx-setup
description: >-
  Set up Jynx hands-free AirPods voice control across all coding agents on the
  user's machine (Claude Code, Antigravity, Codex CLI, Grok Build / Cursor,
  Windsurf, VS Code Copilot, Cline, Roo Code, Gemini CLI, OpenCode, Claude
  Desktop), install Claude Code voice permission hooks and the Jynx Mac Companion,
  add global rules so every agent proactively speaks through Jynx when the user
  is Live, and verify the end-to-end voice loop. Use whenever a user asks to
  set up, install, connect, configure, or troubleshoot Jynx.
---

# Jynx Setup & Voice Companion Skill

Connect every coding agent on the user's machine to **Jynx** (`https://api.getjynx.app/mcp`), the hands-free voice and summary-first chat layer that sits on top of existing harnesses (never replacing them) so parallel sessions stay calm, concise, and manageable away from the desk or beside it.

## Prerequisites
- The user has the **Jynx** iOS app installed (iOS 18+, no account required).
- Node.js 20+ for `npx` setup commands.
- macOS 14+ (optional) for the **Jynx Mac Companion** (Auto-Away desk presence, MacBook Notch / top-edge dock, per-session queueing, 2-tier failover, smart keep-awake, Option+Space Push-to-Talk, voice session launcher, local ROI stats, and webhook auto-fix), or Windows / WSL2 / Linux for the **Jynx Desktop Bridge** (`npx -y getjynx bridge`).

## Step 0: Quick Cold-Start Check (Ask Before Mutating)

Before editing configs on a fresh machine, check what the user already has ready:

1. Ask whether the user already has the **Jynx** iPhone app installed and open. If not, direct them to `https://getjynx.app/setup` to install the iOS app first (takes 10 seconds, zero account needed).
2. Ask how they want to pair (if they did not already paste a key):
   - **Fastest 1-scan VisionKit QR pairing:** Run `npx -y getjynx pair` and scan the terminal QR code inside the Jynx iPhone app's built-in VisionKit QR scanner (official-host allowlist + explicit confirmation).
   - **1-step key pairing:** Open **Jynx -> Settings -> Agents -> +** on iPhone, copy the agent key (`agt_...` or `jynx_...`), and paste it here.
   - **Zero-key OAuth 2.1 pairing:** No key needed in chat; each agent will prompt for a one-time 8-letter pairing code from the iPhone app.
   - **Per-agent distinct voices (optional Pro):** The user can create separate agent entries in **Settings -> Agents -> +** and pair each tool with its own key so Claude Code, Codex, and Antigravity speak in distinct voices.

## Step 1: Audit Existing Setup (Never Clobber Existing Keys)

Before modifying any config file, run `doctor` to inspect what is already installed, paired, and reachable without mutating anything:

```bash
npx -y getjynx doctor --ping
```

**Important:** Pass `--preserve-existing` (or `--tools <only-unconfigured-tools>`) to `npx getjynx` so an agent that is already paired with a working bearer key is never overwritten unless the user explicitly asks to re-pair it. However, if `doctor --ping` reports `401` or `phone_connected=false` (an orphaned key from an older/different iPhone inbox):
- If the user gave you a fresh key, omit `--preserve-existing` so the stale key is replaced with the new key.
- If the user did not give a key, warn them that their computer is still paired to a different/offline inbox and guide them to pair with their current iPhone via `npx -y getjynx pair` or **Agents -> Connect one agent manually**.

## Step 2: Connect Missing Agents via MCP

- **Fastest 1-step setup (when the user gave you a 10-minute setup token `jynx_setup_...` from Auto-Setup in the iPhone app):**
  ```bash
  npx -y getjynx --pair <SETUP_TOKEN> --skill --with-rules
  ```
  This single-use setup token provisions dedicated per-harness keys under `~/.jynx/keys/<harness>.json` (for example `antigravity.json`, `claude.json`, `codex.json`) plus `~/.jynx/keys/companion.json` for Jynx Mac / Desktop Bridge, writes non-secret metadata (`url` + `e2eePublicKey`) to `~/.jynx/config.json`, preserves any already-paired healthy keys on re-run, installs hooks + the `jynx-setup` skill, and adds the proactive voice rule across all detected agents in one command.

- **Single-agent setup (when the user gave you an individual agent key `agt_...` or `jynx_...`):**
  ```bash
  npx -y getjynx --key <USER_KEY> --preserve-existing --skill --with-rules
  ```
  (Because `--preserve-existing` is passed, agents already paired with their own separate keys stay intact while newly detected tools get wired automatically.)

- **Zero-key OAuth 2.1 pairing (when no key was provided):**
  ```bash
  npx -y getjynx --preserve-existing --skill --with-rules
  ```
  Or limit to specific missing tools with `--tools <comma-separated-missing-tools>`.
  Supported tool names: `claude`, `grok-build` (alias `cursor`), `codex`, `windsurf`, `vscode`, `cline`, `roo`, `gemini`, `antigravity`, `opencode`, `claude-desktop`.
  Then guide the user to open each newly configured agent (for example `/mcp` in Claude Code) and enter the 8-letter one-time pairing code shown in the Jynx iPhone app (**Settings -> Agents -> +**).

- **Per-agent distinct voices (optional Pro upgrade):**
  If the user wants each agent to speak in a different voice (for example Bella for Claude Code and George for Codex), instruct them to create a separate entry in the Jynx iPhone app (**Settings -> Agents -> +**) and pass that agent's key with `--tools <tool> --key <AGENT_KEY>`.

## Step 3: Install Hooks, Silent History Sync & Always-On Voice Listeners

- **Universal Session History Sync & Dynamic Harness Capabilities (automatic):** Local hooks and desktop sweeps silently sync recent conversational turns across Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, VS Code Copilot, Cline, and Roo Code (7-day retention, up to 60 turns/session, hardened secret redaction, optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption) and publish each harness's models, modes (Turbo, Fast Mode, Plan Mode), projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations via `PUT /v1/agent/capabilities` while preserving all existing user hooks.
- **MCP-Only / OAuth Clients (Windsurf, Claude Desktop, Custom MCP):** Call the `register_capabilities` MCP tool once per session and `sync_history` after key turns (part of Jynx's 9 MCP tools: `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, `register_capabilities`) so threads started without local hooks stay silently in sync too.
- **Antigravity Voice Sidecar (automatic):** Whenever `antigravity` is configured with `npx -y getjynx` (or run `npx -y getjynx --sidecar`), Jynx installs and enables `~/.gemini/config/sidecars/jynx-voice-listener/`. This native Antigravity sidecar runs in the background with zero LLM tokens while idle, enforces per-conversation FIFO queueing with pre-emptive `quotaInfo.remainingFraction` failover, listens on Antigravity's Jynx key, and wakes a real Antigravity conversation via `agentapi` the moment you speak to Antigravity through AirPods.
- **Claude Code Voice & Mid-Flight Steering Hooks:** If Claude Code is installed (`~/.claude` exists) and the user has paired Claude Code with a bearer key in `~/.claude.json` or `~/.jynx/config.json`, run:

```bash
npx -y getjynx --tools claude --preserve-existing
```

This installs or refreshes `~/.jynx/hook.mjs` and hooks Claude Code's `SessionStart`, `PermissionRequest`, `PreToolUse` (including `AskUserQuestion` option-picker routing and mid-flight steering injection), `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop` (plus `asyncRewake: true` background `Listen`), `PreCompact`, `Notification`, and `SessionEnd` events so permission prompts, multiple-choice option modals, mid-turn steering (`priority: "steer"` with local E2EE decryption preserving queued follow-ups), completions with file/line diff digests, and voice follow-ups work hands-free in AirPods when Live (while staying silent when active at the desk or not Live). Hooks also block silent auto-allow on edits outside the workspace, scrub secrets before payloads leave the machine, and record non-destructive pre-turn git checkpoints (recoverable by voice `"undo"` or `npx -y getjynx undo`). Tell the user to start a new Claude Code session for updated hooks to take effect.

## Step 4: Install & Pair Desktop Companion (macOS, Windows, WSL2 & Linux)

**On macOS 14+:** If `/Applications/Jynx Mac.app` is not installed, offer the user three paths:

1. **Homebrew Cask (recommended):**
   ```bash
   brew install --cask jynxapp/tap/jynx
   ```
2. **Guided auto-pair from iPhone:** Open **Jynx -> Settings -> Desktop Companion -> Send to Mac** and AirDrop the one-line install + pairing command to the Mac.
3. **Direct shell installer:**
   ```bash
   curl -fsSL https://getjynx.app/install-mac.sh | sh
   ```

After `Jynx Mac.app` opens in the menu bar, remind the user to click its menu bar icon and approve the specific local project folders they want voice-launching and webhook auto-fix to access. `Jynx Mac.app` also provides **Auto-Away** desk idle/lock detection (suppressing redundant mobile pushes while typing and activating Live mode when you step away), a native **MacBook Notch / floating top-edge dock** for live status and 1-click approvals, per-session FIFO queueing, automatic 2-tier failover & E2EE-safe cross-agent handoffs, and local subscription ROI powered by `npx getjynx stats`.

**On Windows 10/11, WSL2, or Linux:** Use the built-in **Jynx Desktop Bridge** (Auto-Away desk presence, per-session FIFO queueing, automatic 2-tier failover on `429`/`529`/quota errors, E2EE-safe cross-agent handoffs, smart keep-awake via Win32 `SetThreadExecutionState` or `systemd-inhibit`, voice session launcher in Windows Terminal / PowerShell / `tmux`, headless `--resume` tasks, 3-minute stall alerts, and webhook auto-fix):

```powershell
npx -y getjynx bridge add C:\path\to\repo --tool claude
npx -y getjynx bridge install
npx -y getjynx bridge
```

Windows users can also run `irm https://getjynx.app/install-windows.ps1 | iex` in PowerShell (full guide at `https://getjynx.app/windows`).

**Composable Automations, Curated Flow Gallery, Voice Flow Smith, Triage, Routing & Local ROI (`npx getjynx stats`):**
- **Curated 1-Tap Flow Gallery & Voice Flow Smith:** Install 20+ curated v2 DAG recipes in 1 tap (`FlowGalleryCatalog` + atomic `FlowStore.installBundle`) or describe a new automation aloud while Live so Voice **Flow Smith** compiles it straight into an editable v2 DAG Flow.
- **Unified Needs You Triage Queue & Granular Event Routing:** Review all urgent confirmations, open questions, Voice Gates, and action alerts in one priority-sorted triage queue (with snooze, Confirm Guard, 2-second undo, and pop-out approvals), configure per-agent/per-session timed mutes with urgent breakthrough and per-event delivery modes (`Speak`, `Silent Banner`, `Off`), and steer or queue active turns (`Steer now` vs `Queue next`).
- **100% Local Usage Analytics & 365-Day Heatmap:** Run `npx -y getjynx stats [--days <N>] [--refresh] [--json]` to calculate cross-harness token usage, API-equivalent value, prompt cache savings, and subscription ROI into `~/.jynx/usage-analytics.json` (`0o600`, strictly local and never uploaded), paired with the iOS on-device 365-day Aurora heatmap and Year/ROI card.
- **Reusable Automations & Branching Flows:** Save web/price watchers (with structured numeric/text extraction), coding harness prompts, auto-discovered Mac jobs, voice briefings, Voice Gates, HomeKit scenes, and outbound HTTP targets once, then wire them into branching DAG Flows with inline or saved Connections (schedules, HealthKit heart rate/sleep/workouts, geofences, AirPods/CarPlay, weather, Timed Delays, Comparison & AI Logic Gates, Parallel Split/Join).
- **`[FLOW_ACTION ... ttl_sec="N" created_at="ms"]`:** Structured cross-platform actions for `JynxMac` and `cli/bridge.mjs` (macOS, Windows, WSL2, Linux). TTL is enforced server-side and client-side so stale triggers never fire late. Supports `agent` (headless read-only `[VOICE_TASK]` or interactive `[AUTO_LAUNCH]`), `script` (argv-safe, allowlisted IDs only), and Darwin-only `imessage` (argv-safe `osascript` to any recipient configured in the automation, reporting delivery status back to the phone).
- **Zero-trust script allowlist (`~/.jynx/flow-allowlist.json`):** Maps `scripts` (by ID). Unlisted script IDs are always rejected.
- **Multi-slot APNs wakes (`watcher_wake`):** Expanded silent wake slots cover upcoming scheduled Flows plus mid-flow `Timed Delay` and `Wait for Webhook` deadlines so background runs resume reliably.
- **Named Webhooks & `flow_managed` buffering:** Create multiple named inbound webhooks (plus reusable outbound HTTP targets). `flow_managed` webhooks buffer unacknowledged events in the Worker and replay via WebSocket + silent APNs so mid-flow `Wait for Webhook` branches (`On Webhook | On Timeout`) never miss an event or double-alert.
- **Shareable Flow deep links (`jynx://flow/import`):** Sanitized `FlowBundle` sharing capped at 16 KB (strips webhook secrets, recreates entities/presets cleanly), disabled until reviewed, and URL-validated by `FlowSecurity.isSafePublicUrl`.

## Step 5: Add the Proactive "Talk Through Jynx When Live" Global Rule

Connecting MCP gives agents the tools, but adding a short global rule ensures every agent *proactively* checks `jynx.presence` and speaks through Jynx whenever the user is Live.

If `--with-rules` was already run in Step 2, verify the files were written. Otherwise, ask the user for confirmation and append this exact idempotent block (replace if markers already exist) to each applicable global rules file on their machine:

- **Claude Code:** `~/.claude/CLAUDE.md`
- **Codex CLI:** `~/.codex/AGENTS.md`
- **Gemini CLI:** `~/.gemini/GEMINI.md`
- **Grok Build / Cursor:** `~/.cursor/rules/jynx.mdc` (with `alwaysApply: true` frontmatter)
- **Antigravity:** `~/.gemini/config/AGENTS.md` (loaded automatically as Global Agent Rules)
- **Cline / Roo Code:** `~/Documents/Cline/Rules/jynx.md` / `~/.roo/rules/jynx.md`
- **Claude Desktop:** Guide the user to paste the rule under **Settings -> Profile -> Personal preferences**.

Rule block to install:

```markdown
<!-- BEGIN JYNX VOICE RULE -->
## Jynx Voice Companion
Before asking a question, requesting approval, or finishing a long task, call `jynx.presence`.
If the user is Live (or away from their desk):
- Always pass a short, speakable 2 to 4 word plain-English `session` name (e.g. `"Keep calls alive"`, `"Auth login fix"`) on every Jynx call instead of raw PR titles, issue IDs, or repo slugs.
- Call `jynx.status` with a short 3 to 5 word label (plus optional `progress` 0..1 and `step` like `"Step 2 of 4"`) only on meaningful phase changes or milestones (for example researching, editing files, running tests, building, or deploying), roughly every 10 to 20 seconds on longer tasks. Never spam rapid intermediate file reads or trivial steps. Status updates stay visual-only on the user's phone and Lock Screen by default without interrupting.
- Craft `spoken` like a smart teammate talking to the user while walking: 1 to 2 warm, natural plain-English sentences that are effortless to listen to. NEVER put git branch names, PR/issue numbers, commit SHAs, UUIDs, filenames/extensions, package versions, URLs, API paths, commands, markdown, or raw symbols (like `$-15`) in `spoken`; put all technical details in `text` (or `context`) for the screen, and optional 2 to 4 sentence spoken deep-dives in `spoken_details` for "tell me more".
- When the user is Live, NEVER open a desktop option-picker modal (such as `ask_question`, `AskUserQuestion`, `ask_user`, `request_user_input`, or `ask_followup_question`). Instead, send the question and its options directly to `jynx.ask` (passing `choices`, `recommend`, `choice_aliases`, `acks`, `reprompt`, `terms`, `skip_intro: true` when `spoken` introduces itself, and `listen_seconds`/`pause_seconds` sized to the question) followed by `jynx.get_answer` so the user can choose hands-free on Jynx.
- Call `jynx.tell` with a brief 1 to 2 sentence spoken update (optional `tone`: `"celebrate"`, `"heads_up"`, or `"blocked"`, plus `expect_reply: true` when inviting a reply or `false` for fire-and-forget) when a task finishes, tests fail, or a PR is ready.
- If this client connects over MCP without local Jynx hooks (such as Windsurf, Claude Desktop, or OAuth-only sessions), call `jynx.register_capabilities` once per session and `jynx.sync_history` after key turns so your mobile thread stays silently in sync.
If the user is not Live (or is in Quiet mode for non-urgent updates), stay quiet and reply normally on screen.
<!-- END JYNX VOICE RULE -->
```

## Step 6: Verify the End-to-End Voice Loop

Verify every piece actually works before finishing:

1. **Immediate CLI verification & spoken test (works even before restarting this agent):**
   ```bash
   npx -y getjynx doctor --ping
   npx -y getjynx test
   ```
   Confirm the configured tools show up and the live MCP relay ping succeeds. When paired with a key, ask the user to pop in their AirPods and tap **Go live** on iPhone so `npx -y getjynx test` speaks a test greeting right away!
2. **In-session voice check (if `jynx` MCP tools are already loaded in this session):**
   - Ask the user to pop in their AirPods and tap **Go live** in the Jynx iPhone app.
   - Call `jynx.presence` to verify the phone is connected and Live.
   - Send a brief test greeting via `jynx.tell` (for example: `"Jynx is all set up and every agent is ready to talk to you."`) and ask the user to confirm they heard it clearly.
3. **If `jynx` MCP tools are not yet visible in this session:**
   - Do not fail or retry missing tool calls. Use `npx -y getjynx test` above to send the test greeting immediately, then tell the user to restart/reload this agent (or run `/mcp` in Claude Code) so the new `jynx` tools load natively in-session.
4. Summarize which agents are connected, whether hooks/sidecar/Mac Companion were installed, which global rules were added, and any manual OAuth pairing or restart step left.

## Troubleshooting Quick Reference
- **Agent does not see `jynx` tools:** Restart the agent/IDE after editing its MCP config so it reloads servers, then verify with `npx -y getjynx doctor --ping`.
- **No sound when Live:** Confirm the iPhone is not muted on an unintended Bluetooth route, check **Jynx -> Settings -> Audio & Listening -> Speak test line**, and confirm the agent is paired to the same inbox as the phone.
- **Music sounds muddy in car or AirPods:** AirPods and CarPlay stay in stereo A2DP automatically. Under **Jynx -> Settings -> Audio & Listening -> During music**, choose **Wake word on** or **Duck music**.
- **Mac went to sleep mid-task:** Confirm **Jynx Mac Companion** is running in the macOS menu bar with Smart Keep-Awake enabled.
- **Guides & Docs:** Human setup guide at `https://getjynx.app/setup`, agent guide at `https://getjynx.app/setup.md`, full spec at `https://getjynx.app/llms-full.txt`, and support at `https://getjynx.app/support`.
