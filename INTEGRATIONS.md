# Jynx Integrations & Connection Map

Master inventory of everything **Jynx** (`app.getjynx`, `https://getjynx.app`) layers on top of, connects to, is discovered through, or can be triggered by. Jynx complements every coding harness rather than replacing them, uniting parallel sessions behind concise voice summaries, two-way per-session control, and multiple personalities.

---

## 1. AI Coding Agents & MCP Clients (`https://api.getjynx.app/mcp`)

Protocol: **MCP Streamable HTTP + OAuth 2.1 (PKCE)** (or scoped per-agent bearer token).
Tools exposed (9): `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, `register_capabilities`.

- `status` streams smart, rate-limited progress milestones (plus optional `progress` and `step`) across Claude Code, Antigravity (`update_focus` / `update_steps`), Grok Build (formerly Cursor), Gemini CLI, Codex headless runs, and any MCP agent. Status updates are visual-only on iPhone, Session Chat, Dynamic Island, and Lock Screen by default (with an optional "Speak live status updates" toggle in Quiet & Focus).
- **Universal Harness Session History Sync** (`POST /v1/agent/sessions/history` + MCP `sync_history`): 10 local harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code) are auto-watched locally by hooks and Desktop Companion sweeps, while Claude Desktop and custom MCP clients sync via MCP `sync_history` (7-day retention, up to 60 turns/session, hardened secret redaction, fail-closed optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption).
- **Harness-Agnostic Capability Manifest & Dynamic Controls** (`PUT /v1/agent/capabilities` + MCP `register_capabilities`): each harness declares its own models, modes (Turbo / Fast Mode / Plan Mode), projects (opaque `sha256` IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations so Jynx dynamically surfaces them per harness while preserving all existing user hooks.
- **Mid-Flight Steering, Per-Session Queueing & Cross-Agent Handoffs:** Priority-aware phone notes (`priority: "steer" | "queue"` + `session_id` targeting, `GET /v1/agent/notes`, `POST /v1/agent/notes/ack`) inject steering instructions directly inside `PreToolUse`, `PostToolUse`, `AfterTool`, and Grok Build's `afterFileEdit` hooks (with local E2EE decryption and immediate ack preserving queued notes) while follow-ups execute in strict per-session FIFO order across `Jynx Mac.app`, `cli/bridge.mjs`, and the Antigravity voice sidecar. Atomic single-use cross-agent handoffs (`POST /v1/phone/sessions/handoff` + `GET /v1/agent/handoffs/:id`) move live sessions safely between harnesses (passing locally decrypted turns when E2EE is enabled).
- **Auto-Away Desk Presence & Granular Event Routing:** Desktop clients report local idle/lock presence (`POST /v1/desktop/presence` / `POST /v1/mac/presence`) so iPhone pushes stay quiet while typing and Auto-Away activates Live mode when you step away. Per-agent and per-session timed mutes (with urgent-breakthrough overrides), per-event delivery modes (`Speak`, `Silent Banner`, `Off`), and desk-active push suppression sync via `GET/POST /v1/phone/notifications/rules`.

### Canonical 11-Harness Capability Matrix (`spec/harnesses.json`)

Every harness below is defined once in `spec/harnesses.json` and wired across `cli/`, `server/`, `MacApp/`, and `App/`. All 11 harnesses + custom MCP support the full 9-tool Streamable HTTP + OAuth 2.1 endpoint (`https://api.getjynx.app/mcp`).

| Harness (`id`) | MCP Config & Setup | Native Hooks (`cli/hook.mjs`) | Mid-Flight Steering | Modal Routing | Headless / Sandbox / Resume | Session History Sync | Local Usage Analytics (`npx getjynx stats`) | Automations Discovery |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Claude Code** (`claude`) | `~/.claude.json` (`json_mcpServers_http`), plugin or `--tools claude` | Full lifecycle (`SessionStart`, `PermissionRequest`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `UserPromptSubmit`, `Stop` + `asyncRewake: true` Listen, `PreCompact`, `Notification`, `SessionEnd`) | Native (`PreToolUse` / `PostToolUse`) | Native (`AskUserQuestion`) | Headless `-p` read-only (`dontAsk`/`plan`, `--allowedTools`), `--resume` / `--session-id`, effort, attachments | Local auto-watch + hooks | Full token, cache & ROI scan | `~/.claude/scheduled-tasks` |
| **Antigravity** (`antigravity`) | `~/.gemini/config/mcp_config.json` (`json_mcpServers_serverUrl`), `--tools antigravity` | Sidecar + hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`, zero-token `jynx-voice-listener` sidecar) | Native (`PreToolUse` / `PostToolUse` + sidecar FIFO) | Native (`ask_question` + workspace write-boundary approvals) | Headless `agy chat --mode agent --quiet` + native sidecar `agentapi` wake | Local auto-watch + hooks/sidecar | Full token, cache & ROI scan | `~/.gemini/config/sidecars` |
| **Codex** (`codex`) | `~/.codex/config.toml` (`toml_mcp_servers`), `codex mcp add` or `--tools codex` | `notify` hook (`agent-turn-complete` -> `Stop` summary, diff digest, usage-limit alerts) | Queue + failover via Desktop Companion | MCP voice rule (`request_user_input`) | Headless `codex exec --sandbox read-only` + `exec resume`, effort & permissions | Local auto-watch + notify hook | Full token, cache & ROI scan | `~/.codex/automations` |
| **Grok Build (formerly Cursor)** (`grok-build`, alias `cursor`) | `~/.cursor/mcp.json` (`json_mcpServers_url`), one-click `cursor://` or `--tools grok-build` | `stop`, `beforeShellExecution`, `afterFileEdit`, `beforeSubmitPrompt` (`~/.cursor/hooks.json`) | Native (`beforeShellExecution` / `afterFileEdit`) | Hook / MCP voice rule (`AskQuestion`) | Headless `agent` / `cursor-agent` with `--resume` & `--model` | Local auto-watch + hooks | Activity-only scan | `~/.cursor/automations` |
| **Gemini CLI** (`gemini`) | `~/.gemini/settings.json` (`json_mcpServers_httpUrl`), `--tools gemini` | `Notification`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent` | Native (`BeforeTool` / `AfterTool`) | Native (`ask_user`) | Headless `--approval-mode plan` + `--resume` | Local auto-watch + hooks | Full token, cache & ROI scan | `~/.gemini/automations` |
| **OpenCode** (`opencode`) | `~/.config/opencode/opencode.json` (`json_mcp_remote`), `--tools opencode` | None (MCP + rules) | Queue + failover via Desktop Companion | MCP voice rule | Headless `opencode run --session <id>` + `--model` | Local auto-watch (incl. native archive sync) | Full token, cache & ROI scan | `~/.config/opencode/automations` |
| **Windsurf** (`windsurf`) | `~/.codeium/windsurf/mcp_config.json` (`json_mcpServers_serverUrl`), `--tools windsurf` | None (MCP + rules) | MCP `listen` / Desktop Companion launch | MCP voice rule | Interactive remote launch (`windsurf .`), no headless CLI | Local auto-watch | Activity-only scan | Via macOS LaunchAgents |
| **VS Code Copilot** (`vscode`) | `<VSCODE_USER_DIR>/mcp.json` (`json_servers_http`), one-click `vscode:mcp/install` or `--tools vscode` | None (MCP + rules) | MCP `listen` / Desktop Companion launch | MCP voice rule | Interactive remote launch (`code .`), no headless CLI | Local auto-watch | Activity-only scan | Via macOS LaunchAgents |
| **Cline** (`cline`) | `<VSCODE_USER_DIR>/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` (`json_mcpServers_streamableHttp`), `--tools cline` | None (MCP + `~/Documents/Cline/Rules/jynx.md`) | MCP `listen` / Desktop Companion launch | MCP voice rule (`ask_followup_question`) | Interactive remote launch (`code .`), no headless CLI | Local auto-watch | Full token, cache & ROI scan | Via macOS LaunchAgents |
| **Roo Code** (`roo`) | `<VSCODE_USER_DIR>/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json` (`json_mcpServers_streamableHttp`), `--tools roo` | None (MCP + `~/.roo/rules/jynx.md`) | MCP `listen` / Desktop Companion launch | MCP voice rule (`ask_followup_question`) | Interactive remote launch (`code .`), no headless CLI | Local auto-watch | Full token, cache & ROI scan | Via macOS LaunchAgents |
| **Claude Desktop** (`claude-desktop`) | `<CLAUDE_DESKTOP_DIR>/claude_desktop_config.json` (`json_mcpServers_url`), `--tools claude-desktop` | None (Remote MCP + Personal preferences rule) | MCP `listen` | MCP voice rule | Remote MCP only (no headless/remote launch) | MCP `sync_history` tool | Remote MCP only (not scanned locally) | Via MCP `register_capabilities` |
| **Custom / Generic MCP** (`generic-mcp`) | Any Streamable HTTP + OAuth 2.1 client (`https://api.getjynx.app/mcp`, server card at `/.well-known/mcp/server-card.json`), ChatGPT Connectors, Claude Connectors | None (Remote MCP) | MCP `listen` | MCP voice rule | Remote MCP only | MCP `sync_history` tool | Remote MCP only | Via MCP `register_capabilities` |

*(macOS LaunchAgents are also discovered on Darwin by `Jynx Mac.app` and surfaced alongside harness automations in `PUT /v1/agent/harness-automations`.)*

---

## 2. Always-On Cloud Agents (BYOK & Cloud Coding Mode, Computer-Off)

Works 24/7 even when your Mac, Windows PC, or Linux machine is powered off. API keys and optional read-only GitHub PATs live strictly in the iPhone's iOS Keychain and call provider endpoints directly over HTTPS from the phone (zero keys ever touch `api.getjynx.app`). Supports automatic ordered Cloud Agent failover on `429` / `529` / quota errors across your configured BYOK providers (while single-provider connection tests stay isolated).

| Provider | Mode | Keychain Storage & Capabilities |
| :--- | :--- | :--- |
| **Claude (Anthropic)** | Fast Voice Q&A + Web Search + Cloud Coding (Pro) | Direct HTTPS to `api.anthropic.com` (Messages API + Managed Agents API `managed-agents-2026-04-01`) |
| **OpenAI (ChatGPT)** | Fast Voice Q&A + Web Search | Direct HTTPS to `api.openai.com/v1/responses` (`web_search`) |
| **Gemini (Google)** | Fast Voice Q&A + Google Search Grounding | Direct HTTPS to `generativelanguage.googleapis.com` (`google_search` tool) |
| **Grok (xAI)** | Fast Voice Q&A + Live Web & X Search | Direct HTTPS to `api.x.ai/v1/responses` (`web_search`, `x_search`) |
| **Cursor Cloud Agents (Pro)** | Cloud Coding Mode + Webhook Callback | Direct HTTPS to `api.cursor.com/v0/agents` with personal Jynx webhook completion pings |
| **GitHub Copilot & PR Checks** | Read-Only PR Status (Wave 1) + Copilot Coding Agent (Pro) | Fine-grained GitHub PAT in Keychain; read-only GET PRs/CI or issue assignment to `copilot-swe-agent` |

---

## 3. Personal, Founder & Automation Presets (Beyond Coding)

Available as 1-tap presets in the Jynx iOS app (**Settings -> Agents -> +**):
- **n8n / Zapier / Make** (via Personal Webhook URL or MCP)
- **Claude Connectors** (Gmail, Google Calendar, Notion)
- **Personal Assistant**
- **Founder Ops**

---

## 4. Incoming Webhooks (`POST /v1/hook/:token` -> Voice Approval / Branching Flows)

Each iPhone inbox supports multiple named inbound webhooks (`GET/POST /v1/phone/webhooks`, `PATCH /v1/phone/webhooks/:id`, `POST /v1/phone/webhooks/:id/rotate`, `DELETE /v1/phone/webhooks/:id`, keeping legacy `"default"` 100% backwards-compatible; zero plaintext token stored on server or KVS) alongside reusable outbound HTTP targets. Payloads are normalized automatically, tagged with `webhook_id` and `webhook_source`, and spoken in AirPods (or routed silently as `flow_managed` with reliable Durable Object event buffering + `GET /v1/phone/webhook-events` / `POST /v1/phone/webhook-events/ack` + WebSocket `webhook_event` + APNs wake replay so mid-flow `Wait for Webhook` Flows resume deterministically even if iOS throttles silent pushes). An affirmative answer ("Investigate", "Fix it", or head nod) queues `[AUTO_LAUNCH]` to the Jynx Mac Companion or cross-platform Desktop Bridge (`cli/bridge.mjs`):

- **GitHub & GitHub Copilot** (Actions workflow failures, Pull Requests including Copilot Coding Agent PRs, Issues)
- **Cursor Cloud Agents** (`Cursor-Agent-Webhook/1.0` `statusChange` callbacks for `FINISHED` PR links and `ERROR` alerts)
- **Sentry** (production error & crash spikes)
- **Vercel** (deployment failures & completions)
- **Linear** (urgent & assigned issues)
- **Stripe** (payment, dispute, and subscription events)
- **Cloudflare** (Workers error rate, health check, DDoS, and recovery alerts)
- **PostHog** (threshold alerts, exception spikes, and action events)
- **App Store Connect / TestFlight** (review approvals, rejections, invalid binaries, and beta crash feedback)
- **n8n / Zapier / Make / Custom JSON** (arbitrary `{ title, message, urgency, choices }` payloads)

---

## 5. Setup Channels, Packages & Registries

| Channel | URL / Command | Status |
| :--- | :--- | :--- |
| **Human Setup Guide** | `https://getjynx.app/setup` (also serves Markdown via `Accept: text/markdown`) | Live |
| **Agent Setup Guide (Markdown)** | `https://getjynx.app/setup.md` (interactive setup prompt for any AI agent) | Live |
| **AI Agent Setup Skill** | `https://getjynx.app/skill.md` / `curl -fsSL https://getjynx.app/install-skill.sh \| sh` | Live |
| **Auto-Setup CLI & Desktop Bridge (npm)** | `npx -y getjynx --skill --with-rules`, `npx -y getjynx pair`, `npx -y getjynx stats [--days <N>] [--refresh] [--json]`, `npx -y getjynx bridge [start\|add\|install]`, `npx -y getjynx doctor --ping`, `npx -y getjynx test`, `npx -y getjynx profile <list\|save\|use\|delete>`, `npx -y getjynx undo [session] [--list]` (`https://www.npmjs.com/package/getjynx`) | Live |
| **Windows / WSL2 / Linux Bridge** | `https://getjynx.app/windows` / `irm https://getjynx.app/install-windows.ps1 \| iex` (Auto-Away desk presence, per-session FIFO task queueing, 2-tier automatic failover, smart keep-awake, voice session launcher, headless `--resume`, TTL-enforced `[FLOW_ACTION]` & webhook auto-launch) | Live |
| **Claude Code Native Plugin** | `/plugin marketplace add jynxapp/jynx` -> `/plugin install jynx` (`.claude-plugin/marketplace.json`) | Live |
| **Public Open-Source Companion Repo** | `https://github.com/jynxapp/jynx` (CLI, hooks, `skills/jynx-setup`, `.claude-plugin`, MCP manifests, public Issues) | Live (Public, MIT) |
| **Official MCP Registry** | `app.getjynx/jynx` on `https://registry.modelcontextprotocol.io` (verified via `https://getjynx.app/.well-known/mcp-registry-auth`) | Live (`1.1.0`) |
| **PulseMCP** | Auto-ingested from Official MCP Registry | Auto-synced |
| **Glama Connectors** | `https://glama.ai/mcp/connectors/app.getjynx/jynx` (verified & healthy test profile) | Live |
| **mcptry Directory** | `https://mcptry.com/servers/app.getjynx/jynx` (claimed via `/.well-known/mcptry-verify.txt`, score `82/100`) | Live |
| **Awesome Remote MCP Servers** | `https://github.com/punkpeye/awesome-remote-mcp-servers` (PR opened with Glama badge + backlink on `getjynx.app`) | PR Submitted |
| **LLM / Agent Discovery Docs** | `https://getjynx.app/llms.txt`, `https://getjynx.app/llms-full.txt`, `https://getjynx.app/.well-known/mcp/server-card.json` | Live |

---

## 6. Apple Surfaces, OS Integrations & Deep Links

- **iPhone & iPad (iOS 18+):** App ID `6846554119`, Bundle ID `app.getjynx`, Smart App Banner on `getjynx.app`.
  - Dynamic Island & Lock Screen Live Activities (one-tap Yes/No + 2-second undo safety catch)
  - Home Screen & Lock Screen Widgets + Control Centre / Action Button AppIntents
  - iOS Shortcuts & URL Deep Links:
    - `jynx://listen?url=<encoded_url>` ("Send to Ears" article/PR audio briefing)
    - `jynx://listen?text=<encoded_text>` ("Send to Ears" arbitrary text briefing)
    - `jynx://idea?repo=<name>&text=<encoded_idea>` (Voice-to-Ship idea capture + Mac queue)
    - `jynx://flow/import?...` (sanitized shareable `FlowBundle` deep link; 16 KB cap, strips webhook URLs/secrets, recreates referenced Automations and Connection Presets cleanly, disabled until user review, URL-validated by `FlowSecurity.isSafePublicUrl`)
  - **Native VisionKit QR Pairing & Inline Session Approvals:** Built-in iPhone VisionKit QR scanner (supporting `https://api.getjynx.app/pair/...`, `jynx://pair?...`, and 8-letter pairing codes with strict official-host allowlist and explicit confirmation), inline permission acceptance cards right inside each session chat (with Confirm Guard, inline diffs, direct session-jump pills, and hands-free Live voice prompts when Live), quick-jump harness strip, and composer `Steer now` vs `Queue next` controls.
  - **Curated 1-Tap Flow Gallery & Voice Flow Smith:** 20+ curated 1-tap Flow recipes (`FlowGalleryCatalog`) installed atomically as cycle-free v2 DAG bundles (`FlowStore.installBundle`), plus Voice **Flow Smith** to compile spoken automation ideas directly into editable v2 DAG Flows.
  - **100% Local Usage Analytics & 365-Day Aurora Heatmap:** On-device `UsageLedgerStore` (protected with `NSFileProtectionCompleteUntilFirstUserAuthentication`, excluded from iCloud backup, 400-day rolling retention) powers the 365-day Aurora activity heatmap and Year/ROI card alongside desktop `npx getjynx stats` (`~/.jynx/usage-analytics.json`, `0o600`, strictly local and never uploaded).
  - **Composable Automations, Connections & Branching Flows Relay:** Cross-platform `[FLOW_ACTION ... ttl_sec="N" created_at="ms"]` bridge in both `JynxMac` and `cli/bridge.mjs` backed by zero-trust `~/.jynx/flow-allowlist.json` (`scripts` IDs, zero shell execution, argv-safe) plus Darwin-only `imessage` relays to any configured recipient with live delivery confirmation, expanded 10-slot silent APNs `watcher_wake` queue (covering scheduled Flows plus mid-flow `Timed Delay` `resumeAt` and `Wait for Webhook` `expiresAt` deadlines), reliable `flow_managed` inbound webhook buffering + replay (7-day TTL), reusable **Automations** (including structured web/price watchers and outbound webhook refs), inline/preset **Connections** (including HealthKit elevated/low heart rate checked when Apple Health syncs, Logic Gates, and Parallel Split/Join), plus **Harness Automations Sync & On-Demand Run** (`PUT /v1/agent/harness-automations`, `GET /v1/phone/harness-automations`, `POST /v1/phone/harness-automations/run`) auto-surfacing Antigravity sidecars, Claude Code scheduled tasks, Codex automations, Grok Build (formerly Cursor) automations, Gemini CLI automations, OpenCode automations, and macOS LaunchAgents in the iOS Automations library (`[RUN_AUTOMATION id="..."]`).
  - `CMPedometer` (optional run distance on "Shipped on a Run" Aurora Share Cards)
  - CallKit urgent ring & unanswered-question escalation timer
- **AirPods & Bluetooth Audio:**
  - AirPods Transparency mode design
  - AirPods Pro head gestures (CoreMotion nod yes / shake no)
  - Auto-Stereo A2DP (preserves stereo music quality on Car Bluetooth & AirPods)
- **Apple Watch (watchOS):** Native companion (`app.getjynx.watchkitapp`) synced via WatchConnectivity.
- **Apple CarPlay:** Native Apple-entitled Communication App dashboard (`Jynx` and `Agents` tabs + Pause All kill switch) + Commute Mode steering-wheel controls.
- **macOS (macOS 14+ Universal `arm64` + `x86_64`):** `Jynx Mac.app` menu bar companion with signature Jynx Orb icon (`https://getjynx.app/mac`, `curl -fsSL https://getjynx.app/install-mac.sh | sh`, `https://getjynx.app/downloads/JynxMac.zip`). Features **Auto-Away** local desk presence (`POST /v1/desktop/presence`), a native **MacBook Notch / floating top-edge dock** showing live agent pills and 1-click approvals, per-session FIFO task queueing, automatic 2-tier failover & cross-agent handoffs, local `usage-analytics.json` ROI display, 1-click **Connect All Agents & Listeners**, menu bar pending badge & quick-approve popover, 3-minute unanswered stall alerts, headless `--resume` voice runner (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode) with per-agent persona & "Call me" sync, smart IOPMAssertion keep-awake, voice session launching in approved folders, and webhook / Voice-to-Ship `[AUTO_LAUNCH]` executor.
- **Antigravity Native Voice Sidecar:** Zero-token `jynx-voice-listener` sidecar (`~/.gemini/config/sidecars/jynx-voice-listener/listener.mjs`) with per-conversation FIFO queueing, pre-emptive `quotaInfo.remainingFraction` failover, and bidirectional live session sync (`PUT /v1/agent/sessions` and `POST /v1/agent/sessions/lifecycle`) that mirrors session archives, unarchives, and deletions between Antigravity (or local harnesses) and Jynx while delivering voice requests straight into exact open Antigravity conversations with per-agent personality and "Call me" support.

---

## 7. On-Device & Optional BYOK Voice / AI Engines

- **On-Device TTS (default, zero cloud audio):** Gradium Phonon 31m (recommended default for new users: compact ~170 MB CoreML download, nearly 3x smaller than Kokoro, ~20-40 ms true streaming on Apple Neural Engine, 25 English voices, Apache 2.0), Kokoro (5 studio voices + custom technical IPA lexicon; existing Kokoro users stay unaffected), PocketTTS (with 100% on-device voice cloning), Supertonic 3, and optional beta LLM voices (NeuTTS 2E & Chatterbox Nano in Voice Settings), paired with an upgraded on-device pronunciation and cadence engine (natural acronyms, plural acronyms, and bare domains like `.com.au`) + 0ms cold-start greeting cache.
- **On-Device ASR:** FluidAudio ASR + Apple Speech + optional 445 MB Sharper Hearing local model.
- **On-Device Conversational Intelligence:** Apple Intelligence Foundation Models with deterministic local fallbacks.
- **Optional BYOK Cloud Voices (Pro, direct device-to-provider):** ElevenLabs, OpenAI TTS.
- **Optional End-to-End Encryption (Pro):** `X25519 + HKDF-SHA256 + AES-256-GCM` between your computer and iPhone.
- **Zero-Leak Secret Redaction (Default On):** Local hooks (`cli/hook.mjs`), the universal history & capability sync engine (`cli/session-history-sync.mjs`), and server webhook normalizers (`server/src/webhooks.ts`) scrub API keys, JWTs, bearer headers, private keys, and URL credentials (`[REDACTED:...]`), strip raw local filesystem paths from capability manifests, and withhold `context.diff` for `.env`, `.ssh`, `credentials`, and `secrets.*` files before payloads leave the machine or enter the inbox.
- **Workspace Boundary Guard, Diff Digest & Pre-Turn Checkpoints:** Local hooks require explicit confirmation whenever an agent attempts to edit or run mutating commands on files outside the active workspace (`cwd`). In Antigravity, out-of-workspace edit prompts route straight to Jynx (AirPods or iPhone Session Chat) with `Allow this time`, `Always in this chat`, `Always allow`, and `No` (with sensitive files like `.env` and `.ssh` always requiring explicit once-only confirmation and never auto-allowed), falling back to the desktop modal when at the keyboard or offline. Hooks also include a concise file/line blast-radius digest on `Stop` completions (escalating large diffs) and capture non-destructive pre-turn git checkpoints (`git stash create` + pre-existing untracked files) for voice rollback (`"undo"`) or `npx -y getjynx undo`.
