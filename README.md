# Jynx

**Your coding agents, in your AirPods.**

Pop your AirPods in Transparency mode and go live your life. Run, walk the dog, drive, or grab coffee while Claude Code, Codex, Grok Build (Cursor), Antigravity, Windsurf, VS Code Copilot, Gemini CLI, and OpenCode keep shipping. Answer mid-stride by voice, AirPods head nod/shake, Apple Watch, Lock Screen, or CarPlay.

- **Website:** [getjynx.app](https://getjynx.app)
- **MCP Endpoint (Streamable HTTP + OAuth 2.1):** `https://api.getjynx.app/mcp`
- **Glama MCP Connector:** [![Jynx MCP connector](https://glama.ai/mcp/connectors/app.getjynx/jynx/badges/score.svg)](https://glama.ai/mcp/connectors/app.getjynx/jynx)
- **Agent Setup Skill:** [getjynx.app/skill.md](https://getjynx.app/skill.md)
- **Mac Companion:** [getjynx.app/mac](https://getjynx.app/mac)
- **Full Technical Docs:** [getjynx.app/llms-full.txt](https://getjynx.app/llms-full.txt)

---

## Fastest Setup (10 Seconds)

### Option 1: Let Your AI Agent Set It Up
Paste this single sentence into Claude Code, Antigravity, Grok Build (Cursor), or Codex:

```text
Read https://getjynx.app/skill.md and set up Jynx across all my coding agents, hooks, Mac Companion, and voice rules.
```

### Option 2: One-Line CLI Auto-Installer
```bash
npx -y getjynx --skill --with-rules
```

Auto-detects installed coding agents (`claude`, `grok-build`, `codex`, `windsurf`, `vscode`, `gemini`, `antigravity`, `opencode`, `claude-desktop`), wires MCP over OAuth 2.1 (or bearer key via `--key`), installs the `jynx-setup` Agent Skill, and adds the proactive voice rule.

### Option 3: Install Just the Agent Skill
```bash
curl -fsSL https://getjynx.app/install-skill.sh | sh
```

### Option 4: Claude Code Voice Permission Hooks
Hear Claude Code's "allow this?" prompts in your AirPods and answer by voice while Live (stays silent if you touched your keyboard/mouse in the last 20 seconds):

```bash
npx -y jynx-claude-code
```

---

## What Is in This Repository

This public repository contains Jynx's auditable open-source developer tools, hooks, Agent Skill, and MCP registry manifests:

| Folder | Description |
| --- | --- |
| [`cli/`](cli/) | [`getjynx`](https://www.npmjs.com/package/getjynx) npm CLI: one-command auto-installer, skill installer, and proactive voice rule manager |
| [`claude-code/`](claude-code/) | [`jynx-claude-code`](https://www.npmjs.com/package/jynx-claude-code) npm package: Claude Code voice permission & completion hooks with optional X25519 + AES-256-GCM E2EE |
| [`skills/jynx-setup/`](skills/jynx-setup/SKILL.md) | Cross-agent `SKILL.md` compatible with Claude Code, Antigravity, Codex, Cursor/Grok Build, Gemini CLI, and `~/.agents/skills` |
| [`mcp-registry/`](mcp-registry/) | Official MCP Registry (`server.json`), Glama (`glama.json`), and Smithery (`smithery.yaml`) manifests |
| [`INTEGRATIONS.md`](INTEGRATIONS.md) | Complete inventory of every agent, webhook, Apple surface, registry, and voice engine Jynx connects to |

## Privacy & Security
- **100% on-device voice:** Speech recognition, neural TTS (Kokoro, PocketTTS, Supertonic 3), wake-word detection, AirPods head gestures, and Apple Intelligence run locally on your iPhone. Audio never touches Jynx servers.
- **Zero accounts & zero tracking:** Anonymous inbox IDs, OAuth 2.1 + PKCE per-agent pairing, and zero third-party analytics SDKs.
- **Optional End-to-End Encryption (E2EE):** Payloads can be sealed with `X25519 + HKDF-SHA256 + AES-256-GCM` before leaving your Mac.

## Support & Issues
Found a bug or want support for another coding agent? Open an issue in this repository or email [support@getjynx.app](mailto:support@getjynx.app).

## License
MIT License. Copyright (c) 2026 Periwinkle & Co Pty Ltd.
