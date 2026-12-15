# getjynx

Connect Claude Code, Grok Build (Cursor), Codex CLI, Windsurf, VS Code Copilot, Gemini CLI, Antigravity, OpenCode, and Claude Desktop to [Jynx](https://getjynx.app) in one command.

## Usage

```bash
npx getjynx
```

By default, `getjynx` auto-detects installed coding agents on your machine and configures zero-key OAuth 2.1 pairing against `https://api.getjynx.app/mcp`.

### Options

- `--tools <list>`: Configure specific clients (`claude,grok-build,codex,windsurf,vscode,gemini,antigravity,opencode,claude-desktop`)
- `--key <agent_key>`: Optional bearer key (also installs voice permission/notification hooks where supported)
- `--skill`: Install the `jynx-setup` Agent Skill across detected agents (`~/.agents/skills`, `~/.claude/skills`, `~/.gemini/config/skills`, `~/.codex/skills`, `~/.cursor/skills`)
- `--with-rules`: Also add a global "talk via Jynx when Live" rule to detected agents
- `--dry-run`: Preview changes without modifying any files
- `--uninstall`: Cleanly remove Jynx configuration from selected tools

Learn more at [getjynx.app](https://getjynx.app).
