# Jynx Integrations & Connection Map

Master inventory of everything **Jynx** (`app.getjynx`, `https://getjynx.app`) layers on top of, connects to, is discovered through, or can be triggered by. Jynx complements every coding harness rather than replacing them, uniting parallel sessions behind concise voice summaries, two-way per-session control, and multiple personalities.

---

## 1. AI Coding Agents & MCP Clients (`https://api.getjynx.app/mcp`)

Protocol: **MCP Streamable HTTP + OAuth 2.1 (PKCE)** (or scoped per-agent bearer token).
Tools exposed (7): `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`.

| Client / Agent | Connection Method | Native Hooks / Extras |
| :--- | :--- | :--- |
| **Claude Code** | Native plugin (`/plugin marketplace add jynxapp/jynx` + `/plugin install jynx`), `npx -y getjynx --tools claude`, or `claude mcp add --transport http jynx https://api.getjynx.app/mcp` | Voice permission prompts, completions, `PreCompact` compaction alerts & stop hooks via `npx -y jynx-claude-code` (`~/.claude/settings.json`), global rule in `~/.claude/CLAUDE.md` |
| **OpenAI Codex CLI** | `npx -y getjynx --tools codex` or `codex mcp add jynx --url https://api.getjynx.app/mcp` | `notify` hook in `~/.codex/config.toml`, global rule in `~/.codex/AGENTS.md` |
| **Grok Build (formerly Cursor)** | One-click `cursor://` deeplink on `getjynx.app/#connect` or `npx -y getjynx --tools grok-build` (`~/.cursor/mcp.json`) | `stop` + `beforeShellExecution` hooks in `~/.cursor/hooks.json`, global rule in `~/.cursor/rules/jynx.mdc` |
| **Antigravity** | `npx -y getjynx --tools antigravity` (`~/.gemini/config/mcp_config.json`) | Global rule in `~/.gemini/config/AGENTS.md`, native skill in `~/.gemini/config/skills/jynx-setup/` |
| **Windsurf** | `npx -y getjynx --tools windsurf` (`~/.codeium/windsurf/mcp_config.json`) | Streamable HTTP + OAuth 2.1 |
| **VS Code (Copilot Agent Mode)** | One-click `vscode:mcp/install` deeplink on `getjynx.app/#connect` or `npx -y getjynx --tools vscode` | Streamable HTTP + OAuth 2.1 |
| **Gemini CLI** | `npx -y getjynx --tools gemini` (`~/.gemini/settings.json`) | `Notification` + `AfterAgent` hooks, global rule in `~/.gemini/GEMINI.md` |
| **OpenCode** | `npx -y getjynx --tools opencode` (`~/.config/opencode/opencode.json`) | Remote MCP server |
| **Claude Desktop** | `npx -y getjynx --tools claude-desktop` (`claude_desktop_config.json`) | Personal preferences voice rule |
| **Cline / Roo Code** | `npx -y getjynx --tools cline,roo` (`cline_mcp_settings.json` / `mcp_settings.json`) | Streamable HTTP + OAuth 2.1 or bearer token, optional rules in `~/Documents/Cline/Rules/jynx.md` and `~/.roo/rules/jynx.md` |
| **ChatGPT Connectors** | Remote MCP connector URL `https://api.getjynx.app/mcp` + 8-letter pairing code | Works for non-coding personal & research workflows |
| **Claude Connectors (Web/Mobile)** | Remote MCP connector URL `https://api.getjynx.app/mcp` + 8-letter pairing code | Pair alongside Gmail, Calendar, Notion connectors |
| **Any Custom MCP Client** | `https://api.getjynx.app/mcp` (Streamable HTTP + OAuth 2.1 + PKCE) | Machine-readable server card at `https://getjynx.app/.well-known/mcp/server-card.json` |

---

## 2. Personal, Founder & Automation Presets (Beyond Coding)

Available as 1-tap presets in the Jynx iOS app (**Settings -> Agents -> +**):
- **n8n / Zapier / Make** (via Personal Webhook URL or MCP)
- **Claude Connectors** (Gmail, Google Calendar, Notion)
- **Personal Assistant**
- **Founder Ops**

---

## 3. Incoming Webhooks (`POST /v1/hook/:token` -> Voice Approval -> Mac Auto-Launch)

Each iPhone inbox can generate a private webhook URL (zero plaintext token stored on server). Payloads are normalized automatically and spoken in AirPods; an affirmative answer ("Investigate", "Fix it", or head nod) queues `[AUTO_LAUNCH]` to the Jynx Mac Companion:

- **GitHub** (Actions workflow failures, Pull Requests, Issues)
- **Sentry** (production error & crash spikes)
- **Vercel** (deployment failures & completions)
- **Linear** (urgent & assigned issues)
- **Stripe** (payment, dispute, and subscription events)
- **Cloudflare** (Workers error rate, health check, DDoS, and recovery alerts)
- **PostHog** (threshold alerts, exception spikes, and action events)
- **App Store Connect / TestFlight** (review approvals, rejections, invalid binaries, and beta crash feedback)
- **n8n / Zapier / Make / Custom JSON** (arbitrary `{ title, message, urgency, choices }` payloads)

---

## 4. Setup Channels, Packages & Registries

| Channel | URL / Command | Status |
| :--- | :--- | :--- |
| **Human Setup Guide** | `https://getjynx.app/setup` (also serves Markdown via `Accept: text/markdown`) | Live |
| **Agent Setup Guide (Markdown)** | `https://getjynx.app/setup.md` (interactive setup prompt for any AI agent) | Live |
| **AI Agent Setup Skill** | `https://getjynx.app/skill.md` / `curl -fsSL https://getjynx.app/install-skill.sh \| sh` | Live |
| **Auto-Setup CLI & Desktop Bridge (npm)** | `npx -y getjynx --skill --with-rules`, `npx -y getjynx pair`, `npx -y getjynx bridge [start\|add\|install]`, `npx -y getjynx doctor --ping`, `npx -y getjynx test`, `npx -y getjynx profile <list\|save\|use\|delete>` (`https://www.npmjs.com/package/getjynx`) | Live (`1.7.2`) |
| **Windows / WSL2 / Linux Bridge** | `https://getjynx.app/windows` / `irm https://getjynx.app/install-windows.ps1 \| iex` (smart keep-awake, voice session launcher, headless `--resume`, webhook auto-launch) | Live |
| **Claude Code Voice Hooks (npm)** | `npx -y jynx-claude-code` (`https://www.npmjs.com/package/jynx-claude-code`) | Live (`0.5.2`) |
| **Claude Code Native Plugin** | `/plugin marketplace add jynxapp/jynx` -> `/plugin install jynx` (`.claude-plugin/marketplace.json`) | Live |
| **Public Open-Source Companion Repo** | `https://github.com/jynxapp/jynx` (CLI, hooks, `skills/jynx-setup`, `.claude-plugin`, MCP manifests, public Issues) | Live (Public, MIT) |
| **Official MCP Registry** | `app.getjynx/jynx` on `https://registry.modelcontextprotocol.io` (verified via `https://getjynx.app/.well-known/mcp-registry-auth`) | Live (`1.0.0`) |
| **PulseMCP** | Auto-ingested from Official MCP Registry | Auto-synced |
| **Glama Connectors** | `https://glama.ai/mcp/connectors/app.getjynx/jynx` (verified & healthy test profile) | Live |
| **mcptry Directory** | `https://mcptry.com/servers/app.getjynx/jynx` (claimed via `/.well-known/mcptry-verify.txt`, score `82/100`) | Live |
| **Awesome Remote MCP Servers** | `https://github.com/punkpeye/awesome-remote-mcp-servers` (PR opened with Glama badge + backlink on `getjynx.app`) | PR Submitted |
| **LLM / Agent Discovery Docs** | `https://getjynx.app/llms.txt`, `https://getjynx.app/llms-full.txt`, `https://getjynx.app/.well-known/mcp/server-card.json` | Live |

---

## 5. Apple Surfaces, OS Integrations & Deep Links

- **iPhone & iPad (iOS 18+):** App ID `6846554119`, Bundle ID `app.getjynx`, Smart App Banner on `getjynx.app`.
  - Dynamic Island & Lock Screen Live Activities (one-tap Yes/No + 2-second undo safety catch)
  - Home Screen & Lock Screen Widgets + Control Centre / Action Button AppIntents
  - iOS Shortcuts & URL Deep Links:
    - `jynx://listen?url=<encoded_url>` ("Send to Ears" article/PR audio briefing)
    - `jynx://listen?text=<encoded_text>` ("Send to Ears" arbitrary text briefing)
    - `jynx://idea?repo=<name>&text=<encoded_idea>` (Voice-to-Ship idea capture + Mac queue)
  - `CMPedometer` (optional run distance on "Shipped on a Run" Aurora Share Cards)
  - CallKit urgent ring & unanswered-question escalation timer
- **AirPods & Bluetooth Audio:**
  - AirPods Transparency mode design
  - AirPods Pro head gestures (CoreMotion nod yes / shake no)
  - Auto-Stereo A2DP (preserves stereo music quality on Car Bluetooth & AirPods)
- **Apple Watch (watchOS):** Native companion (`app.getjynx.watchkitapp`) synced via WatchConnectivity.
- **Apple CarPlay:** Native Apple-entitled Communication App dashboard (`Jynx` and `Agents` tabs + Pause All kill switch) + Commute Mode steering-wheel controls.
- **macOS (macOS 14+ Universal `arm64` + `x86_64`):** `Jynx Mac.app` v1.5.3 menu bar companion with signature Jynx Orb icon (`https://getjynx.app/mac`, `curl -fsSL https://getjynx.app/install-mac.sh | sh`, `https://getjynx.app/downloads/JynxMac.zip`). 1-click **Connect All Agents & Listeners**, menu bar pending badge & quick-approve popover, 3-minute unanswered stall alerts, headless `--resume` voice runner (Claude Code, Codex, Gemini CLI, OpenCode, Grok Build) with per-agent persona & "Call me" sync, smart IOPMAssertion keep-awake, voice session launching in approved folders, and webhook / Voice-to-Ship `[AUTO_LAUNCH]` executor.
- **Antigravity Native Voice Sidecar:** Zero-token `jynx-voice-listener` sidecar (`~/.gemini/config/sidecars/jynx-voice-listener/listener.mjs`) + live unarchived session sync hook (`PUT /v1/agent/sessions`) delivering voice requests straight into exact open Antigravity conversations with per-agent personality and "Call me" support.

---

## 6. On-Device & Optional BYOK Voice / AI Engines

- **On-Device TTS (default, zero cloud audio):** Kokoro (5 studio voices), PocketTTS, Supertonic 3 + 0ms cold-start greeting cache.
- **On-Device ASR:** FluidAudio ASR + Apple Speech + optional 600 MB Sharper Hearing local model.
- **On-Device Conversational Intelligence:** Apple Intelligence Foundation Models with deterministic local fallbacks.
- **Optional BYOK Cloud Voices (Pro, direct device-to-provider):** ElevenLabs, OpenAI TTS.
- **Optional End-to-End Encryption (Pro):** `X25519 + HKDF-SHA256 + AES-256-GCM` between Mac and iPhone.
- **Zero-Leak Secret Redaction (Default On):** Local hooks (`claude-code/hook.mjs` / `cli/hook.mjs`) and server webhook normalizers (`server/src/webhooks.ts`) scrub API keys, JWTs, bearer headers, private keys, and URL credentials (`[REDACTED:...]`), and withhold `context.diff` for `.env`, `.ssh`, `credentials`, and `secrets.*` files before payloads leave the machine or enter the inbox.
