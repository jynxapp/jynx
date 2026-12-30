---
name: jynx-setup
description: >-
  Set up Jynx hands-free AirPods voice control across all 11 canonical coding
  harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI,
  OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude Desktop) plus any
  MCP client, install voice permission and steering hooks across hook-capable
  harnesses and set up the Jynx Desktop Companion (Mac Companion or Desktop
  Bridge), add global rules so every agent proactively speaks through Jynx when
  the user is Live, and verify the end-to-end voice loop. Use whenever a user
  asks to set up, install, connect, configure, or troubleshoot Jynx.
---

# Jynx Setup & Voice Companion Skill

Layer **Jynx** (`https://api.getjynx.app/mcp`) on top of every coding harness on the user's machine (never replacing their existing tools) so parallel sessions stay calm and manageable through concise voice summaries, two-way per-session control, and multiple personalities, whether the user walks away from their desk or keeps Jynx running beside them while they work.

## Prerequisites
- The user has the **Jynx** iOS app installed (iOS 18+, no account required).
- Node.js 20+ for `npx` setup commands.
- macOS 14+ (optional) for the **Jynx Mac Companion** (Auto-Away desk presence, MacBook Notch / top-edge dock, per-session queueing, 2-tier failover, smart keep-awake, Option+Space Push-to-Talk, voice session launcher, local ROI stats, and webhook auto-fix), or Windows / WSL2 / Linux for the **Jynx Desktop Bridge** (`npx -y getjynx bridge`).

## Step 0: Quick Cold-Start Check (Ask Before Mutating)

Before editing configs on a fresh machine, check what the user already has ready:

1. Ask whether the user already has the **Jynx** iPhone app installed and open. If not, direct them to `https://getjynx.app/setup` to install the iOS app first (takes 10 seconds, zero account needed).
2. Ask how they want to pair (if they did not already paste a setup token or key):
   - **Recommended 1-command per-harness setup (`--pair`):** Open **Jynx -> Settings -> Agents -> + -> 1-Command Setup** on iPhone to copy a 10-minute single-use setup token (`jynx_setup_...`) and run `npx -y getjynx --pair <SETUP_TOKEN> --skill --with-rules`. This provisions isolated per-harness keys (`~/.jynx/keys/<harness>.json`) plus a dedicated Desktop Companion key (`~/.jynx/keys/companion.json`) and leaves `~/.jynx/config.json` strictly non-secret.
   - **Fastest 1-scan VisionKit QR pairing:** Run `npx -y getjynx pair` and scan the terminal QR code inside the Jynx iPhone app's built-in VisionKit QR scanner (official-host allowlist + explicit confirmation).
   - **Single-agent key pairing:** Open **Jynx -> Settings -> Agents -> +** on iPhone, copy the agent key (`ac_agent_...`), and pass `--key <AGENT_KEY>`.
   - **Zero-key OAuth 2.1 pairing:** No key needed in chat; each agent will prompt for a one-time 8-letter pairing code from the iPhone app.

## Step 1: Audit Existing Setup (Never Clobber Existing Keys)

Before modifying any config file, run `doctor` to inspect what is already installed, paired, and reachable without mutating anything:

```bash
npx -y getjynx doctor --ping
```

**Important:** Pass `--preserve-existing` (or `--tools <only-unconfigured-tools>`) to `npx getjynx` so an agent that is already paired with a working bearer key is never overwritten unless the user explicitly asks to re-pair it. However, if `doctor --ping` reports `401` or `phone_connected=false` (an orphaned key from an older/different iPhone inbox):
- If the user gave you a fresh setup token or key, pass `--force` (with `--pair`) or omit `--preserve-existing` (with `--key`) so the stale key is replaced.
- If the user did not give a token or key, warn them that their computer is still paired to a different/offline inbox and guide them to pair with their current iPhone via `npx -y getjynx --pair <NEW_TOKEN> --force` or `npx -y getjynx pair`.

## Step 2: Connect Missing Agents via MCP

- **Recommended 1-command per-harness setup (when the user gave you a 10-minute single-use setup token `jynx_setup_...` from Auto-Setup in the iPhone app):**
  ```bash
  npx -y getjynx --pair <SETUP_TOKEN> --skill --with-rules
  ```
  Provisions dedicated per-harness keys under `~/.jynx/keys/<harness>.json` plus `~/.jynx/keys/companion.json`, keeps `~/.jynx/config.json` non-secret (`url` + `e2eePublicKey`), preserves already-paired harnesses (pass `--force` to rotate), and installs hooks, sidecar, skill, and proactive voice rules in one command.

- **Single-agent bearer key setup (when the user gave you a specific agent key `ac_agent_...`):**
  ```bash
  npx -y getjynx --key <USER_KEY> --preserve-existing --skill --with-rules
  ```
  (Because `--preserve-existing` is passed, agents already paired with their own separate keys stay intact while newly detected tools get wired automatically.)

- **Zero-key OAuth 2.1 pairing (when no token or key was provided):**
  ```bash
  npx -y getjynx --preserve-existing --skill --with-rules
  ```
  Or limit to specific missing tools with `--tools <comma-separated-missing-tools>`.
  Supported canonical tool names (11 harnesses): `claude`, `antigravity`, `codex`, `grok-build` (aliases `cursor`, `grok`), `gemini`, `opencode`, `windsurf`, `vscode`, `cline`, `roo`, `claude-desktop`.
  Then guide the user to reload or open MCP settings in each newly configured agent and enter the 8-letter one-time pairing code shown in the Jynx iPhone app (**Settings -> Agents -> +**).

- **Per-agent distinct voices (optional Pro upgrade):**
  `--pair <SETUP_TOKEN>` automatically gives each installed harness its own agent entry so you can assign distinct voices (for example Bella for Claude Code, Michael for Codex, Emma for Antigravity, and George for Grok Build). To add one harness manually later, create an entry in **Settings -> Agents -> +** and run `npx -y getjynx --tools <tool> --key <AGENT_KEY>`.

## Step 3: Install Hooks, Silent History Sync & Always-On Voice Listeners

- **Universal Session History Sync & Dynamic Harness Capabilities (automatic):** Local hooks and Desktop Companion sweeps silently sync recent conversational turns across all 10 local auto-watched harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, and Roo Code; 7-day retention, up to 60 turns/session, hardened secret redaction, optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption) and publish each harness's models, modes (Turbo, Fast Mode, Plan Mode), projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations via `PUT /v1/agent/capabilities` while preserving all existing user hooks.
- **Remote MCP & OAuth Clients (Claude Desktop, Custom MCP):** Call the `register_capabilities` MCP tool once per session and `sync_history` after key turns (part of Jynx's 9 MCP tools: `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, `register_capabilities`) so threads started without local hooks stay silently in sync too.
- **Unified Native Voice Permission & Mid-Flight Steering Hooks (All 5 Hook-Capable Harnesses):** Configuring any hook-capable harness with a bearer key (via `--pair` or `--key`) installs standalone `~/.jynx/hook.mjs` (with bundled `harnesses.json`, `core/`, and `harnesses/` modules) wired with explicit `--harness <id>` routing:
  - **Claude Code (`~/.claude/settings.json`):** `SessionStart`, `PermissionRequest`, `PreToolUse` (`AskUserQuestion` modal routing + mid-flight steering), `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop` (plus `asyncRewake: true` background `Listen`), `PreCompact`, `Notification`, and `SessionEnd`.
  - **Antigravity (`~/.gemini/config/hooks.json` + sidecar):** `SessionStart`, `PreInvocation`, `PreToolUse` (`ask_question` modal routing + workspace write-boundary approvals), `PostToolUse`, and `Stop`, plus the zero-token native `jynx-voice-listener` sidecar (`~/.gemini/config/sidecars/jynx-voice-listener/`) with per-conversation FIFO queueing and pre-emptive `quotaInfo.remainingFraction` failover.
  - **Codex (`~/.codex/config.toml`):** Top-level `notify` hook normalizing `agent-turn-complete` JSON into rich AirPods `Stop` summaries, diff digests, and usage-limit alerts.
  - **Grok Build / Cursor (`~/.cursor/hooks.json`):** `stop`, `beforeShellExecution`, `afterFileEdit` (mid-flight steering), and `beforeSubmitPrompt` hooks.
  - **Gemini CLI (`~/.gemini/settings.json`):** `Notification`, `BeforeAgent`, `BeforeTool` (`ask_user` modal routing), `AfterTool` (mid-flight steering), and `AfterAgent`.
  Across all 5 hook-capable harnesses, hooks handle workspace write-boundary protection, option-picker modal routing, mid-turn steering (`priority: "steer"` with local E2EE decryption preserving queued follow-ups), completions with file/line diff digests, secret scrubbing before payloads leave the computer, and non-destructive pre-turn git checkpoints (recoverable by voice `"undo"` or `npx -y getjynx undo`) while staying silent when active at the desk or not Live. Tell the user to start a new session in updated agents so new hooks take effect.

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
# Approve a local project folder and install silent login auto-start:
npx -y getjynx bridge add C:\path\to\repo
npx -y getjynx bridge install
npx -y getjynx bridge
```

Windows users can also run the 1-line PowerShell setup directly: `irm https://getjynx.app/install-windows.ps1 | iex` (full guide at `https://getjynx.app/windows`).

**Want Jynx to keep working when your computer is turned off?** Open **Jynx -> Agents -> Cloud Agents** on iPhone to plug in your own Claude, OpenAI, Gemini, or Grok API key (stored strictly in Apple Keychain, direct phone-to-provider HTTPS, with automatic ordered failover on `429`/`529`/quota errors) for instant 2-second voice Q&A, live web search, and optional read-only GitHub PR and CI checks, plus Pro automatic offline cloud fallback and Cloud Coding Mode (Claude Managed Agents, Cursor Cloud Agents, and GitHub Copilot).

**Composable Automations, Curated Flow Gallery, Voice Flow Smith, Triage, Routing & Local ROI (`npx getjynx stats`):**
- **Curated 1-Tap Flow Gallery & Voice Flow Smith:** Install 20+ curated v2 DAG recipes in 1 tap (`FlowGalleryCatalog` + atomic `FlowStore.installBundle`) or describe a new automation aloud while Live so Voice **Flow Smith** compiles it straight into an editable v2 DAG Flow.
- **Inline Session Approvals & Granular Event Routing:** Accept or deny session permission prompts directly inline in each session's chat (with Confirm Guard and direct session-jump banners, plus hands-free Live voice prompts when Live), configure per-agent/per-session timed mutes with urgent breakthrough and per-event delivery modes (`Speak`, `Silent Banner`, `Off`), and steer or queue active turns (`Steer now` vs `Queue next`).
- **100% Local Usage Analytics & 365-Day Heatmap:** Run `npx -y getjynx stats [--days <N>] [--refresh] [--json]` to calculate cross-harness token usage, API-equivalent value, prompt cache savings, and subscription ROI into `~/.jynx/usage-analytics.json` (`0o600`, strictly local and never uploaded), paired with the iOS on-device 365-day Aurora heatmap and Year/ROI card.
- **Reusable Automations & Branching Flows:** Save web/price watchers (with structured numeric/text extraction), coding harness prompts, auto-discovered desktop jobs, voice briefings, Voice Gates, HomeKit scenes, and outbound HTTP targets once, then wire them into branching DAG Flows with inline or saved Connections (schedules, HealthKit heart rate/sleep/workouts, geofences, AirPods/CarPlay, weather, Timed Delays, Comparison & AI Logic Gates, Parallel Split/Join).
- **`[FLOW_ACTION ... ttl_sec="N" created_at="ms"]`:** Structured cross-platform relay actions for `JynxMac` and `cli/bridge.mjs` (macOS, Windows, WSL2, Linux). TTL is enforced on both `api.getjynx.app` and desktop clients so stale triggers never fire hours late. Supports `agent` (headless read-only `[VOICE_TASK]` or interactive `[AUTO_LAUNCH]`), `script` (strictly allowlisted IDs), and Darwin-only `imessage` (argv-safe `osascript` to any recipient configured in the automation, reporting delivery status back to the run record).
- **Zero-trust script allowlist (`~/.jynx/flow-allowlist.json`):** Map `scripts` (by ID with `command`, `args`, optional `cwd`). Unlisted scripts are always rejected, with zero shell evaluation.
- **10-slot silent APNs wakes (`watcher_wake`):** Durable Objects store up to 10 upcoming wake slots across scheduled Flows, mid-flow `Timed Delay` resumes, and `Wait for Webhook` timeouts so background runs self-heal if a phone is offline or airborne during one slot.
- **Named Webhooks & `flow_managed` buffering:** Create multiple named inbound webhooks (plus reusable outbound HTTP targets). `flow_managed` webhooks buffer unacknowledged events in the Worker and replay via WebSocket + silent APNs so mid-flow `Wait for Webhook` branches (`On Webhook | On Timeout`) resume deterministically without double-alerting.
- **Shareable Flow deep links (`jynx://flow/import`):** Sanitized `FlowBundle` sharing capped at 16 KB (strips webhook secrets, recreates entities/presets cleanly), disabled until reviewed, and URL-validated by `FlowSecurity.isSafePublicUrl`.

## Step 5: Add the Proactive "Talk Through Jynx When Live" Global Rule

Connecting MCP gives agents the tools, but adding a short global rule ensures every agent *proactively* checks `jynx.presence` and speaks through Jynx whenever the user is Live.

If `--with-rules` was already run in Step 2, verify the files were written. Otherwise, ask the user for confirmation and append this exact idempotent block (replace if markers already exist) to each applicable global rules file on their machine:

- **Claude Code:** `~/.claude/CLAUDE.md`
- **Antigravity:** `~/.gemini/config/AGENTS.md` (loaded automatically as Global Agent Rules)
- **Codex:** `~/.codex/AGENTS.md`
- **Grok Build (formerly Cursor):** `~/.cursor/rules/jynx.mdc` (with `alwaysApply: true` frontmatter)
- **Gemini CLI:** `~/.gemini/GEMINI.md`
- **OpenCode:** `~/.config/opencode/AGENTS.md` (or project `AGENTS.md`)
- **Windsurf:** `~/.codeium/windsurf/memories/global_rules.md` (or workspace `.windsurfrules`)
- **VS Code Copilot:** `.github/copilot-instructions.md` (workspace or user Copilot instructions)
- **Cline:** `~/Documents/Cline/Rules/jynx.md`
- **Roo Code:** `~/.roo/rules/jynx.md`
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
- If this client connects over MCP without local Jynx hooks (such as Claude Desktop or OAuth-only sessions), call `jynx.register_capabilities` once per session and `jynx.sync_history` after key turns so your mobile thread stays silently in sync.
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
   - Do not fail or retry missing tool calls. Use `npx -y getjynx test` above to send the test greeting immediately, then tell the user to restart or reload their agent/IDE so the new `jynx` tools load natively in-session.
4. Summarize which agents are connected, whether hooks/sidecar/Desktop Companion were installed, which global rules were added, and any manual OAuth pairing or restart step left.

## Troubleshooting Quick Reference
- **HTTP `401` on `--pair <setup_token>`:** Setup tokens are single-use and expire after 10 minutes. Generate a fresh 1-command setup in the Jynx iOS app (**Settings -> Agents -> + -> 1-Command Setup**) and re-run `npx -y getjynx --pair <NEW_TOKEN>` (add `--force` if rotating already-paired keys).
- **HTTP `401` on `doctor --ping`, `test`, or agent MCP calls:** A saved key in `~/.jynx/keys/<harness>.json`, `~/.jynx/keys/companion.json`, `~/.jynx/config.json`, or the agent's native MCP config was revoked or expired. Run `npx -y getjynx doctor --ping` to check which credential source failed, then re-pair with `npx -y getjynx --pair <NEW_TOKEN> --force` or `npx -y getjynx pair`.
- **Agent does not see `jynx` tools:** Restart the agent/IDE after editing its MCP config so it reloads servers, then verify with `npx -y getjynx doctor --ping`.
- **No sound when Live:** Confirm the iPhone is not muted on an unintended Bluetooth route, check **Jynx -> Settings -> Audio & Listening -> Speak test line**, and confirm the agent is paired to the same inbox as the phone.
- **Music sounds muddy in car or AirPods:** AirPods and CarPlay stay in stereo A2DP automatically. Under **Jynx -> Settings -> Audio & Listening -> During music**, choose **Wake word on** or **Duck music**.
- **Computer went to sleep mid-task:** Confirm **Jynx Mac Companion** (macOS) or **Jynx Desktop Bridge** (Windows/WSL2/Linux) is running with Smart Keep-Awake enabled.
- **Guides & Docs:** Human setup guide at `https://getjynx.app/setup`, agent guide at `https://getjynx.app/setup.md`, full spec at `https://getjynx.app/llms-full.txt`, and support at `https://getjynx.app/support`.
