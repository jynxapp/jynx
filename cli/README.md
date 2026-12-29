# getjynx

Layer [Jynx](https://getjynx.app) (the hands-free voice and summary-first chat interface for the agentic computer) on top of Claude Code, Grok Build (Cursor), Codex CLI, Antigravity, Windsurf, VS Code Copilot, Cline, Roo Code, Gemini CLI, OpenCode, and Claude Desktop in one command. Replaces nothing; ends multi-agent context overwhelm and desk tethering.

## Usage

```bash
npx getjynx --pair <setup_token>
npx getjynx
npx getjynx pair
npx getjynx stats
npx getjynx bridge add ./my-app
npx getjynx bridge install
npx getjynx bridge
npx getjynx doctor --ping
npx getjynx test
npx getjynx profile save work
npx getjynx profile use personal
npx getjynx undo --list
npx getjynx undo
```

Prefer a walkthrough? See the [Human Setup Guide](https://getjynx.app/setup) or point your AI agent at [`https://getjynx.app/setup.md`](https://getjynx.app/setup.md).

By default, `getjynx` auto-detects installed coding agents on your machine and configures zero-key OAuth 2.1 pairing against `https://api.getjynx.app/mcp`.

### Options

- `--pair <setup_token>`: Redeem a 10-minute single-use setup token (`jynx_setup_...`) from the Jynx iPhone app to provision dedicated per-harness keys (`~/.jynx/keys/<harness>.json`), a dedicated Desktop Companion key (`~/.jynx/keys/companion.json`), and non-secret `~/.jynx/config.json` in one command
- `--tools <list>`: Configure specific clients (`claude,grok-build,codex,windsurf,vscode,cline,roo,gemini,antigravity,opencode,claude-desktop`)
- `--key <agent_key>`: Optional single-agent bearer key (also installs voice permission/notification hooks and the Antigravity live voice listener where supported)
- `--preserve-existing`: Skip tools that already have a configured Jynx entry (prevents overwriting per-agent bearer keys)
- `--skill`: Install the `jynx-setup` Agent Skill across detected agents (`~/.agents/skills`, `~/.claude/skills`, `~/.gemini/config/skills`, `~/.codex/skills`, `~/.cursor/skills`)
- `--with-rules`: Also add a global "talk via Jynx when Live" rule to detected agents
- `--dry-run`: Preview changes without modifying any files
- `--uninstall`: Cleanly remove Jynx configuration from selected tools
- `pair [CODE] [--name <label>] [--tools <list>] [--preserve-existing] [--skill] [--with-rules] [--no-test]`: Scan a terminal QR code using the built-in VisionKit QR scanner in the Jynx iPhone app (official-host allowlist + explicit confirmation) or pass your 8-letter pairing code directly to mint a scoped agent key, configure all detected tools, and run an AirPods voice test
- `stats [--days <N>] [--refresh] [--json]` (aliases `usage`, `roi`): 100% local cross-harness usage and subscription ROI report across Claude Code, Antigravity, Codex, Gemini CLI, OpenCode, Cline, Roo Code, Grok Build (Cursor), VS Code Copilot, and Windsurf. Incrementally scans local session logs from byte 0 into `~/.jynx/usage-analytics.json` (`0o600`, strictly local and never uploaded) and compares API-equivalent value and cache-read savings against optional monthly plans in `~/.jynx/subscriptions.json`
- `bridge [start|add <dir>|remove <name>|list|install|uninstall|status] [--tool <agent>] [--name <label>] [--no-keep-awake] [--always-awake] [--dry-run] [--json]`: Cross-platform Desktop Bridge for Windows 10/11, WSL2, and Linux (Auto-Away desk presence, per-session FIFO queueing, automatic 2-tier failover on `429`/`529`/quota errors, E2EE-safe cross-agent handoffs, voice session launching in Windows Terminal/PowerShell/tmux, headless `--resume` voice tasks, smart keep-awake via Win32 `SetThreadExecutionState` or `systemd-inhibit`, 3-minute stall alerts, webhook auto-fix, and silent login auto-start)
- `doctor [--ping] [--json]`: Audit configured clients, hooks across all hook-capable harnesses, Antigravity sidecar, voice rules, Mac Companion, Desktop Bridge, saved profiles, and optional live MCP `presence` latency (supports `~/.jynx/keys/<harness>.json`, `~/.jynx/keys/companion.json`, and `~/.jynx/config.json`)
- `test [--message <text>] [--key <agent_key>] [--json]`: Check live presence and send a brief spoken test greeting to your AirPods (works immediately using `~/.jynx/keys/*.json`, `~/.jynx/config.json`, or any paired client config, even before restarting your IDE)
- `profile <list|save|use|delete> [name] [--dry-run] [--json]`: Snapshot and switch named Work/Personal profiles in `~/.jynx/profiles.json` while preserving distinct per-agent Pro keys (`~/.jynx/keys/<harness>.json` and `~/.jynx/keys/companion.json`) and E2EE config
- `undo [session] [--list] [--dry-run] [--force] [--json]`: Inspect or restore non-destructive pre-turn git checkpoints captured automatically before each agent turn (preserving pre-existing untracked files)

### Live Voice Listeners, Mid-Flight Steering, Failover & Local Usage Analytics
- **Mid-Flight Steering & Hook Parity (`PreToolUse` / `PostToolUse` / `AfterTool`):** Installs voice hooks with explicit `--harness <id>` routing across Claude Code, Grok Build (Cursor), Codex, Gemini CLI, and Antigravity (including workspace write-boundary protection, option-picker modal routing, `SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `AfterTool`, and `asyncRewake: true` background `Listen` where supported) so steering notes (`priority: "steer"` from AirPods or iPhone Session Chat) decrypt locally and inject mid-turn while preserving queued follow-ups (`priority: "queue"`).
- **Universal Harness Session History Sync:** Bundled `session-history-sync.mjs` (triggered on local hooks and background sweeps via Mac Companion / Desktop Bridge) silently mirrors conversational turns started in Claude Code, Antigravity, Codex, Grok Build (Cursor), Gemini CLI, OpenCode, VS Code Copilot, Cline, Roo Code, and Windsurf into Jynx (7-day retention, 60 turns/session, hardened secret redaction, fail-closed optional X25519 + AES-256-GCM E2EE, rename-safe via `external_id`, zero push/TTS interruption). OAuth-only or remote MCP clients (such as Claude Desktop or custom MCP clients) stay synced via the `sync_history` MCP tool.
- **Harness-Agnostic Capability Manifests:** Each harness publishes its normalized models, modes (Plan Mode, Permissions with `is_unrestricted` metadata), projects (opaque IDs, zero raw local paths), plugins/skills/MCPs, user + Jynx hooks, and automations (`PUT /v1/agent/capabilities` or MCP `register_capabilities`) so Jynx surfaces harness-native controls dynamically while preserving all existing user hooks.
- **Headless & Interactive Parity Across Harnesses:** Works with [Jynx Mac Companion](https://getjynx.app/mac) on macOS (including Auto-Away desk presence, MacBook Notch / floating top-edge dock, per-session FIFO queueing, and 2-tier automatic failover) or [Jynx Desktop Bridge](https://getjynx.app/windows) (`npx getjynx bridge`) on Windows, WSL2, and Linux across Claude Code, Antigravity (plus its zero-token native sidecar listener), Codex, Grok Build (Cursor), Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, and Roo Code.
- **100% Local Usage Analytics (`npx getjynx stats`):** Reads local harness logs incrementally from byte 0 (`~/.jynx/usage-analytics.json`, `0o600`, zero network upload) to report cross-harness token usage, API-equivalent value, cache-read savings, and subscription ROI, surfaced in both `Jynx Mac.app` and alongside the iOS 365-day Aurora heatmap.

### Troubleshooting
- **HTTP `401` on `--pair <setup_token>`:** Setup tokens expire after 10 minutes and are single-use. Generate a fresh 1-command setup in the Jynx iOS app (**Settings -> Agents -> + -> 1-Command Setup**) and re-run `npx getjynx --pair <new_token>` (add `--force` to rotate already-paired per-harness keys).
- **HTTP `401` on `doctor --ping`, `test`, or an agent MCP call:** The saved key in `~/.jynx/keys/<harness>.json`, `~/.jynx/keys/companion.json`, `~/.jynx/config.json`, or the agent's MCP config was revoked or rotated. Run `npx getjynx doctor --ping` to see which credential source failed, then re-pair with `npx getjynx --pair <new_token> --force` or `npx getjynx pair`.

### Composable Automations, Named Webhooks & Branching Flows (`[FLOW_ACTION]` & Allowlist)
- **Zero-trust script allowlist (`~/.jynx/flow-allowlist.json`):** Pre-approve local `scripts` (ID mapped to `command`, `args`, optional `cwd`, zero shell execution). Unlisted script IDs are always rejected. On macOS, `imessage` flow actions send via argv-safe `osascript` to any recipient configured in the automation and report delivery status back to the phone.
- **TTL-enforced `[FLOW_ACTION]` relay:** Reusable Automations inside Branching Flows pass `ttl_sec` and `created_at` metadata enforced in both `api.getjynx.app` and desktop clients (`JynxMac` + `cli/bridge.mjs`) so time-sensitive actions never fire hours late.
- **Named Webhooks, `Wait for Webhook` & Sanitized Deep Links:** Share Branching Flows via `jynx://flow/import` (16 KB cap, stripped of webhook secrets, disabled until reviewed). Named inbound webhooks support `flow_managed` routing with reliable Worker event buffering + replay so mid-flow `Wait for Webhook` steps resume deterministically without double-alerting, and expanded multi-slot `watcher_wake` keeps scheduled Flows, `Timed Delay` resumes, and webhook timeouts armed.

Learn more at [getjynx.app](https://getjynx.app).
