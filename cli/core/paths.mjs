import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import {
  canonicalHarnessId,
  getHarness,
  HARNESS_IDS,
  HARNESS_SPEC,
  HARNESSES,
  STATE_FILES_SPEC,
} from "../harnesses/registry.mjs";

/** Resolves the Jynx state directory (~/.jynx, or parent of JYNX_CONFIG when home is omitted). */
export function stateDir(home = undefined) {
  if (typeof home === "string" && home.trim()) {
    return join(home, ".jynx");
  }
  if (process.env.JYNX_CONFIG) {
    return dirname(process.env.JYNX_CONFIG);
  }
  return join(homedir(), ".jynx");
}

/** Resolves the VS Code User configuration directory across macOS, Windows (APPDATA), and Linux. */
export function vsCodeUserDir(home = homedir(), plat = platform(), env = process.env) {
  if (plat === "darwin") return join(home, "Library", "Application Support", "Code", "User");
  if (plat === "win32") return join(env?.APPDATA || join(home, "AppData", "Roaming"), "Code", "User");
  return join(home, ".config", "Code", "User");
}

/** Resolves the Claude Desktop configuration directory across macOS, Windows (APPDATA), and Linux. */
export function claudeDesktopDir(home = homedir(), plat = platform(), env = process.env) {
  if (plat === "darwin") return join(home, "Library", "Application Support", "Claude");
  if (plat === "win32") return join(env?.APPDATA || join(home, "AppData", "Roaming"), "Claude");
  return join(home, ".config", "Claude");
}

/** Expands canonical path templates from `harnesses.json` (`<VSCODE_USER_DIR>`, `<CLAUDE_DESKTOP_DIR>`, `~/`). */
export function expandHarnessPath(template, { home = homedir(), plat = platform(), env = process.env } = {}) {
  const raw = String(template ?? "").trim();
  if (!raw) return "";
  let expanded = raw;
  if (expanded.includes("<VSCODE_USER_DIR>")) {
    expanded = expanded.replaceAll("<VSCODE_USER_DIR>", vsCodeUserDir(home, plat, env));
  }
  if (expanded.includes("<CLAUDE_DESKTOP_DIR>")) {
    expanded = expanded.replaceAll("<CLAUDE_DESKTOP_DIR>", claudeDesktopDir(home, plat, env));
  }
  if (expanded === "~") return home;
  if (expanded.startsWith("~/")) return join(home, ...expanded.slice(2).split("/"));
  const parts = expanded.split("/");
  if (expanded.startsWith("/")) return join("/", ...parts.filter(Boolean));
  return join(...parts);
}

const ID_SANITIZER_RE = new RegExp(STATE_FILES_SPEC.idSanitizer?.pattern || "[^a-zA-Z0-9._-]", "g");
const ID_SANITIZER_REPLACEMENT = STATE_FILES_SPEC.idSanitizer?.replacement ?? "_";

/** Canonical session/conversation ID sanitizer (`[^a-zA-Z0-9._-]` -> `_`). */
export function sanitizeSessionId(rawId) {
  return String(rawId ?? "").replace(ID_SANITIZER_RE, ID_SANITIZER_REPLACEMENT);
}

/** Canonical hook stop/guard state file path (`stop-<sanitizedId>.json`). */
export function stopFilePath(sessionId, dir = stateDir()) {
  const prefix = STATE_FILES_SPEC.hookStop?.prefix ?? "stop-";
  const ext = STATE_FILES_SPEC.hookStop?.extension ?? ".json";
  return join(dir, `${prefix}${sanitizeSessionId(sessionId)}${ext}`);
}

/** Canonical hook session-name file path (`name-<sanitizedId>.txt`). */
export function nameFilePath(sessionId, dir = stateDir()) {
  const prefix = STATE_FILES_SPEC.hookName?.prefix ?? "name-";
  const ext = STATE_FILES_SPEC.hookName?.extension ?? ".txt";
  return join(dir, `${prefix}${sanitizeSessionId(sessionId)}${ext}`);
}

/** Returns canonical + legacy stop/name file paths for complete session cleanup. */
export function sessionHookStateFilePaths(sessionId, dir = stateDir()) {
  const sanitized = sanitizeSessionId(sessionId);
  const legacyStripped = String(sessionId ?? "").replace(/[^a-zA-Z0-9-]/g, "");
  const paths = new Set([stopFilePath(sessionId, dir), nameFilePath(sessionId, dir)]);
  const stopExt = STATE_FILES_SPEC.hookStop?.extension ?? ".json";
  const nameExt = STATE_FILES_SPEC.hookName?.extension ?? ".txt";
  for (const prefix of STATE_FILES_SPEC.hookStop?.legacyCleanupPrefixes || ["guard-"]) {
    paths.add(join(dir, `${prefix}${sanitized}${stopExt}`));
    if (legacyStripped && legacyStripped !== sanitized) {
      paths.add(join(dir, `${prefix}${legacyStripped}${stopExt}`));
    }
  }
  for (const prefix of STATE_FILES_SPEC.hookName?.legacyCleanupPrefixes || ["session-name-"]) {
    paths.add(join(dir, `${prefix}${sanitized}${nameExt}`));
    if (legacyStripped && legacyStripped !== sanitized) {
      paths.add(join(dir, `${prefix}${legacyStripped}${nameExt}`));
    }
  }
  if (legacyStripped && legacyStripped !== sanitized) {
    paths.add(join(dir, `stop-${legacyStripped}${stopExt}`));
    paths.add(join(dir, `name-${legacyStripped}${nameExt}`));
  }
  return [...paths];
}

/** Canonical deleted-sessions tombstone path (`~/.jynx/deleted-sessions.json`). */
export function deletedSessionsPath(dir = stateDir()) {
  return join(dir, STATE_FILES_SPEC.deletedSessions?.filename || "deleted-sessions.json");
}

/** Canonical sessions registry path (`~/.jynx/sessions.json`). */
export function sessionsRegistryPath(dir = stateDir()) {
  return join(dir, STATE_FILES_SPEC.sessionsRegistry?.filename || "sessions.json");
}

/** Canonical principal key path (`~/.jynx/keys/<sanitizedPrincipal>.json`). */
export function principalKeyPath(principal, home = homedir()) {
  const safe = String(principal || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return join(home, ".jynx", STATE_FILES_SPEC.principalKeysDir || "keys", `${safe}.json`);
}

/** Legacy shared harness-keys map path (`~/.jynx/harness-keys.json`). */
export function harnessKeysPath(home = homedir()) {
  return join(home, ".jynx", STATE_FILES_SPEC.legacyHarnessKeys || "harness-keys.json");
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function segmentToPathRegex(segment) {
  return String(segment)
    .split("/")
    .filter(Boolean)
    .map(escapeRegExp)
    .join("[\\\\/]");
}

/**
 * Dynamically builds the canonical `SENSITIVE_PATH` and `INLINE_SENSITIVE_PATH_RE` regular expressions
 * covering baseline credential paths PLUS every harness `configDirs` and `sensitivePathSegments`
 * from `cli/harnesses.json` (including `.claude`, `.codex`, `.cursor`, `.gemini`, `.config/opencode`, `.codeium`, etc.).
 */
function buildSensitivePathRegexes() {
  const segments = new Set([
    ".ssh",
    ".jynx",
    ".aws",
    ".gnupg",
    ".git/hooks",
    ".npmrc",
    ".pypirc",
    ".netrc",
  ]);

  const genericRoots = new Set([".config", ".local", "Documents", "Library", "AppData"]);
  for (const h of HARNESSES) {
    for (const seg of h.detection?.sensitivePathSegments || []) {
      const clean = String(seg || "").replace(/^~[\\/]/, "").replace(/^[\\/]+|[\\/]+$/g, "");
      if (clean) segments.add(clean);
    }
    for (const cfgDir of h.detection?.configDirs || []) {
      const raw = String(cfgDir || "").trim();
      if (!raw || raw.startsWith("<")) continue;
      const stripped = raw.replace(/^~[\\/]/, "").replace(/^[\\/]+|[\\/]+$/g, "");
      if (!stripped) continue;
      segments.add(stripped);
      // Include top-level harness dotdir (e.g. `.codeium` from `~/.codeium/windsurf`, `.gemini` from `~/.gemini/config`)
      const first = stripped.split("/")[0];
      if (first && first.startsWith(".") && !genericRoots.has(first)) {
        segments.add(first);
      }
    }
  }

  const ordered = [...segments].sort((a, b) => b.length - a.length);
  const segPattern = ordered.map(segmentToPathRegex).join("|");

  const sensitivePath = new RegExp(
    `(^|[\\\\/])(${segPattern})([\\\\/]|$)|(^|[\\\\/])\\.env(\\.|$)|(^|[\\\\/])(id_rsa|id_ed25519|authorized_keys|credentials|secrets?\\.(json|ya?ml|toml))$`,
    "i",
  );

  const inlineSensitivePath = new RegExp(
    `(?:~|[a-zA-Z]:)?(?:[\\\\/][^\\s"'\`()<>]+)*(?:[\\\\/](?:${segPattern})(?:[\\\\/][^\\s"'\`()<>]*)?|[\\\\/]\\.env(?:\\.[A-Za-z0-9._-]+)?|[\\\\/](?:id_rsa|id_ed25519|authorized_keys|credentials(?:\\.(?:json|ya?ml|toml))?|secrets?\\.(?:json|ya?ml|toml)))\\b`,
    "gi",
  );

  return { sensitivePath, inlineSensitivePath, segments: ordered };
}

const BUILT_SENSITIVE = buildSensitivePathRegexes();
export const SENSITIVE_PATH = BUILT_SENSITIVE.sensitivePath;
export const INLINE_SENSITIVE_PATH_RE = BUILT_SENSITIVE.inlineSensitivePath;
export const SENSITIVE_PATH_SEGMENTS = Object.freeze(BUILT_SENSITIVE.segments);

function readJsonSafeNoSymlink(filePath) {
  try {
    if (!existsSync(filePath) || lstatSync(filePath).isSymbolicLink()) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function extractBearerFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const m = /^bearer\s+(.+)$/i.exec(v.trim());
      if (m) return m[1].trim();
    }
  }
  return "";
}

/** Returns the MCP config descriptor for any harness driven by `cli/harnesses.json`. */
export function getHarnessMcpConfigSpec(harnessId, { home = homedir(), plat = platform(), env = process.env } = {}) {
  const h = getHarness(harnessId);
  if (!h || !h.setup?.mcpConfigPath) return null;
  const path = expandHarnessPath(h.setup.mcpConfigPath, { home, plat, env });
  const fmt = h.setup.mcpFormat;
  if (fmt === "toml_mcp_servers") {
    return { path, toml: true, format: fmt };
  }
  if (fmt === "json_servers_http") {
    return { path, section: "servers", urlKeys: ["url"], format: fmt };
  }
  if (fmt === "json_mcp_remote") {
    return { path, section: "mcp", urlKeys: ["url"], format: fmt };
  }
  if (fmt === "json_mcpServers_serverUrl") {
    return { path, section: "mcpServers", urlKeys: ["serverUrl", "url"], format: fmt };
  }
  if (fmt === "json_mcpServers_httpUrl") {
    return { path, section: "mcpServers", urlKeys: ["httpUrl", "url"], format: fmt };
  }
  return { path, section: "mcpServers", urlKeys: ["url"], format: fmt };
}

/** Reads `{ url, key, auth }` from a harness's native MCP config file. */
export function readNativeHarnessMcpConfig(harnessId, { home = homedir(), plat = platform(), env = process.env } = {}) {
  const spec = getHarnessMcpConfigSpec(harnessId, { home, plat, env });
  if (!spec) return null;
  if (spec.toml) {
    try {
      if (!existsSync(spec.path) || lstatSync(spec.path).isSymbolicLink()) return null;
      const raw = readFileSync(spec.path, "utf8");
      const blockMatch = raw.match(/\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/);
      if (!blockMatch) return null;
      const block = blockMatch[0];
      const urlMatch = block.match(/^\s*url\s*=\s*"([^"]+)"/m);
      const bearerMatch = block.match(/Authorization\s*=\s*"Bearer\s+([^"]+)"/i);
      const url = urlMatch ? urlMatch[1].trim() : "";
      const key = bearerMatch ? bearerMatch[1].trim() : "";
      return url ? { url, key, auth: key ? "bearer" : "oauth", path: spec.path } : null;
    } catch {
      return null;
    }
  }
  const doc = readJsonSafeNoSymlink(spec.path);
  const entry = doc?.[spec.section]?.jynx;
  if (!entry || typeof entry !== "object") return null;
  const url = spec.urlKeys.map((k) => entry[k]).find((v) => typeof v === "string" && v.trim())?.trim() || "";
  if (!url) return null;
  const key = extractBearerFromHeaders(entry.headers);
  return { url, key, auth: key ? "bearer" : "oauth", path: spec.path };
}

function readPrincipalKeyFileSafe(principal, home = homedir()) {
  if (!principal) return null;
  const parsed = readJsonSafeNoSymlink(principalKeyPath(principal, home));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
  const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
  return url && key ? { url, key } : null;
}

function readLegacyHarnessKeySafe(harnessId, jynxDir) {
  const canonical = canonicalHarnessId(harnessId);
  if (!canonical) return null;
  const parsed = readJsonSafeNoSymlink(join(jynxDir, STATE_FILES_SPEC.legacyHarnessKeys || "harness-keys.json"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawMap =
    parsed.harnesses && typeof parsed.harnesses === "object" && !Array.isArray(parsed.harnesses)
      ? parsed.harnesses
      : parsed.keys && typeof parsed.keys === "object" && !Array.isArray(parsed.keys)
        ? parsed.keys
        : parsed;
  const entry = rawMap[canonical];
  if (entry && typeof entry === "object" && typeof entry.url === "string" && typeof entry.key === "string") {
    const url = entry.url.trim();
    const key = entry.key.trim();
    if (url && key) return { url, key };
  }
  return null;
}

/**
 * Resolves a bearer key + URL across:
 *   1. `~/.jynx/keys/<principal>.json`
 *   2. Harness native MCP config (for canonical harnesses)
 *   3. Legacy `~/.jynx/harness-keys.json`
 *   4. `~/.jynx/keys/companion.json` (when `principal === "companion"` or `allowCompanionFallback`)
 *   5. `~/.jynx/config.json` (when `allowSharedFallback`)
 *   6. All harness key files + native MCP configs (when `allowAnyHarnessFallback`, e.g. `doctor --ping`, `getjynx test`)
 */
export function resolvePrincipalKey(
  principal = "",
  {
    home = homedir(),
    plat = platform(),
    env = process.env,
    configPath = "",
    preferNativeOverPrincipalFile = false,
    allowSharedFallback = true,
    allowCompanionFallback = false,
    allowAnyHarnessFallback = false,
    readSharedConfig = null,
  } = {},
) {
  const jynxDir = configPath ? dirname(configPath) : join(home, ".jynx");
  const cleanPrincipal = String(principal || "").trim().toLowerCase();
  const canonical = canonicalHarnessId(cleanPrincipal);

  if (cleanPrincipal === "companion") {
    if (!configPath) {
      const comp = readPrincipalKeyFileSafe("companion", home);
      if (comp) return { ...comp, source: "~/.jynx/keys/companion.json" };
    }
  } else if (canonical) {
    if (!configPath) {
      if (preferNativeOverPrincipalFile) {
        const nativeCfg = readNativeHarnessMcpConfig(canonical, { home, plat, env });
        if (nativeCfg?.key) return { url: nativeCfg.url, key: nativeCfg.key, source: nativeCfg.path };
        const pKey = readPrincipalKeyFileSafe(canonical, home);
        if (pKey) return { ...pKey, source: `~/.jynx/keys/${canonical}.json` };
      } else {
        const pKey = readPrincipalKeyFileSafe(canonical, home);
        if (pKey) return { ...pKey, source: `~/.jynx/keys/${canonical}.json` };
        const nativeCfg = readNativeHarnessMcpConfig(canonical, { home, plat, env });
        if (nativeCfg?.key) return { url: nativeCfg.url, key: nativeCfg.key, source: nativeCfg.path };
      }
    }
    const legacy = readLegacyHarnessKeySafe(canonical, jynxDir);
    if (legacy) return { ...legacy, source: "~/.jynx/harness-keys.json" };
  } else if (cleanPrincipal && !configPath) {
    const pKey = readPrincipalKeyFileSafe(cleanPrincipal, home);
    if (pKey) return { ...pKey, source: `~/.jynx/keys/${cleanPrincipal}.json` };
  }

  if (allowCompanionFallback && !configPath) {
    const comp = readPrincipalKeyFileSafe("companion", home);
    if (comp) return { ...comp, source: "~/.jynx/keys/companion.json" };
  }

  if (allowSharedFallback) {
    const sharedPath = configPath || join(home, ".jynx", "config.json");
    const shared = typeof readSharedConfig === "function" ? readSharedConfig(sharedPath) : readJsonSafeNoSymlink(sharedPath);
    if (shared && typeof shared.url === "string" && typeof shared.key === "string") {
      const url = shared.url.trim();
      const key = shared.key.trim();
      if (url && key) return { url, key, source: "~/.jynx/config.json" };
    }
  }

  if (allowAnyHarnessFallback && !configPath) {
    const comp = readPrincipalKeyFileSafe("companion", home);
    if (comp) return { ...comp, source: "~/.jynx/keys/companion.json" };
    for (const h of HARNESS_IDS) {
      const pKey = readPrincipalKeyFileSafe(h, home);
      if (pKey) return { ...pKey, source: `~/.jynx/keys/${h}.json` };
    }
    for (const h of HARNESS_IDS) {
      const legacy = readLegacyHarnessKeySafe(h, jynxDir);
      if (legacy) return { ...legacy, source: "~/.jynx/harness-keys.json" };
    }
    for (const h of HARNESS_IDS) {
      const nativeCfg = readNativeHarnessMcpConfig(h, { home, plat, env });
      if (nativeCfg?.key) return { url: nativeCfg.url, key: nativeCfg.key, source: nativeCfg.path };
    }
  }

  return null;
}

export { HARNESS_SPEC };
