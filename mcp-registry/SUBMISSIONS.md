# MCP Directory & Registry Submission Kit for Jynx

All manifests in this folder point to Jynx's live remote MCP Streamable HTTP + OAuth 2.1 server (`https://api.getjynx.app/mcp`, exposing 9 tools: `tell`, `ask`, `get_answer`, `cancel`, `listen`, `presence`, `status`, `sync_history`, `register_capabilities`) and authoritative agent docs (`https://getjynx.app/llms-full.txt`).

## 1. Official MCP Registry (`registry.modelcontextprotocol.io`)
Domain ownership is proven via DNS/HTTPS on `getjynx.app` (and `/.well-known/mcp/server-card.json` is served live).
```bash
# Install the official publisher CLI (once)
brew install mcp-publisher
# Authenticate with DNS/HTTP for app.getjynx
mcp-publisher login dns --domain getjynx.app
# Publish server.json
mcp-publisher publish mcp-registry/server.json
```

## 2. Smithery (`https://smithery.ai/new`)
- **Remote MCP URL:** `https://api.getjynx.app/mcp`
- **Transport:** Streamable HTTP (OAuth 2.1)
- **Title:** `Jynx: Voice for AI Coding Agents`
- **Homepage:** `https://getjynx.app`
- **Config file:** `mcp-registry/smithery.yaml`

## 3. Glama (`https://glama.ai/mcp/servers`)
- Submit repository `https://github.com/jynxapp/jynx` (or remote URL `https://api.getjynx.app/mcp`) with `mcp-registry/glama.json`.

## 4. PulseMCP (`https://www.pulsemcp.com/submit`)
- **Name:** Jynx
- **URL:** `https://getjynx.app`
- **MCP Endpoint:** `https://api.getjynx.app/mcp`
- **Summary:** Hands-free, 100% on-device AirPods voice control for all 11 canonical coding harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude Desktop) plus any MCP coding agent across iPhone, Apple Watch, and CarPlay.

## 5. `awesome-mcp-servers` PR Entry (punkpeye/awesome-mcp-servers & wong2/awesome-mcp-servers)
Add under **Developer Tools / Communication**:
```markdown
- [Jynx](https://getjynx.app) - Hands-free, 100% on-device AirPods voice control for coding agents across iPhone, Apple Watch, and CarPlay (Streamable HTTP + OAuth 2.1, optional X25519 + AES-256-GCM E2EE).
```

## 6. Publish `getjynx` CLI to npm
```bash
cd cli
npm publish --access public
```
Once published, any developer can wire up all 11 canonical coding harnesses (Claude Code, Antigravity, Codex, Grok Build / Cursor, Gemini CLI, OpenCode, Windsurf, VS Code Copilot, Cline, Roo Code, Claude Desktop) plus unified native hooks for all 5 hook-capable harnesses with:
```bash
npx getjynx
```
