import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { stateDir } from "./paths.mjs";

export const DEFAULT_PRESENCE_CACHE_TTL_MS = 75_000;
export const DEFAULT_DESK_PRESENCE_TTL_MS = 30_000;

export function apiOriginFromMcpUrl(mcpUrl) {
  try {
    return new URL(String(mcpUrl || "").trim()).origin;
  } catch {
    return null;
  }
}

export function normalizedOrigin(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    const host = u.hostname.toLowerCase().replace(/^api\./, "");
    const port = u.port ? `:${u.port}` : "";
    return `${u.protocol}//${host}${port}`;
  } catch {
    return null;
  }
}

/** Builds the hibernatable `/v1/agent/socket` WebSocket URL from an MCP endpoint URL. */
export function buildAgentSocketUrl(mcpUrl, { session = "", sessionId = "", allSessions = false, clientId = "" } = {}) {
  const url = new URL(mcpUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = "/v1/agent/socket";
  url.search = "";
  if (session) url.searchParams.set("session", session);
  if (sessionId) url.searchParams.set("session_id", sessionId);
  if (allSessions) url.searchParams.set("all_sessions", "1");
  if (clientId) url.searchParams.set("client", clientId);
  return url.toString();
}

/** Calls a Jynx MCP tool via Streamable HTTP JSON-RPC. */
export async function callMcpTool({
  url,
  key,
  tool,
  args = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = 25_000,
} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { status: "unauthorized", httpStatus: res.status };
    if (!res.ok) return { status: "failed", httpStatus: res.status };
    const json = await res.json();
    if (!json?.result || json.result.isError) return { status: "failed", httpStatus: res.status };
    const structured = json.result.structuredContent;
    if (!structured || typeof structured !== "object") return { status: "failed", httpStatus: res.status };
    return { status: "ok", data: structured, httpStatus: res.status };
  } catch {
    return { status: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function presenceCachePath(dir = stateDir()) {
  return join(dir, "presence-cache.json");
}

/** Reads a fresh local presence cache written by a WebSocket client or recent presence call. */
export function readPresenceCache(expectedUrl, { dir = stateDir(), now = Date.now(), ttlMs = DEFAULT_PRESENCE_CACHE_TTL_MS } = {}) {
  if (!expectedUrl) return null;
  try {
    const p = presenceCachePath(dir);
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (String(parsed.url || "") !== String(expectedUrl)) return null;
    const at = Number(parsed.at || 0);
    if (!Number.isFinite(at) || at <= 0 || now - at >= ttlMs || at - now > 10_000) return null;
    const rawDeskUpdated = Number(parsed.desk_updated_at ?? 0);
    const deskUpdatedMs = rawDeskUpdated > 0 && rawDeskUpdated < 1e12 ? rawDeskUpdated * 1000 : rawDeskUpdated;
    const freshDesk =
      Number.isFinite(deskUpdatedMs) &&
      deskUpdatedMs > 0 &&
      now - deskUpdatedMs < ttlMs &&
      deskUpdatedMs - now <= 10_000;
    const desktopConnected =
      parsed.desktop_connected === true ||
      (parsed.desktop_connected !== false && parsed.desk_active === true && freshDesk);
    return {
      phone_live: parsed.phone_live === true,
      phone_connected: parsed.phone_connected === true,
      desktop_connected: desktopConnected,
      at,
      source: String(parsed.source || ""),
    };
  } catch {
    return null;
  }
}

/** Reads fresh desktop Auto-Away state from presence-cache.json if updated within ttlMs (default 30s). */
export function readDeskPresenceCache({ dir = stateDir(), now = Date.now(), ttlMs = DEFAULT_DESK_PRESENCE_TTL_MS } = {}) {
  try {
    const p = presenceCachePath(dir);
    if (!existsSync(p) || lstatSync(p).isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const deskState = typeof parsed.desk_state === "string" ? parsed.desk_state.trim().toLowerCase() : "";
    if (!deskState) return null;
    const rawUpdated = Number(parsed.desk_updated_at ?? 0);
    if (!Number.isFinite(rawUpdated) || rawUpdated <= 0) return null;
    const updatedMs = rawUpdated < 1e12 ? rawUpdated * 1000 : rawUpdated;
    if (now - updatedMs >= ttlMs || updatedMs - now > 10_000) return null;
    return {
      desk_state: deskState,
      idle_seconds: typeof parsed.idle_seconds === "number" && Number.isFinite(parsed.idle_seconds) ? parsed.idle_seconds : null,
      desk_updated_at: updatedMs,
    };
  } catch {
    return null;
  }
}

/** Persists phone presence locally while preserving cached desktop Auto-Away fields (or merging new deskUpdate). */
export function writePresenceCache(
  url,
  phoneLive,
  phoneConnected = phoneLive,
  { dir = stateDir(), source = "hook", deskUpdate = null, desktopConnected = undefined, now = Date.now() } = {},
) {
  if (!url) return;
  try {
    const cacheFile = presenceCachePath(dir);
    let existing = null;
    try {
      if (existsSync(cacheFile) && !lstatSync(cacheFile).isSymbolicLink()) {
        const parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
      }
    } catch {
      existing = null;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const nextDesk = deskUpdate
      ? {
          desk_state: deskUpdate.desk_state,
          idle_seconds: deskUpdate.idle_seconds,
          desk_updated_at: deskUpdate.desk_updated_at,
        }
      : {
          ...(existing?.desk_state !== undefined ? { desk_state: existing.desk_state } : {}),
          ...(existing?.idle_seconds !== undefined ? { idle_seconds: existing.idle_seconds } : {}),
          ...(existing?.desk_updated_at !== undefined ? { desk_updated_at: existing.desk_updated_at } : {}),
        };
    const nextDesktopConnected =
      typeof desktopConnected === "boolean"
        ? desktopConnected
        : existing?.desktop_connected !== undefined
          ? existing.desktop_connected === true
          : undefined;
    writeFileSync(
      cacheFile,
      JSON.stringify({
        ...nextDesk,
        ...(nextDesktopConnected !== undefined ? { desktop_connected: nextDesktopConnected } : {}),
        url: String(url),
        phone_live: phoneLive === true,
        phone_connected: phoneConnected === true,
        at: now,
        source,
      }),
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal.
  }
}

function mimeExtensionForAttachment(mime) {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  const map = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/heic": "heic",
    "image/heif": "heif",
    "application/pdf": "pdf",
    "application/json": "json",
    "application/xml": "xml",
    "application/yaml": "yaml",
    "application/x-yaml": "yaml",
    "application/javascript": "js",
    "application/typescript": "ts",
    "application/x-sh": "sh",
    "application/zip": "zip",
    "text/plain": "txt",
    "text/markdown": "md",
    "text/csv": "csv",
  };
  if (map[m]) return map[m];
  if (m.startsWith("audio/")) return m.slice(6).replace(/[^a-z0-9]/g, "") || "m4a";
  if (m.startsWith("text/")) return "txt";
  return m.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin";
}

function safeAttachmentFileName(rawName, mime, index) {
  const rawBase = basename(String(rawName || "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  if (rawBase && rawBase.includes(".")) return rawBase;
  const ext = mimeExtensionForAttachment(mime);
  return rawBase ? `${rawBase}.${ext}` : `attachment-${index + 1}.${ext}`;
}

function pruneOldAttachmentDirs(rootDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    const cutoff = Date.now() - maxAgeMs;
    for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
      const full = join(rootDir, ent.name);
      try {
        const st = statSync(full);
        if (st.mtimeMs < cutoff) rmSync(full, { recursive: true, force: true });
      } catch {
        // Ignore disappearances.
      }
    }
  } catch {
    // Non-fatal.
  }
}

async function fetchDeferredAttachments(conn, noteId, fetchImpl = globalThis.fetch) {
  if (!conn?.url || !conn?.key || !noteId || typeof fetchImpl !== "function") return [];
  const origin = apiOriginFromMcpUrl(conn.url);
  if (!origin) return [];
  try {
    const res = await fetchImpl(`${origin}/v1/agent/notes/${encodeURIComponent(String(noteId))}/attachments`, {
      headers: { Authorization: `Bearer ${conn.key}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.attachments) ? data.attachments : [];
  } catch {
    return [];
  }
}

/**
 * Shared attachment materializer for hooks, bridge, and sidecar.
 * Fetches deferred attachments when needed and writes files under `<dir>/attachments/<id>/` with 0o600 permissions.
 * Returns `{ saved, lines, dirs }`.
 */
export async function materializeAttachments(
  items,
  conn = null,
  { dir = stateDir(), idPrefix = "att", fetchImpl = globalThis.fetch, pruneOld = true } = {},
) {
  const list = Array.isArray(items) ? items : items ? [items] : [];
  if (list.length === 0) return { saved: [], lines: [], dirs: [] };
  const rootDir = join(dir, "attachments");
  const saved = [];
  const lines = [];
  const dirs = new Set();

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const itemId =
      String(item.id || `${idPrefix}-${Date.now()}`)
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 64) || idPrefix;
    let attachments =
      Array.isArray(item.attachments) && item.attachments.length > 0
        ? item.attachments
        : item.attachment
          ? [item.attachment]
          : [];
    if ((item.attachments_deferred || attachments.some((a) => !a?.data)) && item.id && conn) {
      const fetched = await fetchDeferredAttachments(conn, String(item.id), fetchImpl);
      if (fetched.length > 0) attachments = fetched;
    }
    const valid = attachments.filter((att) => att && typeof att.data === "string" && att.data.length > 0);
    if (valid.length === 0) continue;
    const noteDir = join(rootDir, itemId);
    try {
      mkdirSync(rootDir, { recursive: true, mode: 0o700 });
      mkdirSync(noteDir, { recursive: true, mode: 0o700 });
      dirs.add(noteDir);
      for (let i = 0; i < valid.length; i++) {
        const att = valid[i];
        let name = safeAttachmentFileName(att.filename, att.mime_type, i);
        let dest = join(noteDir, name);
        if (existsSync(dest)) {
          name = `${i + 1}-${name}`;
          dest = join(noteDir, name);
        }
        const buf = Buffer.from(att.data, "base64");
        writeFileSync(dest, buf, { mode: 0o600 });
        const mimeType = String(att.mime_type || "application/octet-stream");
        const cap = att.caption ? `, caption: "${String(att.caption)}"` : "";
        saved.push({
          path: dest,
          mime_type: mimeType,
          filename: name,
          size_bytes: buf.length,
          ...(att.caption ? { caption: String(att.caption) } : {}),
        });
        lines.push(`- ${dest} (${mimeType}, ${buf.length} bytes${cap})`);
      }
    } catch {
      // Non-fatal.
    }
  }

  if (pruneOld && saved.length > 0) pruneOldAttachmentDirs(rootDir);
  return { saved, lines, dirs: [...dirs] };
}
