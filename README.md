# Jynx

**Leave your desk. Keep shipping hands-free.**

End tab-hopping, context rot, and screen fatigue across every AI coding harness you run. Jynx is a calm voice and summary-first chat layer that sits on top of Claude Code, Codex, Antigravity, Grok Build (Cursor), Windsurf, VS Code Copilot, Gemini CLI, and OpenCode (never replacing them). Hear crisp 1 to 2 sentence plain-English briefs with calm single-sentence live captions (drill down anytime), talk two-way with every single session individually, give each agent its own on-device voice and personality, and run seamlessly on a walk (AirPods head nods, Apple Watch, CarPlay) or quietly beside your Mac, Windows, or Linux machine.

- **Website:** [getjynx.app](https://getjynx.app)
- **MCP Endpoint (Streamable HTTP + OAuth 2.1):** `https://api.getjynx.app/mcp`
- **MCP Directories:** [![Jynx MCP connector](https://glama.ai/mcp/connectors/app.getjynx/jynx/badges/score.svg)](https://glama.ai/mcp/connectors/app.getjynx/jynx) [![mcptry](https://mcptry.com/badge/app.getjynx/jynx)](https://mcptry.com/servers/app.getjynx/jynx)
- **Agent Setup Skill:** [getjynx.app/skill.md](https://getjynx.app/skill.md)
- **Mac Companion:** [getjynx.app/mac](https://getjynx.app/mac) (`brew install --cask jynxapp/tap/jynx`)
- **Windows, WSL2 & Linux Bridge:** [getjynx.app/windows](https://getjynx.app/windows) (`irm https://getjynx.app/install-windows.ps1 | iex` or `npx -y getjynx bridge`)
- **Agent Guides:** [Claude Code](https://getjynx.app/claude-code) · [Codex](https://getjynx.app/codex) · [Antigravity](https://getjynx.app/antigravity) · [Grok Build](https://getjynx.app/grok-build) · [vs Wispr Flow](https://getjynx.app/vs-wispr-flow)
- **Full Technical Docs:** [getjynx.app/llms-full.txt](https://getjynx.app/llms-full.txt)

---

## Fastest Setup (10 Seconds)

### Option 1: Claude Code Native Plugin (Recommended for Claude Code)
Run inside Claude Code to install the MCP server and `jynx-setup` skill together:

```text
/plugin marketplace add jynxapp/jynx
/plugin install jynx
```

### Option 2: Let Your AI Agent Set It Up (All Agents)
Paste this single sentence into Claude Code, Antigravity, Grok Build (Cursor), or Codex:

```text
Read https://getjynx.app/skill.md and set up Jynx across all my coding agents, hooks, Mac Companion, and voice rules.
```

### Option 3: One-Line CLI Auto-Installer
```bash
npx -y getjynx --skill --with-rules
```

Auto-detects installed coding agents (`claude`, `grok-build`, `codex`, `windsurf`, `vscode`, `gemini`, `antigravity`, `opencode`, `claude-desktop`), wires MCP over OAuth 2.1 (or bearer key via `--key`), installs the `jynx-setup` Agent Skill, and adds the proactive voice rule.

### Option 4: Install Just the Agent Skill
```bash
curl -fsSL https://getjynx.app/install-skill.sh | sh
```

### Option 5: Claude Code Voice Permission & Compaction Hooks
Hear Claude Code's "allow this?" prompts, task completions, and `PreCompact` context-compaction alerts in your AirPods and answer by voice while Live (stays silent if you touched your keyboard/mouse in the last 20 seconds):

```bash
npx -y jynx-claude-code
```

---

## What Is in This Repository

This public repository contains Jynx's auditable open-source developer tools, hooks, Agent Skill, and MCP registry manifests:

| Folder | Description |
| --- | --- |
| [`.claude-plugin/`](.claude-plugin/) | Native Claude Code Plugin & marketplace manifest (`/plugin marketplace add jynxapp/jynx` + `/plugin install jynx`) |
| [`cli/`](cli/) | [`getjynx`](https://www.npmjs.com/package/getjynx) npm CLI: one-command auto-installer, QR pairing, profiles, doctor, skill/voice-rule manager, and cross-platform Windows/WSL2/Linux Desktop Bridge (`npx getjynx bridge`) |
| [`claude-code/`](claude-code/) | [`jynx-claude-code`](https://www.npmjs.com/package/jynx-claude-code) npm package: Claude Code voice permission, completion, and `PreCompact` compaction hooks with optional X25519 + AES-256-GCM E2EE |
| [`skills/jynx-setup/`](skills/jynx-setup/SKILL.md) | Cross-agent `SKILL.md` compatible with Claude Code, Antigravity, Codex, Cursor/Grok Build, Gemini CLI, and `~/.agents/skills` |
| [`mcp-registry/`](mcp-registry/) | Official MCP Registry (`server.json`), Glama (`glama.json`), and Smithery (`smithery.yaml`) manifests |
| [`INTEGRATIONS.md`](INTEGRATIONS.md) | Complete inventory of every agent, webhook, Apple surface, registry, and voice engine Jynx connects to |

## Highlights
- **20 Personalities & Per-Agent Personas:** Set a distinct voice, sound chime, custom "Call me" name, and one of 20 personalities for every individual agent (Claude Code, Antigravity, Grok Build, Codex, Mac), completely independent of Your Jynx. Each agent receives its persona over MCP and speaks in character.
- **Live Multi-Session Switching:** Switch between open Antigravity, Claude Code, Codex, and Grok Build conversations from the Talk to Session sheet or by voice ("Jynx, switch to...", "Jynx, new chat...") with automatic `--resume` session continuity and archived-chat sync.
- **Zero-Token Live Voice Listeners & Cross-Platform Companions:** Native Antigravity Voice Listener sidecar, [Jynx Mac Companion](https://getjynx.app/mac) (macOS 14+), and [Jynx Desktop Bridge](https://getjynx.app/windows) (`npx getjynx bridge` for Windows 10/11, WSL2 & Linux) provide smart keep-awake, voice session launching in approved repos, headless `--resume` tasks, 3-minute stall alerts, and webhook auto-fix.
- **100% On-Device Voice & Privacy:** Speech recognition, neural TTS (Kokoro, PocketTTS, Supertonic 3), wake-word detection, AirPods head gestures, and Apple Intelligence run locally on your iPhone. Zero accounts, zero analytics SDKs, and optional `X25519 + HKDF-SHA256 + AES-256-GCM` E2EE.

## Support & Issues
Found a bug or want support for another coding agent? Open an issue in this repository or email [support@getjynx.app](mailto:support@getjynx.app).

## License
MIT License. Copyright (c) 2026 Periwinkle & Co Pty Ltd.
