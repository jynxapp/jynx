# Jynx

**Leave your desk. Keep shipping hands-free.** End tab-hopping, context rot, and screen fatigue across every coding harness you run.

Jynx is a calm voice and summary-first chat layer that sits on top of all 11 canonical coding harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude Desktop) plus any custom MCP client, and replaces nothing. Instead of dumping walls of raw text from 10 parallel sessions, Jynx speaks crisp 1 to 2 sentence plain-English briefs with calm single-sentence live captions (drill down anytime), lets you talk two-way with every single session individually, gives each agent its own on-device voice and personality, and works seamlessly away from your desk (AirPods head nods, Apple Watch, CarPlay) or quietly beside your Mac, Windows, or Linux machine.

The plan is a Claude Doc: [AirPods agent app: build plan](https://claude.ai/artifact/Wh3c66jFVVjdASh4R577k4).

## What's here

| Folder | What it is |
| --- | --- |
| `App/` | The iPhone app (SwiftUI), with its lock screen and Control Centre widget |
| `MacApp/` | Native macOS 14+ menu bar companion (`Jynx Mac.app`) |
| `cli/` | `getjynx` CLI setup, QR pairing, profiles, doctor, and cross-platform Windows/WSL2/Linux Desktop Bridge (`npx getjynx bridge`) |
| `server/` | The server agents connect to (a Cloudflare Worker) |
| `design/` | The app icon's source |

## How it works

- Jynx goes **live**, listening through your AirPods and speaking when an agent needs you. A question knocks first; you say "go ahead", "later" or "in ten minutes".
- **Auto-Away & MacBook Notch / Edge Dock:** `Jynx Mac.app` and `npx getjynx bridge` track keyboard/mouse idle and screen lock locally (`POST /v1/desktop/presence`), suppressing redundant iPhone pushes while you are actively at your desk and automatically activating Auto-Away Live mode in AirPods when you step away. On macOS, a native MacBook Notch / floating top-edge dock shows live agent activity and 1-click approvals without interrupting full-screen work.
- **Go live is the one switch.** Agents always send; Jynx decides whether you hear it. While Live mode is off, an update is kept on the phone unspoken and a question returns to the agent at once, so it asks on screen instead. Go live again and Jynx offers what you missed.
- **Mid-Flight Steering & Per-Session Queueing:** Steer any active agent mid-turn by voice ("Jynx, steer Claude Code to run unit tests first") or Session Chat (`Steer now` vs `Queue next`). Steering notes (`priority: "steer"`) inject straight into `PreToolUse`, `PostToolUse`, and `AfterTool` hooks (with local E2EE decryption and immediate ack preserving queued notes), while follow-ups (`priority: "queue"`) run in strict per-session FIFO order across `Jynx Mac.app`, `cli/bridge.mjs`, and the Antigravity sidecar.
- **Inline Session Approvals & Live Voice Prompts:** Permission requests and confirmations appear directly inline inside the session's chat (with Confirm Guard, inline diffs, and quick-jump banners across sessions) instead of blocking modals, and Jynx asks aloud hands-free whenever you are Live.
- **Automatic Failover & Cross-Agent Handoffs:** Hit a `429`, `529`, or quota limit mid-run and Jynx automatically performs 2-tier failover across desktop headless runners (Tier 1 backup model, Tier 2 cross-harness failover), pre-emptive quota failover in the Antigravity sidecar, and ordered BYOK Cloud Agent failover on iPhone. Move any live thread across harnesses anytime with E2EE-safe, atomic single-use session handoffs.
- **Granular Event Routing & Timed Mutes:** Silence specific agents or sessions for a set window ("Jynx, mute Codex for an hour") with optional urgent-breakthrough overrides, choose per-event delivery modes (`Speak`, `Silent Banner`, or `Off`), and suppress mobile pushes while active at your desk.
- You answer by voice, a nod or a shake, or by tapping on the phone or lock screen. A serious question takes only a spoken "yes, do it".
- Say **"Jynx"** to speak first: "Jynx, tell Claude Code to run the tests", "Jynx, what did I miss?", "Jynx, quiet for an hour".
- **Universal Session History Sync & Dynamic Harness Capabilities:** Local hooks and Desktop Companion sweeps auto-watch and silently sync recent sessions across 10 local harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, and Roo Code), while Claude Desktop and any custom MCP client sync via the MCP `sync_history` tool (7-day retention, 60 turns/session, hardened secret redaction, optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption). Every harness also declares its own models, modes (Turbo / Fast Mode / Plan Mode), projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations (`PUT /v1/agent/capabilities` and MCP `register_capabilities`) so Jynx dynamically surfaces them per harness while preserving all user hooks.
- Agents connect over [MCP](https://modelcontextprotocol.io). Each has its own key, and an answer goes back only to the agent that asked.
- What agents say is spoken by a voice that runs on the phone. Nothing is sent to a cloud model. **Teach Jynx your voice** also learns a local 192-d CAM++ voiceprint on your iPhone so **Only my voice** ignores other people in the room and TV dialogue. Local hooks and webhooks also automatically scrub API keys, bearer tokens, JWTs, private keys, and `.env` diffs before payloads leave your computer or enter your inbox.
- **Composable Automations, Connections, Named Webhooks & Branching Flows:**
  - **Automations (Reusable Entities):** Save web scrapers, price/metric watchers (with structured `numericValue`/`currency`/`text`/`items` extraction), coding harness prompts, auto-discovered Mac jobs (`HarnessAutomation`), voice briefings, Voice Gates, messages, reminders, HomeKit scenes, and outbound HTTP targets once and reference them by ID across Flows. Edit any entity once to update every Flow that uses it.
  - **Connections (Inline + Optional Saved Presets):** Configure schedules, Location geofencing (`CLMonitor`, >=100m & 90s hysteresis), HealthKit (sleep, workouts, and elevated/low heart rate checked when Apple Health syncs), CoreMotion runs, AirPods/CarPlay, Calendar whispers, WeatherKit, MusicKit/ShazamKit, Shared with You, iCloud Drive PDF watchers/Obsidian Markdown export, Focus Shield, mid-flow **Timed Delays**, mid-flow **Wait for Webhook** (with timeout branches), Comparison/AI Logic Gates, State Conjunctions, and Parallel Split/Join directly inside a Flow or save reusable presets.
  - **Named Inbound & Outbound Webhooks:** Consolidated library of named inbound endpoints (Keychain-backed tokens, 1-tap copy, flow usage badges, rotation) and reusable outbound HTTP targets. Reliable Cloudflare Worker event buffering (`flow_managed`) + WebSocket/APNs replay wakes suspended `Wait for Webhook` Flows deterministically.
  - **Curated 1-Tap Flow Gallery, Voice Flow Smith & Clean Feed:** Browse 20+ curated 1-tap Flow recipes (`FlowGalleryCatalog`) that atomically install entities and cycle-free v2 DAG Flows, or describe an automation aloud while Live so Voice **Flow Smith** compiles it straight into an editable v2 DAG Flow. Full v2 DAG Flows are edited on a vertical segmented-branch rail (`True | False`, `On Webhook | On Timeout`, `Branch A | Branch B`) with Graph Map, Dry Run, atomic CloudKit/KVS sync, and a clean bubbleless `Automations` feed (`FlowRunHistoryRow` with source URLs and native long-press `.contextMenu`). All ambient sensors stay 100% on-device and never upload to `api.getjynx.app`.
- **100% Local Usage Analytics (`npx getjynx stats`) & 365-Day Heatmap:** Run `npx -y getjynx stats` locally to aggregate token counts, API-equivalent cost, prompt cache savings, active time, and subscription ROI across every installed harness into `~/.jynx/usage-analytics.json` (`0o600`, strictly local and never uploaded). `Jynx Mac.app` displays local ROI alongside the iPhone app's on-device `UsageLedgerStore` 365-day Aurora activity heatmap and Year/ROI card.
- **3-Tab Icon-Only Navigation & Habit Loops:** Clean floating dock (`waveform` for **Live**, `bubble.left` for **Chat**, and `bolt` for **Automations** daily feed, with context-aware sidebars and the minimalist **Flows** composer 1 tap off Automations), 4-beat **Day Blueprint** onboarding, daily streaks with **Streak Shields** (1 earned per 7 days on Free; auto-replenishing on Pro), 3 daily micro-quests (**Briefed**, **In Motion**, **Cleared**), reactive Streak Orb widgets, and rare unlockable Aurora orb palettes (**Emerald Stride**, **Midnight Obsidian**, **Supernova Gold**, **Founder's Prism**).

## Run the app on your iPhone

1. Open `App/Jynx.xcodeproj` in Xcode.
2. Select the Jynx target, open Signing & Capabilities, and choose your team. Do the same for JynxWidgetExtension.
3. Plug in your iPhone, pick it as the run destination, and press Run.

The first time Jynx opens, Jynx asks the server for a private inbox and keeps the key in the Keychain. There is no account.

To point the app at another server, or at an inbox you already have, add `App/Jynx/Local.plist` (it is not committed):

```xml
<plist version="1.0"><dict>
	<key>ServerURL</key><string>https://your-server.example</string>
	<key>PhoneToken</key><string>the phone's key, if you have one</string>
</dict></plist>
```

## Connect an agent

- **Human setup guide:** [getjynx.app/setup](https://getjynx.app/setup)
- **1-command per-harness Auto-Setup & VisionKit QR pairing:** Tap **Auto-Setup All Agents** in the Jynx iPhone app to mint a 10-minute single-use setup token (`npx -y getjynx --pair <token> --skill --with-rules`) that provisions dedicated per-harness keys (`~/.jynx/keys/<harness>.json`) plus a dedicated Desktop Companion key (`~/.jynx/keys/companion.json`) with non-secret `~/.jynx/config.json`, or run `npx -y getjynx pair` and scan the terminal QR code with the built-in VisionKit QR scanner (official-host allowlist + explicit confirmation) or pass your 8-letter code directly (`npx -y getjynx pair ABCD2345`).
- **Let your AI agent set itself up:** Paste `Read https://getjynx.app/setup.md and set up Jynx across all my coding agents, hooks, Desktop Companion, and voice rules.` into any coding agent (installable skill at `https://getjynx.app/skill.md`).
- **1-line CLI, profiles, stats & safety checkpoints:** `npx -y getjynx --preserve-existing --skill --with-rules` (auto-detects all 11 canonical harnesses; verify with `npx -y getjynx doctor --ping && npx -y getjynx test`, inspect 100% local cross-harness spend and ROI with `npx -y getjynx stats`, switch Work/Personal keys with `npx -y getjynx profile save work` / `use personal`, and roll back the last agent turn anytime with `npx -y getjynx undo`). Local hooks also guard edits outside your workspace and report diff blast-radius digests in AirPods.
- **Windows, WSL2 & Linux Desktop Bridge:** `irm https://getjynx.app/install-windows.ps1 | iex` on Windows PowerShell, or `npx -y getjynx bridge add <folder> && npx -y getjynx bridge install` on Windows/WSL2/Linux (guide at [getjynx.app/windows](https://getjynx.app/windows)). On macOS, use [getjynx.app/mac](https://getjynx.app/mac).
- **Zero-trust desktop actions, named webhooks, harness automations & `jynx://flow/import`:** Add local script IDs and Darwin-only macOS `Messages.app` recipients to `~/.jynx/flow-allowlist.json` so TTL-enforced `[FLOW_ACTION]` steps inside Branching Flows run safely across Mac, Windows, WSL2, and Linux (zero shell execution, argv-safe). Jynx Mac Companion and Desktop Bridge also discover scheduled automations across Antigravity sidecars, Claude Code scheduled tasks, Codex automations, Grok Build automations, Gemini CLI automations, OpenCode automations, and macOS LaunchAgents (`PUT /v1/agent/harness-automations`) so they appear automatically in your Automations library and can be triggered from Flows or AirPods. Share sanitized Flow bundles via `jynx://flow/import` (16 KB cap, stripping webhook secrets, disabled until reviewed), keep schedules, mid-flow `Timed Delay`, and `Wait for Webhook` timeouts armed with 10-slot silent APNs wakes, and use named `flow_managed` inbound webhooks with reliable Worker event buffering so `FlowEngine` resumes without double-alerting.
- **Always-On Cloud Agents (Computer-Off Mode):** In the iOS app (**Agents -> Cloud Agents** or Day Blueprint onboarding), add your own Claude, OpenAI, Gemini, or Grok API key (stored strictly in Apple Keychain, direct phone-to-provider HTTPS) for 2-second voice Q&A, live web search, and optional read-only GitHub PR and CI checks when your laptop is shut. Pro also unlocks automatic offline cloud fallback and Cloud Coding Mode (Claude Managed Agents, Cursor Cloud Agents with webhooks, and GitHub Copilot Coding Agent).

Or pair manually in Jynx (**Settings -> Agents -> +**):

- **With a key** (all 11 canonical harnesses: Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude Desktop): name the agent, pick its harness, and paste the config snippet or run `npx -y getjynx --tools <harness> --key <ac_agent_...>`.
- **By signing in** (ChatGPT Connectors, Claude Connectors, or any custom MCP client): choose "Sign in from the agent". Give the agent `https://api.getjynx.app/mcp`; when its sign-in page asks, enter the 8-letter code from Jynx.

Across all 11 canonical harnesses, `npx -y getjynx --skill --with-rules` wires MCP and proactive voice rules in one command, and installs unified native voice permission and mid-flight steering hooks (`cli/hook.mjs`) for all 5 hook-capable harnesses (Claude Code, Antigravity, Codex, Grok Build, and Gemini CLI).

## The server

```bash
cd server
pnpm install
pnpm test        # runs the real server locally and talks to it as an agent and a phone would
pnpm wrangler deploy
```

Agents get nine tools: `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, and `register_capabilities`. `server/src/mcp.ts` has what each does.

## Testing by hand

- The simulator runs the app, but has no AirPods, head motion or real Siri. Voice is tested on a phone.
- Settings, Log shows what Jynx heard and did. Share it from there when something goes wrong.
