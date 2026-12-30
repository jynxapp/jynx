---
name: jynx-setup
description: >-
  Set up Jynx hands-free AirPods voice control across all coding agents on the
  user's machine (Claude Code, Antigravity, Codex, Grok Build / Cursor,
  Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude
  Desktop), install voice permission hooks across hook-capable harnesses and set
  up the Jynx Mac Companion or Desktop Bridge, add global rules so every agent
  proactively speaks through Jynx when the user is Live, and verify the
  end-to-end voice loop. Use whenever a user asks to set up, install, connect,
  configure, or troubleshoot Jynx.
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
2. Ask how they want to pair (if they did not already paste a setup token or key):
   - **Recommended 1-command per-harness setup (`--pair`):** Open **Jynx -> Settings -> Agents -> + -> 1-Command Setup** on iPhone to copy a 10-minute single-use setup token (`jynx_setup_...`) and run `npx -y getjynx --pair <SETUP_TOKEN> --skill --with-rules`. This provisions isolated per-harness keys (`~/.jynx/keys/<harness>.json`) plus a dedicated Desktop Companion key (`~/.jynx/keys/companion.json`) and leaves `~/.jynx/config.json` non-secret.
   - **Fastest 1-scan VisionKit QR pairing:** Run `npx -y getjynx pair` and scan the terminal QR code inside the Jynx iPhone app's built-in VisionKit QR scanner (official-host allowlist + explicit confirmation).
   - **Single-agent key pairing:** Open **Jynx -> Settings -> Agents -> +** on iPhone, copy an agent key (`agt_...` or `jynx_...`), and pass `--key <AGENT_KEY>`.
   - **Zero-key OAuth 2.1 pairing:** No key needed in chat; each agent will prompt for a one-time 8-letter pairing code from the iPhone app.

## Step 1: Audit Existing Setup (Never Clobber Existing Keys)

Before modifying any config file, run `doctor` to inspect what is already installed, paired, and reachable without mutating anything:

```bash
npx -y getjynx doctor --ping
```

**Important:** Pass `--preserve-existing` (or `--tools <only-unconfigured-tools>`) to `npx getjynx` so an agent that is already paired with its own bearer key is never overwritten unless the user explicitly asks to re-pair it.

## Step 2: Connect Missing Agents via MCP

- **Recommended 1-command per-harness setup (when the user gave you a setup token `jynx_setup_...` from the iPhone app):**
  ```bash
  npx -y getjynx --pair <SETUP_TOKEN> --skill --with-rules
  ```
  Provisions isolated keys under `~/.jynx/keys/<harness>.json` and `~/.jynx/keys/companion.json` without overwriting already-paired harnesses (pass `--force` to rotate existing keys).

- **Single-key setup (when the user gave you an agent key `agt_...` or `jynx_...`):**
  ```bash
  npx -y getjynx --key <USER_KEY> --preserve-existing --skill --with-rules
  ```
  (Because `--preserve-existing` is passed, agents already paired with their own separate keys stay intact while newly detected tools get wired automatically.)
  This automatically wires MCP, installs hooks + `~/.jynx/config.json`, installs the `jynx-setup` skill, and adds the proactive voice rule across all detected agents in one command.

- **Zero-key OAuth 2.1 pairing (when no token or key was provided):**
  ```bash
  npx -y getjynx --preserve-existing --skill --with-rules
  ```
  Or limit to specific missing tools with `--tools <comma-separated-missing-tools>`.
  Supported tool names: `claude`, `antigravity`, `codex`, `grok-build` (aliases `cursor`, `grok`), `gemini`, `opencode`, `windsurf`, `vscode`, `cline`, `roo`, `claude-desktop`.
  Then guide the user to open each newly configured agent (for example `/mcp` in Claude Code) and enter the 8-letter one-time pairing code shown in the Jynx iPhone app (**Settings -> Agents -> +**).

- **Per-agent distinct voices (optional Pro upgrade):**
  `--pair <SETUP_TOKEN>` automatically gives each installed harness its own agent entry so you can assign distinct voices (for example Bella for Claude Code, George for Codex, and Aria for Grok Build). To add one harness manually later, create an entry in **Settings -> Agents -> +** and run `npx -y getjynx --tools <tool> --key <AGENT_KEY>`.

## Step 3: Install Hooks, Silent History Sync & Always-On Voice Listeners

- **Universal Session History Sync & Dynamic Harness Capabilities (automatic):** Local hooks and desktop sweeps silently sync recent conversational turns across Claude Code, Antigravity, Codex, Grok Build (Cursor), Gemini CLI, OpenCode, VS Code Copilot, Cline, Roo Code, and Windsurf (7-day retention, up to 60 turns/session, hardened secret redaction, optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption) and publish each harness's models, modes, projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations via `PUT /v1/agent/capabilities` while preserving all existing user hooks.
- **MCP-Only / OAuth Clients (Claude Desktop, Custom MCP):** Call the `register_capabilities` MCP tool once per session and `sync_history` after key turns (part of Jynx's 9 MCP tools: `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, `register_capabilities`) so threads started without local hooks stay silently in sync too.
- **Native Voice & Mid-Flight Steering Hooks (Claude Code, Grok Build, Codex, Gemini CLI, Antigravity):** Configuring any hook-capable harness with a bearer key (via `--pair` or `--key`) installs standalone `~/.jynx/hook.mjs` (plus bundled `harnesses.json`, `core/`, and `harnesses/` modules) wired with explicit `--harness <id>` routing. Hooks handle workspace write-boundary protection, option-picker modal routing, mid-turn steering (`priority: "steer"` with local E2EE decryption preserving queued follow-ups), completions with file/line diff digests, and non-destructive pre-turn git checkpoints (recoverable by voice `"undo"` or `npx -y getjynx undo`) while staying silent when active at the desk or not Live. For Antigravity, configuring `antigravity` (or passing `--sidecar`) also installs the zero-token native `jynx-voice-listener` sidecar (`~/.gemini/config/sidecars/jynx-voice-listener/`). Tell the user to start a new session in updated agents so new hooks take effect.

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
npx -y getjynx bridge add C:\path\to\repo
npx -y getjynx bridge install
npx -y getjynx bridge
```

Windows users can also run `irm https://getjynx.app/install-windows.ps1 | iex` in PowerShell (full guide at `https://getjynx.app/windows`).

**Composable Automations, Curated Flow Gallery, Voice Flow Smith, Triage, Routing & Local ROI (`npx getjynx stats`):**
- **Curated 1-Tap Flow Gallery & Voice Flow Smith:** Install 20+ curated v2 DAG recipes in 1 tap (`FlowGalleryCatalog` + atomic `FlowStore.installBundle`) or describe a new automation aloud while Live so Voice **Flow Smith** compiles it straight into an editable v2 DAG Flow.
- **Inline Session Approvals & Granular Event Routing:** Accept or deny session permission prompts directly inline in each session's chat (with Confirm Guard and direct session-jump banners, plus hands-free Live voice prompts when Live), configure per-agent/per-session timed mutes with urgent breakthrough and per-event delivery modes (`Speak`, `Silent Banner`, `Off`), and switch between `Queue` and `Steer` from the icon-only composer menu when an agent is mid-run.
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
- Whenever Jynx is reachable (the user is Live, their phone is connected, or their Desktop Companion is active, whether at their desk or away), NEVER open an IDE-only option-picker modal (such as `ask_question`, `AskUserQuestion`, `ask_user`, `request_user_input`, or `ask_followup_question`). Instead, send the question and its options directly to `jynx.ask` (passing `choices`, `recommend`, `choice_aliases`, `acks`, `reprompt`, `terms`, `skip_intro: true` when `spoken` introduces itself, and `listen_seconds`/`pause_seconds` sized to the question) followed by `jynx.get_answer` so the user can choose from either their phone or their desk.
If the user is Live (or away from their desk):
- Always pass a short, speakable 2 to 4 word plain-English `session` name (e.g. `"Keep calls alive"`, `"Auth login fix"`) on every Jynx call instead of raw PR titles, issue IDs, or repo slugs.
- Call `jynx.status` with a short 3 to 5 word label (plus optional `progress` 0..1 and `step` like `"Step 2 of 4"`) only on meaningful phase changes or milestones (for example researching, editing files, running tests, building, or deploying), roughly every 10 to 20 seconds on longer tasks. Never spam rapid intermediate file reads or trivial steps. Status updates stay visual-only on the user's phone and Lock Screen by default without interrupting.
- Craft `spoken` like a sharp teammate talking to the user while walking: 1 to 2 concise, natural plain-English sentences that go straight into the substance with zero filler openers (never start with `"Heads up!"`, `"Quick update!"`, or `"Good news!"`). Always include brief natural plain-English context for what the update is about (for example `"Your pull request for changing user names is merged."`) instead of vague summaries or reading raw branch names or long automation titles verbatim. NEVER put git branch names, raw automation titles, PR/issue numbers, commit SHAs, UUIDs, filenames/extensions, package versions, URLs, API paths, commands, markdown, or raw symbols (like `$-15`) in `spoken`; put all technical details in `text` (or `context`) for the screen, and optional 2 to 4 sentence spoken deep-dives in `spoken_details` for "tell me more".
- Call `jynx.tell` with a brief 1 to 2 sentence spoken update (optional `tone`: `"celebrate"`, `"heads_up"`, or `"blocked"`, plus `expect_reply: true` when inviting a reply or `false` for fire-and-forget) when a task finishes, tests fail, or a PR is ready.
- If this client connects over MCP without local Jynx hooks (such as Windsurf, Claude Desktop, or OAuth-only sessions), call `jynx.register_capabilities` once per session and `jynx.sync_history` after key turns so your mobile thread stays silently in sync.
If the user is not Live (or is in Quiet mode for non-urgent updates), keep routine spoken updates quiet and reply normally on screen while still routing interactive option selections through `jynx.ask` whenever their phone or Desktop Companion is connected.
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
- **HTTP `401` on `--pair <setup_token>`:** Setup tokens are single-use and expire after 10 minutes. Generate a fresh 1-command setup in the Jynx iOS app (**Settings -> Agents -> + -> 1-Command Setup**) and re-run `npx -y getjynx --pair <NEW_TOKEN>` (add `--force` if rotating already-paired keys).
- **HTTP `401` on `doctor --ping`, `test`, or agent MCP calls:** A saved key in `~/.jynx/keys/<harness>.json`, `~/.jynx/keys/companion.json`, `~/.jynx/config.json`, or the agent's native MCP config was revoked or expired. Run `npx -y getjynx doctor --ping` to check which credential source failed, then re-pair with `npx -y getjynx --pair <NEW_TOKEN> --force` or `npx -y getjynx pair`.
- **Agent does not see `jynx` tools:** Restart the agent/IDE after editing its MCP config so it reloads servers, then verify with `npx -y getjynx doctor --ping`.
- **No sound when Live:** Confirm the iPhone is not muted on an unintended Bluetooth route, check **Jynx -> Settings -> Audio & Listening -> Speak test line**, and confirm the agent is paired to the same inbox as the phone.
- **Music sounds muddy in car or AirPods:** AirPods and CarPlay stay in stereo A2DP automatically. Under **Jynx -> Settings -> Audio & Listening -> During music**, choose **Wake word on** or **Duck music**.
- **Mac went to sleep mid-task:** Confirm **Jynx Mac Companion** is running in the macOS menu bar with Smart Keep-Awake enabled.
- **Guides & Docs:** Human setup guide at `https://getjynx.app/setup`, agent guide at `https://getjynx.app/setup.md`, full spec at `https://getjynx.app/llms-full.txt`, and support at `https://getjynx.app/support`.
