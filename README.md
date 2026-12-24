# Jynx

**Leave your desk. Keep shipping hands-free.** End tab-hopping, context rot, and screen fatigue across every coding harness you run.

Jynx is a calm voice and summary-first chat layer that sits on top of the coding harnesses you already use (Claude Code, Codex, Antigravity, Grok Build / Cursor, Windsurf, VS Code, Gemini CLI, OpenCode, and any MCP agent) and replaces nothing. Instead of dumping walls of raw text from 10 parallel sessions, Jynx speaks crisp 1 to 2 sentence plain-English briefs with calm single-sentence live captions (drill down anytime), lets you talk two-way with every single session individually, gives each agent its own on-device voice and personality, and works seamlessly away from your desk (AirPods head nods, Apple Watch, CarPlay) or quietly beside your Mac, Windows, or Linux machine.

The plan is a Claude Doc: [AirPods agent app: build plan](https://claude.ai/artifact/Wh3c66jFVVjdASh4R577k4).

## What's here

| Folder | What it is |
| --- | --- |
| `App/` | The iPhone app (SwiftUI), with its lock screen and Control Centre widget |
| `MacApp/` | Native macOS 14+ menu bar companion (`Jynx Mac.app`) |
| `cli/` | `getjynx` CLI setup, QR pairing, profiles, doctor, and cross-platform Windows/WSL2/Linux Desktop Bridge (`npx getjynx bridge`) |
| `server/` | The server agents connect to (a Cloudflare Worker) |
| `claude-code/` | An add-on that asks Claude Code's permission prompts by voice |
| `design/` | The app icon's source |

## How it works

- Jynx goes **live**, listening through your AirPods and speaking when an agent needs you. A question knocks first; you say "go ahead", "later" or "in ten minutes".
- **Go live is the one switch.** Agents always send; Jynx decides whether you hear it. While Live mode is off, an update is kept on the phone unspoken and a question returns to the agent at once, so it asks on screen instead. Go live again and Jynx offers what you missed.
- You answer by voice, a nod or a shake, or by tapping on the phone or lock screen. A serious question takes only a spoken "yes, do it".
- Say **"Jynx"** to speak first: "Jynx, tell Claude Code to run the tests", "Jynx, what did I miss?", "Jynx, quiet for an hour".
- **Universal Session History Sync & Dynamic Harness Capabilities:** Sessions started in Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, VS Code Copilot, Cline, Roo Code, Windsurf, Claude Desktop, or any custom MCP client stay silently synced in Jynx (7-day retention, 60 turns/session, hardened secret redaction, optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption). Harnesses also declare their own models, modes (Turbo / Fast Mode / Plan Mode), projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations (`PUT /v1/agent/capabilities` and MCP `register_capabilities`) so Jynx dynamically surfaces them per harness while preserving all user hooks.
- Agents connect over [MCP](https://modelcontextprotocol.io). Each has its own key, and an answer goes back only to the agent that asked.
- What agents say is spoken by a voice that runs on the phone. Nothing is sent to a cloud model. **Teach Jynx your voice** also learns a local 192-d CAM++ voiceprint on your iPhone so **Only my voice** ignores other people in the room and TV dialogue. Local hooks and webhooks also automatically scrub API keys, bearer tokens, JWTs, private keys, and `.env` diffs before payloads leave your Mac or enter your inbox.
- **Composable Automation Chains & 17 Capabilities:** Hold and drag reusable **When -> If -> Do** Flows together in the minimalist **Flows** composer (1 tap from Automations, `.runSubFlow` with live per-block `StepRunTrace` telemetry) and pause sensitive steps at an AirPods or Apple Watch **Voice Gate**. Combines Location geofencing (`CLMonitor`, >=100m & 90s hysteresis), HealthKit sleep & workouts, CoreMotion runs, Calendar meeting whispers, WeatherKit, MusicKit/ShazamKit, Shared with You link briefs, Reminders & Voice-to-Ship, CloudKit sync & iCloud Drive PDF watcher/Obsidian Markdown export, HomeKit scenes, compile-gated ScreenTime Focus Shield, Private GitHub PR/CI, `flow_managed` webhooks, and cross-platform `[FLOW_ACTION]` desktop scripts & macOS iMessage relay (`~/.jynx/flow-allowlist.json`). All ambient sensors stay 100% on-device and never upload to `api.getjynx.app`.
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
- **1-scan QR terminal pairing:** Run `npx -y getjynx pair` on your Mac and scan the QR code with your iPhone camera (or pass your 8-letter code directly with `npx -y getjynx pair ABCD2345`).
- **Let your AI agent set itself up:** Paste `Read https://getjynx.app/setup.md and set up Jynx across all my coding agents, hooks, Mac Companion, and voice rules.` into Claude Code, Antigravity, Codex, Grok Build, or any coding agent (installable skill at `https://getjynx.app/skill.md`).
- **1-line CLI, profiles & safety checkpoints:** `npx -y getjynx --preserve-existing --skill --with-rules` (verify with `npx -y getjynx doctor --ping && npx -y getjynx test`, switch Work/Personal keys with `npx -y getjynx profile save work` / `use personal`, and roll back the last agent turn anytime with `npx -y getjynx undo`). Local hooks also guard edits outside your workspace and report diff blast-radius digests in AirPods.
- **Windows, WSL2 & Linux Desktop Bridge:** `irm https://getjynx.app/install-windows.ps1 | iex` on Windows PowerShell, or `npx -y getjynx bridge add <folder> && npx -y getjynx bridge install` on Windows/WSL2/Linux (guide at [getjynx.app/windows](https://getjynx.app/windows)). On macOS, use [getjynx.app/mac](https://getjynx.app/mac).
- **Zero-trust desktop actions & `jynx://flow/import`:** Add local script IDs and Darwin-only macOS `Messages.app` recipients to `~/.jynx/flow-allowlist.json` so TTL-enforced `[FLOW_ACTION]` automation chains run safely across Mac, Windows, WSL2, and Linux (zero shell execution, argv-safe). Share reusable Flows via `jynx://flow/import` (16 KB cap, disabled until reviewed), use multi-slot silent APNs wakes (next 3 upcoming timestamps), and mark webhook sources `flow_managed` to avoid double-alerting.
- **Always-On Cloud Agents (Computer-Off Mode):** In the iOS app (**Agents -> Cloud Agents** or Day Blueprint onboarding), add your own Claude, OpenAI, Gemini, or Grok API key (stored strictly in Apple Keychain, direct phone-to-provider HTTPS) for 2-second voice Q&A, live web search, and optional read-only GitHub PR and CI checks when your laptop is shut. Pro also unlocks automatic offline cloud fallback and Cloud Coding Mode (Claude Managed Agents, Cursor Cloud Agents with webhooks, and GitHub Copilot Coding Agent).

Or pair manually in Jynx (**Settings -> Agents -> +**):

- **With a key** (Claude Code, Codex, Cursor, Gemini CLI, VS Code Copilot, Windsurf): name the agent, pick which it is, and paste the text shown into its config.
- **By signing in** (ChatGPT, Claude's connectors): choose "Sign in from the agent". Give the agent the address shown; when its sign-in page asks, type the code from Jynx.

For Claude Code, [`claude-code/`](claude-code/README.md) adds permission prompts by voice.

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
