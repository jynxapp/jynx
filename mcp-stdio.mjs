#!/usr/bin/env node
/**
 * Jynx stdio MCP bridge for Glama introspection and stdio-only MCP clients.
 *
 * - Responds to initialize, ping, tools/list, resources/list, and prompts/list
 *   with zero external dependencies (even when JYNX_AGENT_TOKEN is unset).
 * - Forwards tools/call to https://api.getjynx.app/mcp (or JYNX_API_URL)
 *   when JYNX_AGENT_TOKEN is configured.
 */

import readline from "node:readline";

const SERVER_NAME = "jynx";
const SERVER_VERSION = "1.0.2";
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const API_URL = process.env.JYNX_API_URL || "https://api.getjynx.app/mcp";

const INSTRUCTIONS =
  "Jynx speaks to your user through their AirPods, Apple Watch, and CarPlay, and brings back what they say. " +
  "Call tell when you finish work or have news, ask when you need a decision or permission, and status to report your current task.";

const sessionProperty = {
  type: "string",
  maxLength: 40,
  description: "Short session or project name so the user knows which thread is speaking.",
};

const spokenProperty = {
  type: "string",
  maxLength: 600,
  description: "One or two short plain sentences spoken aloud in the user's AirPods (no code, markdown, or URLs).",
};

const textProperty = {
  type: "string",
  maxLength: 4000,
  description: "Full message shown on screen with any extra details.",
};

const contextProperty = {
  type: "object",
  description: "Optional structured card context shown on screen (unified diff, shell command, or file path).",
  properties: {
    diff: { type: "string", maxLength: 12000, description: "Unified git diff snippet." },
    command: { type: "string", maxLength: 2000, description: "Shell command preview." },
    file_path: { type: "string", maxLength: 400, description: "Relevant file path." },
    language: { type: "string", maxLength: 40, description: "Language hint (e.g. swift, ts, bash)." },
  },
};

const TOOLS = [
  {
    name: "tell",
    description: "Speak an update to the user in their AirPods without waiting for a reply.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        spoken: spokenProperty,
        text: textProperty,
        context: contextProperty,
        session: sessionProperty,
        level: { type: "string", enum: ["urgent", "tell", "quiet"], description: "Interruption level." },
        needs_user: { type: "boolean", description: "True when the user must act on this update." },
        expires_in: { type: "integer", minimum: 30, maximum: 86400, description: "Seconds before expiry (default 3600)." },
      },
      required: ["spoken"],
    },
  },
  {
    name: "ask",
    description: "Ask the user a question in their AirPods and wait up to 25 seconds for their spoken or head-nod answer.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        spoken: spokenProperty,
        text: textProperty,
        context: contextProperty,
        session: sessionProperty,
        choices: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 4, description: 'Optional short choices (e.g. ["yes", "no"]).' },
        confirm: { type: "boolean", description: "Require a full spoken confirmation phrase for high-impact actions." },
        level: { type: "string", enum: ["urgent", "ask"], description: "Interruption level." },
        expires_in: { type: "integer", minimum: 30, maximum: 86400, description: "Seconds before expiry (default 600)." },
        wait_seconds: { type: "integer", minimum: 0, maximum: 25, description: "Seconds to wait (default 25)." },
      },
      required: ["spoken"],
    },
  },
  {
    name: "get_answer",
    description: "Continue waiting for the user's answer to a pending question returned by ask.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Question id returned by ask." },
        session: sessionProperty,
        wait_seconds: { type: "integer", minimum: 0, maximum: 25, description: "Seconds to wait (default 25)." },
        all_sessions: { type: "boolean", description: "Receive notes addressed to any session of this agent." },
      },
      required: ["id"],
    },
  },
  {
    name: "cancel",
    description: "Withdraw a pending question or message that is no longer needed.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Message id returned by ask or tell." },
        session: sessionProperty,
      },
      required: ["id"],
    },
  },
  {
    name: "listen",
    description: "Wait for an unprompted voice instruction from the user.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        session: sessionProperty,
        wait_seconds: { type: "integer", minimum: 0, maximum: 25, description: "Seconds to wait (default 25)." },
        all_sessions: { type: "boolean", description: "Receive notes addressed to any session of this agent." },
      },
    },
  },
  {
    name: "presence",
    description: "Check whether the user is currently Live in their AirPods without sending a message.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        session: sessionProperty,
      },
    },
  },
  {
    name: "status",
    description: "Set a short live status label shown on the user's iPhone, Dynamic Island, Watch, and CarPlay.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        doing: { type: "string", maxLength: 80, description: "Short plain label, or empty string to clear." },
        session: sessionProperty,
        resumed: { type: "boolean", description: "Set true when resuming after a spoken stop." },
      },
      required: ["doing"],
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "initialize") {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : SUPPORTED_PROTOCOLS[0];
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    return send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      },
    });
  }

  if (method === "ping") {
    return send({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  }

  if (method === "resources/list") {
    return send({ jsonrpc: "2.0", id, result: { resources: [] } });
  }

  if (method === "prompts/list") {
    return send({ jsonrpc: "2.0", id, result: { prompts: [] } });
  }

  if (method === "tools/call") {
    const token = process.env.JYNX_AGENT_TOKEN || "";
    if (!token) {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "JYNX_AGENT_TOKEN is not set. Run `npx -y getjynx` or pair your agent in the Jynx iOS app (https://getjynx.app) to obtain an agent token.",
            },
          ],
        },
      });
    }
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
      });
      const body = await res.json();
      if (body && body.jsonrpc === "2.0") {
        return send({ ...body, id });
      }
      return send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: `Unexpected response from Jynx API (HTTP ${res.status}).` }] },
      });
    } catch (err) {
      return send({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: `Could not reach ${API_URL}: ${err?.message || err}` }] },
      });
    }
  }

  if (!isNotification) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    void handleRequest(msg);
  } catch {
    // ignore malformed lines
  }
});
