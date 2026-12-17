# Installing Jynx MCP Server for Cline & AI Coding Agents

Jynx is the hands-free voice and summary-first chat layer that sits on top of your AI coding harnesses (never replacing them), ending multi-agent context overwhelm and desk tethering over standard MCP Streamable HTTP + OAuth 2.1 (`https://api.getjynx.app/mcp`).

## Fastest Install (Recommended for Cline)

Add Jynx to Cline's MCP settings (`cline_mcp_settings.json`) using Streamable HTTP:

```json
{
  "mcpServers": {
    "jynx": {
      "url": "https://api.getjynx.app/mcp",
      "type": "streamableHttp",
      "disabled": false,
      "autoApprove": ["presence", "status"]
    }
  }
}
```

Or run the cross-agent installer CLI which configures Cline (and Roo Code, Claude Code, Antigravity, Codex, Grok Build, Windsurf, VS Code, Gemini CLI) automatically:

```bash
npx -y getjynx --tool cline --skill --with-rules
```

## Pairing With Your iPhone

1. Open the **Jynx** iOS app and tap **Settings -> Agents -> +** (or **Pair Agent**).
2. When Cline connects to `https://api.getjynx.app/mcp`, complete the OAuth 2.1 pairing flow using the one-time 8-letter code from your iPhone (or pass `--key <agent_token>` to `npx -y getjynx --tool cline --key <agent_token>`).
3. Verify the connection with:
   ```bash
   npx -y getjynx doctor
   ```

## Optional: Jynx Mac Companion (macOS 14+)

```bash
brew install --cask jynxapp/tap/jynx
```

## Tools Provided

- `presence` - Check if the user is Live on AirPods (and get their active personality and "Call me" preferences)
- `status` - Update the brief 3 to 5 word progress label on iPhone/Watch/Dynamic Island
- `tell` - Speak a 1 to 2 sentence natural prose update to the user's AirPods
- `ask` / `get_answer` - Ask a decision or approval question hands-free and receive the spoken/nodded/tapped answer
- `listen` - Receive live spoken voice instructions from the user
- `cancel` - Cancel a pending spoken question if no longer needed
