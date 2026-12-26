#!/usr/bin/env node
/**
 * Jynx Universal Local Session History & Capability Sync Engine.
 *
 * Zero-dependency Node ESM module (importable AND runnable as CLI):
 *   node session-history-sync.mjs --sweep
 *   node session-history-sync.mjs --harness claude --session-id <id> --session <name> [--previous-session <old>]
 *
 * Security & Concurrency Guarantees:
 *   - Atomic temp-file + renameSync writes (pid + randomBytes(6), mode 0o600, dirs 0o700, symlinks refused).
 *   - O_CREAT|O_EXCL file locks for sweep.lock (40s TTL), locks/<harness>.lock, and sessions.lock.
 *   - Bounded tail-reading (512 KB -> max 2 MB if <20 turns) with monotonic per-file byte cursors.
 *   - Conversational user/assistant text ONLY (tool outputs, thinking, system reminders, Jynx wrappers stripped).
 *   - Always-on hardened secret redaction + SENSITIVE_PATH withholding.
 *   - Strict E2EE via UTF-8 byte budget (<=2500 bytes -> envelope <5000 <= 8000 chars), never downgrading to plaintext.
 *   - Strict per-harness auth (never falls back to another harness or Mac's ~/.jynx/config.json token).
 *   - Zero raw local paths in capabilities or session metadata (opaque sha256(realpath).slice(0,16) project IDs).
 */

import {
  createCipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, platform } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Bundled fallback CLI version, also scanned directly on disk when copied to ~/.jynx/. */
export const CLI_VERSION = "2.1.0";

export const HARNESS_IDS = [
  "claude",
  "antigravity",
  "codex",
  "grok-build",
  "gemini",
  "opencode",
  "vscode",
  "cline",
  "roo",
  "windsurf",
];

const HISTORY_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const CAPABILITY_HEARTBEAT_MS = 24 * 60 * 60 * 1000;
const CAPABILITY_SCAN_COOLDOWN_MS = 5 * 60 * 1000;
const SWEEP_LOCK_TTL_MS = 40_000;
const HOOK_LOCK_TTL_MS = 15_000;
const SESSIONS_LOCK_TTL_MS = 5_000;
const MAX_TAIL_BYTES = 512 * 1024;
const EXPANDED_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_INCREMENTAL_BYTES = 2 * 1024 * 1024;
const MAX_JSONL_LINE_BYTES = 256 * 1024;
const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TURNS_PER_BATCH = 50;
const MAX_BATCH_PAYLOAD_BYTES = 180 * 1024;
const MAX_PLAINTEXT_CHARS = 4000;
const MAX_E2EE_UTF8_BYTES = 2500;
const MAX_E2EE_ENVELOPE_CHARS = 8000;
const MAX_RECENT_FILES_PER_HARNESS = 20;

export const SENSITIVE_PATH =
  /(^|[\\/])(\.ssh|\.claude|\.jynx|\.aws|\.gnupg|\.git[\\/]hooks|\.npmrc|\.pypirc|\.netrc)([\\/]|$)|(^|[\\/])\.env(\.|$)|(^|[\\/])(id_rsa|id_ed25519|authorized_keys|credentials|secrets?\.(json|ya?ml|toml))$/i;

const INLINE_SENSITIVE_PATH_RE =
  /(?:~|[a-zA-Z]:)?(?:[\\/][^\s"'`()<>]+)*(?:[\\/]\.(?:ssh|claude|jynx|aws|gnupg|npmrc|pypirc|netrc)(?:[\\/][^\s"'`()<>]*)?|[\\/]\.env(?:\.[A-Za-z0-9._-]+)?|[\\/](?:id_rsa|id_ed25519|authorized_keys|credentials(?:\.(?:json|ya?ml|toml))?|secrets?\.(?:json|ya?ml|toml)))\b/gi;

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, "[REDACTED:PRIVATE_KEY]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,4096}/g, "[REDACTED:PRIVATE_KEY]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, "[REDACTED:GITHUB_TOKEN]"],
  [/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:GITLAB_TOKEN]"],
  [/\bdop_v1_[0-9a-fA-F]{32,}\b/g, "[REDACTED:DO_TOKEN]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:SLACK_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:GOOGLE_KEY]"],
  [/\bya29\.[0-9A-Za-z_-]{20,}\b/g, "[REDACTED:GOOGLE_TOKEN]"],
  [/\bwhsec_[A-Za-z0-9]{16,}\b/g, "[REDACTED:WEBHOOK_SECRET]"],
  [/\bhf_[A-Za-z0-9]{16,}\b/g, "[REDACTED:HF_TOKEN]"],
  [/\bnpm_[A-Za-z0-9]{16,}\b/g, "[REDACTED:NPM_TOKEN]"],
  [/\bpypi-[A-Za-z0-9_-]{20,}\b/g, "[REDACTED:PYPI_TOKEN]"],
  [/\bsbp_[0-9a-fA-F]{20,}\b/g, "[REDACTED:SUPABASE_TOKEN]"],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:SENDGRID_KEY]"],
  [/\b(?:ac_(?:agent|phone)|agt|wh)_[0-9a-f]{16}_[0-9a-f]{32,}\b|\bjynx_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:JYNX_TOKEN]"],
  [/\b(?:sk-proj-|sk-ant-|sk_live_|sk_test_|rk_live_|rk_test_)[A-Za-z0-9_-]{16,}\b|\bsk-[A-Za-z0-9_-]{24,}\b/g, "[REDACTED:API_KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:JWT]"],
  [/(\b[a-z][a-z0-9+.-]{1,15}:\/\/[^:\s/@]+):(?!\[REDACTED:)([^@\s/]+)@/gi, "$1:[REDACTED:PASSWORD]@"],
  [/([?&](?:access_token|api_key|apikey|auth|client_secret|key|password|secret|sig|signature|token)=)(?!\[REDACTED:)([^&\s"']+)/gi, "$1[REDACTED:QUERY_SECRET]"],
  [/(\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic|Token)\s+)(?!\[REDACTED:)([^\s"',;]+)/gi, "$1[REDACTED:BEARER_TOKEN]"],
  [/(\bBearer\s+)(?!\[REDACTED:)([A-Za-z0-9._~+/=-]{16,})/g, "$1[REDACTED:BEARER_TOKEN]"],
  [/(\bAccountKey\s*=\s*)(?!\[REDACTED:)([^\s;"']{16,})/gi, "$1[REDACTED:AZURE_KEY]"],
  [/(\b(?:Cookie|Set-Cookie|x-api-key|x-antigravity-csrf-token|x-auth-token)["']?\s*:\s*["']?)(?!\[REDACTED:)([^\r\n"']{4,})(["']?)/gi, "$1[REDACTED:HEADER_SECRET]$3"],
  [
    /((?:["']?[a-z0-9_.-]*(?:secret|token|password|passwd|pwd|api_key|apikey|private_key|privatekey|client_secret|auth_key|admin_key|webhook_secret|signing_key|account_key|database_url|cookie|csrf)[a-z0-9_.-]*["']?)\s*[:=]\s*["'])(?!\[REDACTED:)([^"'\r\n]{4,})(["'])/gi,
    "$1[REDACTED:ENV_SECRET]$3",
  ],
  [
    /(\b[a-z0-9_.-]*(?:secret|token|password|passwd|pwd|api_key|apikey|private_key|privatekey|client_secret|auth_key|admin_key|webhook_secret|signing_key|account_key|database_url|cookie|csrf)[a-z0-9_.-]*\s*[=:]\s*)(?!\[REDACTED:|["'])([^\s"'`]{6,})/gi,
    "$1[REDACTED:ENV_SECRET]",
  ],
  [
    /(\b[A-Z0-9_]+_KEY\s*[=:]\s*["']?)(?!\[REDACTED:)([^\s"'`]{6,})/g,
    "$1[REDACTED:ENV_SECRET]",
  ],
];

/** Always-on secret scrubber for local transcripts, capability strings, and session metadata. */
export function redactSecrets(value) {
  let out = String(value ?? "");
  if (!out) return out;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Withholds sensitive paths (e.g. ~/.ssh, .env, id_rsa) and scrubs all secrets. */
export function redactAndWithholdSensitive(value) {
  let out = String(value ?? "");
  if (!out) return out;
  out = out.replace(INLINE_SENSITIVE_PATH_RE, "[REDACTED:SENSITIVE_PATH]");
  return redactSecrets(out);
}

function assertNotSymlink(targetPath) {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/** Creates a directory with strict 0o700 permissions and rejects symlinks. */
export function ensurePrivateDir(dirPath) {
  const resolved = resolve(dirPath);
  const parts = [];
  let cur = resolved;
  while (true) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink directory ${cur}`);
      }
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      const parent = dirname(cur);
      if (parent === cur) break;
      parts.push(cur);
      cur = parent;
    }
  }
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  try {
    chmodSync(resolved, 0o700);
  } catch {
    // Windows ignores POSIX mode bits.
  }
  return resolved;
}

/** Atomically writes a file using O_CREAT|O_EXCL temp file + renameSync, refusing symlinks. */
export function atomicWriteFileSync(targetPath, content, mode = 0o600) {
  ensurePrivateDir(dirname(targetPath));
  assertNotSymlink(targetPath);
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  let fd = null;
  try {
    fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, mode);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, mode);
    } catch {
      // Ignore on Windows.
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore.
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore.
    }
    throw err;
  }
}

export function atomicWriteJsonSync(targetPath, data, mode = 0o600) {
  atomicWriteFileSync(targetPath, `${JSON.stringify(data, null, 2)}\n`, mode);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Busy fallback only when SharedArrayBuffer is unavailable.
    }
  }
}

/**
 * Acquires an exclusive lockfile via O_CREAT|O_EXCL, verifying PID liveness + mtime before
 * reclaiming stale locks, and verifying { pid, nonce } before unlinking on release.
 */
export function acquireFileLock(lockPath, { ttlMs = SWEEP_LOCK_TTL_MS, waitMs = 0, pollMs = 20 } = {}) {
  ensurePrivateDir(dirname(lockPath));
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + Math.max(0, waitMs);

  while (true) {
    let st = null;
    try {
      st = assertNotSymlink(lockPath);
    } catch {
      return null;
    }
    if (!st) {
      let fd = null;
      try {
        fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        const payload = JSON.stringify({ pid: process.pid, nonce, ts: Date.now() });
        writeSync(fd, payload);
        closeSync(fd);
        fd = null;
        return {
          lockPath,
          pid: process.pid,
          nonce,
          release() {
            try {
              const cur = lstatSync(lockPath);
              if (cur.isSymbolicLink()) return;
              const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
              if (parsed?.pid === process.pid && parsed?.nonce === nonce) {
                unlinkSync(lockPath);
              }
            } catch {
              // Already gone or unreadable.
            }
          },
        };
      } catch (err) {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // Ignore.
          }
        }
        if (err?.code !== "EEXIST") throw err;
      }
    }

    // Lock exists: inspect for staleness safely using an exclusive reclaim guard
    // so two contenders can never unlink each other's freshly acquired lock.
    const reclaimPath = `${lockPath}.reclaim`;
    let reclaimFd = null;
    try {
      reclaimFd = openSync(reclaimPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      closeSync(reclaimFd);
      reclaimFd = null;
      try {
        const cur = lstatSync(lockPath);
        if (cur.isSymbolicLink()) return null;
        let parsed = null;
        try {
          parsed = JSON.parse(readFileSync(lockPath, "utf8"));
        } catch {
          parsed = null;
        }
        const lockTs = Number(parsed?.ts || 0);
        const ageMs = Date.now() - Math.max(lockTs, cur.mtimeMs);
        const lockPid = Number(parsed?.pid || 0);
        const deadOwner = Number.isInteger(lockPid) && lockPid > 0 && !isPidAlive(lockPid) && Date.now() - cur.mtimeMs > 500;
        const expired = ageMs > ttlMs;
        if (expired || deadOwner) {
          unlinkSync(lockPath);
          continue;
        }
      } catch (err) {
        if (err?.code === "ENOENT") continue;
      } finally {
        try {
          unlinkSync(reclaimPath);
        } catch {
          // Ignore.
        }
      }
    } catch (err) {
      if (reclaimFd !== null) {
        try {
          closeSync(reclaimFd);
        } catch {
          // Ignore.
        }
      }
      // Clean up a stuck .reclaim marker older than 5s.
      try {
        const rst = lstatSync(reclaimPath);
        if (!rst.isSymbolicLink() && Date.now() - rst.mtimeMs > 5000) unlinkSync(reclaimPath);
      } catch {
        // Ignore.
      }
      if (err?.code === "ENOENT") continue;
    }

    if (Date.now() >= deadline) return null;
    sleepSyncMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

export function withFileLockSync(lockPath, fn, opts = {}) {
  const lock = acquireFileLock(lockPath, opts);
  if (!lock) return { acquired: false, result: null };
  try {
    return { acquired: true, result: fn() };
  } finally {
    lock.release();
  }
}

export async function withFileLock(lockPath, fn, opts = {}) {
  const lock = acquireFileLock(lockPath, opts);
  if (!lock) return { acquired: false, result: null };
  try {
    return { acquired: true, result: await fn() };
  } finally {
    lock.release();
  }
}

/** Shared locked atomic read-modify-write helper for ~/.jynx/sessions.json. */
export function updateSessionsRegistry(home = homedir(), mutator) {
  const jynxDir = join(home, ".jynx");
  const regPath = join(jynxDir, "sessions.json");
  const lockPath = join(jynxDir, "sessions.lock");

  const runUpdate = () => {
    let doc = { version: 1, sessions: {} };
    try {
      const st = assertNotSymlink(regPath);
      if (st?.isFile()) {
        const parsed = JSON.parse(readFileSync(regPath, "utf8"));
        if (parsed && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
          doc = { version: parsed.version || 1, sessions: { ...parsed.sessions } };
        }
      }
    } catch {
      doc = { version: 1, sessions: {} };
    }
    const next = mutator(doc) || doc;
    atomicWriteJsonSync(regPath, next, 0o600);
    return next;
  };

  const { acquired, result } = withFileLockSync(lockPath, runUpdate, {
    ttlMs: SESSIONS_LOCK_TTL_MS,
    waitMs: 1500,
    pollMs: 15,
  });
  return acquired ? result : null;
}

/** Truncates a string to at most `maxBytes` UTF-8 bytes without splitting surrogate pairs. */
export function truncateUtf8Bytes(text, maxBytes) {
  const s = String(text ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let bytes = 0;
  let out = "";
  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    out += ch;
  }
  return out;
}

/** Encrypts plaintext for the Jynx iOS Vault using X25519 + HKDF-SHA256 + AES-256-GCM. */
export function encryptForPhone(plaintext, recipientPublicKeyBase64) {
  const pubRaw = Buffer.from(String(recipientPublicKeyBase64 || ""), "base64");
  if (pubRaw.length !== 32) throw new Error("e2eePublicKey must be 32 raw X25519 bytes");
  const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
  const recipientKey = createPublicKey({ key: Buffer.concat([spkiPrefix, pubRaw]), format: "der", type: "spki" });
  const { publicKey: ephPub, privateKey: ephPriv } = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephPriv, publicKey: recipientKey });
  const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", symKey, nonce);
  const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final(), cipher.getAuthTag()]);
  const ephRaw = ephPub.export({ format: "der", type: "spki" }).subarray(-32);
  const envelope = JSON.stringify({
    epk: ephRaw.toString("base64"),
    nonce: nonce.toString("base64"),
    ct: ct.toString("base64"),
  });
  return `JYNX_E2EE_V1:${Buffer.from(envelope, "utf8").toString("base64")}`;
}

/**
 * Encrypts plaintext with a strict UTF-8 byte budget and shrink-and-reencrypt loop
 * so the resulting envelope is guaranteed <= maxEnvelopeChars. NEVER downgrades to plaintext.
 */
export function encryptBoundedForPhone(
  plaintext,
  e2eePublicKey,
  { initialMaxBytes = MAX_E2EE_UTF8_BYTES, maxEnvelopeChars = MAX_E2EE_ENVELOPE_CHARS } = {},
) {
  let budget = Math.max(64, initialMaxBytes);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = truncateUtf8Bytes(plaintext, budget);
    const sealed = encryptForPhone(candidate, e2eePublicKey);
    if (sealed.length <= maxEnvelopeChars) return sealed;
    if (budget <= 64) break;
    budget = Math.max(64, Math.floor(budget * 0.72));
  }
  return encryptForPhone("", e2eePublicKey);
}

function readJsonNoSymlink(filePath) {
  try {
    const st = assertNotSymlink(filePath);
    if (!st || !st.isFile()) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function harnessKeysPath(home = homedir()) {
  return join(home, ".jynx", "harness-keys.json");
}

/** Returns `~/.jynx/keys/<principal>.json` for per-principal key isolation (`antigravity`, `claude`, `companion`, etc.). */
export function principalKeyPath(principal, home = homedir()) {
  const safe = String(principal || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return join(home, ".jynx", "keys", `${safe}.json`);
}

/** Reads a single principal's `{ url, key }` from `~/.jynx/keys/<principal>.json` (symlink-safe). */
export function readPrincipalKey(principal, home = homedir()) {
  if (!principal) return null;
  const parsed = readJsonNoSymlink(principalKeyPath(principal, home));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const url = typeof parsed.url === "string" ? parsed.url.trim() : "";
  const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
  if (!url || !key) return null;
  return { url, key };
}

/** Atomically writes a single principal's `{ url, key }` to `~/.jynx/keys/<principal>.json` with `0600` permissions. */
export function writePrincipalKey(home, principal, entry) {
  const file = principalKeyPath(principal, home);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (entry && entry.url && entry.key) {
    atomicWriteJsonSync(file, { url: String(entry.url).trim(), key: String(entry.key).trim() }, 0o600);
    return file;
  }
  try {
    if (existsSync(file) && !lstatSync(file).isSymbolicLink()) unlinkSync(file);
  } catch {
    // Ignore missing/unlink errors.
  }
  return file;
}

/** Reads per-harness keys from `~/.jynx/keys/<harness>.json` (plus legacy `~/.jynx/harness-keys.json` if present). */
export function readHarnessKeys(home = homedir()) {
  const out = {};
  const legacy = readJsonNoSymlink(harnessKeysPath(home));
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    const rawMap =
      legacy.harnesses && typeof legacy.harnesses === "object" && !Array.isArray(legacy.harnesses)
        ? legacy.harnesses
        : legacy.keys && typeof legacy.keys === "object" && !Array.isArray(legacy.keys)
          ? legacy.keys
          : legacy;
    for (const [k, v] of Object.entries(rawMap)) {
      if (!HARNESS_IDS.includes(k) && k !== "claude-desktop") continue;
      if (v && typeof v === "object" && typeof v.url === "string" && typeof v.key === "string") {
        const url = v.url.trim();
        const key = v.key.trim();
        if (url && key) out[k] = { url, key };
      }
    }
  }
  for (const h of [...HARNESS_IDS, "claude-desktop"]) {
    const direct = readPrincipalKey(h, home);
    if (direct) out[h] = direct;
  }
  return out;
}

export function writeHarnessKey(home, harnessId, entry) {
  writePrincipalKey(home, harnessId, entry);
  const path = harnessKeysPath(home);
  const lockPath = join(home, ".jynx", "harness-keys.lock");
  const run = () => {
    const current = readHarnessKeys(home);
    if (entry && entry.url && entry.key) {
      current[harnessId] = { url: String(entry.url).trim(), key: String(entry.key).trim() };
    } else {
      delete current[harnessId];
    }
    atomicWriteJsonSync(path, { version: 1, harnesses: current }, 0o600);
    return current;
  };
  const { acquired, result } = withFileLockSync(lockPath, run, { ttlMs: 5000, waitMs: 1000, pollMs: 15 });
  return acquired ? result : null;
}

export function vsCodeUserDir(home = homedir(), plat = platform(), env = process.env) {
  if (plat === "darwin") return join(home, "Library", "Application Support", "Code", "User");
  if (plat === "win32") return join(env?.APPDATA || join(home, "AppData", "Roaming"), "Code", "User");
  return join(home, ".config", "Code", "User");
}

function extractBearerFromHeaders(headers) {
  if (!headers || typeof headers !== "object") return "";
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const m = /^Bearer\s+(.+)$/i.exec(v.trim());
      if (m) return m[1].trim();
    }
  }
  return "";
}

function readNativeHarnessConfig(harnessId, home = homedir(), plat = platform()) {
  if (harnessId === "codex") {
    const tomlPath = join(home, ".codex", "config.toml");
    const st = assertNotSymlink(tomlPath);
    if (!st?.isFile()) return null;
    try {
      const raw = readFileSync(tomlPath, "utf8");
      const blockMatch = raw.match(/\[mcp_servers\.jynx\][\s\S]*?(?=\n\[|$)/);
      if (!blockMatch) return null;
      const block = blockMatch[0];
      const urlMatch = block.match(/^\s*url\s*=\s*"([^"]+)"/m);
      const bearerMatch = block.match(/Authorization\s*=\s*"Bearer\s+([^"]+)"/i);
      const url = urlMatch ? urlMatch[1].trim() : "";
      const key = bearerMatch ? bearerMatch[1].trim() : "";
      return url ? { url, key, auth: key ? "bearer" : "oauth" } : null;
    } catch {
      return null;
    }
  }

  const descriptors = {
    claude: { path: join(home, ".claude.json"), section: "mcpServers", urlKeys: ["url"] },
    "grok-build": { path: join(home, ".cursor", "mcp.json"), section: "mcpServers", urlKeys: ["url"] },
    windsurf: { path: join(home, ".codeium", "windsurf", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] },
    vscode: { path: join(vsCodeUserDir(home, plat), "mcp.json"), section: "servers", urlKeys: ["url"] },
    cline: {
      path: join(vsCodeUserDir(home, plat), "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json"),
      section: "mcpServers",
      urlKeys: ["url"],
    },
    roo: {
      path: join(vsCodeUserDir(home, plat), "globalStorage", "rooveterinaryinc.roo-cline", "settings", "mcp_settings.json"),
      section: "mcpServers",
      urlKeys: ["url"],
    },
    gemini: { path: join(home, ".gemini", "settings.json"), section: "mcpServers", urlKeys: ["httpUrl", "url"] },
    antigravity: { path: join(home, ".gemini", "config", "mcp_config.json"), section: "mcpServers", urlKeys: ["serverUrl", "url"] },
    opencode: { path: join(home, ".config", "opencode", "opencode.json"), section: "mcp", urlKeys: ["url"] },
  };

  const spec = descriptors[harnessId];
  if (!spec) return null;
  const doc = readJsonNoSymlink(spec.path);
  const entry = doc?.[spec.section]?.jynx;
  if (!entry || typeof entry !== "object") return null;
  const url = spec.urlKeys.map((k) => entry[k]).find((v) => typeof v === "string" && v.trim())?.trim() || "";
  if (!url) return null;
  const key = extractBearerFromHeaders(entry.headers);
  return { url, key, auth: key ? "bearer" : "oauth" };
}

function originOf(rawUrl) {
  try {
    return new URL(String(rawUrl || "").trim()).origin;
  } catch {
    return null;
  }
}

function normalizedOriginOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    const host = u.hostname.toLowerCase().replace(/^api\./, "");
    const port = u.port ? `:${u.port}` : "";
    return `${u.protocol}//${host}${port}`;
  } catch {
    return null;
  }
}

function readSharedConfigFailClosed(home = homedir()) {
  const cfgPath = join(home, ".jynx", "config.json");
  let st = null;
  try {
    st = lstatSync(cfgPath);
  } catch (err) {
    if (err?.code === "ENOENT") return { exists: false, data: null, corrupt: false };
    return { exists: true, data: null, corrupt: true };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { exists: true, data: null, corrupt: true };
  try {
    const raw = readFileSync(cfgPath, "utf8").trim();
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { exists: true, data: null, corrupt: true };
    return { exists: true, data: parsed, corrupt: false };
  } catch {
    return { exists: true, data: null, corrupt: true };
  }
}

/**
 * Strictly resolves the bearer connection for `harnessId` ONLY from that harness's own
 * MCP config or `~/.jynx/harness-keys.json`. NEVER falls back to another harness or Mac's `~/.jynx/config.json`.
 * Always reads `e2eePublicKey` from `~/.jynx/config.json` when normalized origins match, and fails closed
 * (`e2eeBlocked: true`) if E2EE is configured locally but unusable for this connection.
 */
export function resolveHarnessConnection(harnessId, { home = homedir(), plat = platform() } = {}) {
  const directKey = readPrincipalKey(harnessId, home);
  const nativeCfg = readNativeHarnessConfig(harnessId, home, plat);
  const harnessKeys = directKey ? null : readHarnessKeys(home);
  const stored = directKey || harnessKeys?.[harnessId] || null;

  let resolved = null;
  if (nativeCfg?.key) {
    resolved = { url: nativeCfg.url, key: nativeCfg.key, source: "native" };
  } else if (stored?.url && stored?.key) {
    resolved = { url: stored.url, key: stored.key, source: directKey ? "principal-key" : "harness-keys" };
  }
  if (!resolved) return null;

  const origin = originOf(resolved.url);
  const normOrigin = normalizedOriginOf(resolved.url);
  if (!origin || !normOrigin) return null;

  let e2eePublicKey = null;
  let e2eeBlocked = false;
  const sharedRead = readSharedConfigFailClosed(home);
  const sharedCfg = sharedRead.data;
  const hasLocalE2eeKey = Boolean(typeof sharedCfg?.e2eePublicKey === "string" && sharedCfg.e2eePublicKey.trim());
  const e2eeFlagPath = join(home, ".jynx", "e2ee-enabled");
  const e2eeExpected = hasLocalE2eeKey || existsSync(e2eeFlagPath);

  if (sharedRead.corrupt) {
    e2eeBlocked = true;
  } else if (hasLocalE2eeKey) {
    const sharedNorm = normalizedOriginOf(sharedCfg.url);
    if (!sharedNorm || sharedNorm === normOrigin) {
      e2eePublicKey = sharedCfg.e2eePublicKey.trim();
      try {
        if (!existsSync(e2eeFlagPath)) atomicWriteFileSync(e2eeFlagPath, "1\n", 0o600);
      } catch {
        // Non-fatal.
      }
    } else {
      e2eeBlocked = true;
    }
  } else if (e2eeExpected) {
    e2eeBlocked = true;
  }

  return {
    harness: harnessId,
    url: resolved.url,
    origin,
    key: resolved.key,
    source: resolved.source,
    e2eePublicKey,
    e2eeBlocked,
  };
}

function cursorsDir(home = homedir()) {
  return join(home, ".jynx", "cursors");
}

export function cursorFilePath(harnessId, home = homedir()) {
  return join(cursorsDir(home), `${harnessId.replace(/[^a-z0-9_-]/gi, "")}.json`);
}

export function readCursorFile(harnessId, home = homedir()) {
  const path = cursorFilePath(harnessId, home);
  const parsed = readJsonNoSymlink(path);
  if (!parsed || typeof parsed !== "object") {
    return {
      version: 1,
      harness: harnessId,
      last_capabilities_hash: null,
      last_capabilities_at: 0,
      last_capabilities_scan_at: 0,
      last_synced_at: 0,
      files: {},
    };
  }
  return {
    version: 1,
    harness: harnessId,
    last_capabilities_hash: typeof parsed.last_capabilities_hash === "string" ? parsed.last_capabilities_hash : null,
    last_capabilities_at: Number(parsed.last_capabilities_at || 0),
    last_capabilities_scan_at: Number(parsed.last_capabilities_scan_at || 0),
    last_synced_at: Number(parsed.last_synced_at || 0),
    files: parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files) ? parsed.files : {},
  };
}

export function writeCursorFile(harnessId, data, home = homedir()) {
  const path = cursorFilePath(harnessId, home);
  atomicWriteJsonSync(path, data, 0o600);
  return path;
}

/**
 * Reads a JSONL file using bounded tail-reading and monotonic per-file byte cursors.
 * - Skips unchanged files via statSync (`dev`, `ino`, `size`, `mtimeMs`).
 * - Initial backfill / truncation / inode change: reads 512 KB tail (expanding max 2 MB if <20 items).
 * - Incremental reads: reads [byteOffset, size] capped at 2 MB/pass, advancing only to last complete '\n'.
 * - Skips oversized single lines (>256 KB).
 */
export function readJsonlTailIncremental(
  filePath,
  prevCursor = null,
  {
    maxTailBytes = MAX_TAIL_BYTES,
    expandedTailBytes = EXPANDED_TAIL_BYTES,
    maxIncrementalBytes = MAX_INCREMENTAL_BYTES,
    maxLineBytes = MAX_JSONL_LINE_BYTES,
    minTurns = 20,
    parseLine,
  } = {},
) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) return null;

  if (
    prevCursor &&
    prevCursor.dev === st.dev &&
    prevCursor.ino === st.ino &&
    prevCursor.size === st.size &&
    prevCursor.mtimeMs === st.mtimeMs &&
    !prevCursor.hasMore
  ) {
    return { unchanged: true, records: [], cursor: prevCursor };
  }

  const sameFile =
    prevCursor &&
    prevCursor.dev === st.dev &&
    prevCursor.ino === st.ino &&
    st.size >= Number(prevCursor.byteOffset || 0);

  const readRange = (start, length) => {
    if (length <= 0) return { text: "", endOffset: start, skippedOversized: false };
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(length);
      let totalRead = 0;
      while (totalRead < length) {
        const n = readSync(fd, buf, totalRead, length - totalRead, start + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      const actualBuf = totalRead === length ? buf : buf.subarray(0, totalRead);
      const lastNl = actualBuf.lastIndexOf(0x0a); // '\n'
      if (lastNl < 0) {
        // If an oversized single line (> maxLineBytes / maxIncrementalBytes) has no '\n',
        // scan forward to the next '\n' (or EOF) so the cursor never stalls permanently.
        if (sameFile && totalRead > maxLineBytes) {
          const chunk = Buffer.allocUnsafe(64 * 1024);
          let scanOffset = start + totalRead;
          while (scanOffset < st.size) {
            const n = readSync(fd, chunk, 0, chunk.length, scanOffset);
            if (n <= 0) break;
            const nl = chunk.subarray(0, n).indexOf(0x0a);
            if (nl >= 0) {
              return { text: "", endOffset: scanOffset + nl + 1, skippedOversized: true };
            }
            scanOffset += n;
          }
          return { text: "", endOffset: st.size, skippedOversized: true };
        }
        return { text: "", endOffset: start, skippedOversized: false };
      }
      let sliceStart = 0;
      if (start > 0 && !sameFile) {
        const firstNl = actualBuf.indexOf(0x0a);
        if (firstNl < 0 || firstNl >= lastNl) {
          return { text: "", endOffset: start + lastNl + 1, skippedOversized: false };
        }
        sliceStart = firstNl + 1;
      }
      const text = actualBuf.subarray(sliceStart, lastNl + 1).toString("utf8");
      return { text, endOffset: start + lastNl + 1, skippedOversized: false };
    } finally {
      closeSync(fd);
    }
  };

  const extractRecords = (text) => {
    if (!text) return [];
    const records = [];
    let idx = 0;
    while (idx < text.length) {
      const nl = text.indexOf("\n", idx);
      const end = nl === -1 ? text.length : nl;
      const line = text.slice(idx, end);
      idx = end + 1;
      if (!line || !line.trim()) continue;
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parseLine === "function") {
        const parsed = parseLine(obj);
        if (Array.isArray(parsed)) {
          for (const item of parsed) if (item) records.push(item);
        } else if (parsed) {
          records.push(parsed);
        }
      } else {
        records.push(obj);
      }
    }
    return records;
  };

  if (sameFile) {
    const start = Number(prevCursor.byteOffset || 0);
    const available = st.size - start;
    if (available <= 0) {
      return {
        unchanged: true,
        records: [],
        cursor: { ...prevCursor, size: st.size, mtimeMs: st.mtimeMs },
      };
    }
    const len = Math.min(available, maxIncrementalBytes);
    const { text, endOffset, skippedOversized } = readRange(start, len);
    const records = extractRecords(text);
    const nextOffset = Math.max(start, endOffset);
    const hasMore = (available > len || skippedOversized) && nextOffset < st.size;
    return {
      unchanged: false,
      records,
      cursor: {
        ...prevCursor,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        byteOffset: nextOffset,
        hasMore,
      },
    };
  }

  // Initial backfill or truncated/rotated file: bounded tail read.
  const firstStart = Math.max(0, st.size - maxTailBytes);
  let { text, endOffset } = readRange(firstStart, st.size - firstStart);
  let records = extractRecords(text);

  if (records.length < minTurns && firstStart > 0 && st.size > maxTailBytes) {
    const expandedStart = Math.max(0, st.size - expandedTailBytes);
    const expanded = readRange(expandedStart, st.size - expandedStart);
    records = extractRecords(expanded.text);
    endOffset = expanded.endOffset;
  }

  return {
    unchanged: false,
    records,
    cursor: {
      ...(prevCursor || {}),
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      byteOffset: endOffset,
    hasMore: false,
  },
  };
}

function sha256Hex(input) {
  return createHash("sha256").update(String(input)).digest("hex");
}

function safeRealpath(dirPath) {
  const s = String(dirPath || "").trim();
  if (!s) return "";
  try {
    return realpathSync(s);
  } catch {
    return resolve(s);
  }
}

export function opaqueProjectId(dirPath) {
  const real = safeRealpath(dirPath);
  if (!real) return "";
  return sha256Hex(real).slice(0, 16);
}

/** Strips Jynx voice prompt wrappers, system reminders, tool XML tags, and secrets from turn text. */
export function sanitizeTurnText(rawText) {
  let s = String(rawText ?? "").trim();
  if (!s) return "";

  // Drop pure system/notification/caveat messages.
  if (/^\s*(?:<system-reminder>[\s\S]*<\/system-reminder>|<local-command-caveat>[\s\S]*<\/local-command-caveat>|\[SYSTEM NOTIFICATION|<task-notification)/i.test(s)) {
    s = s
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
      .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
      .replace(/<task-notification>[\s\S]*?<\/task-notification>/gi, "")
      .replace(/\[SYSTEM NOTIFICATION[^\]]*\][\s\S]*$/i, "")
      .trim();
    if (!s) return "";
  }

  s = s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, "")
    .replace(/<environment_details>[\s\S]*?<\/environment_details>/gi, "")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, "")
    .trim();

  // Unwrap Antigravity / Bridge voice prompt wrapper (including optional attachment block before Instructions):
  // "Live voice request from the user via Jynx AirPods:\n\"<prompt>\"\n\n[Attached ...]\n\nInstructions:\n..."
  const liveVoiceMatch = /^Live voice request from the user via Jynx[^:]*:\s*\n?"([\s\S]*?)"\s*(?:\n+Attached (?:images\/)?files from user[\s\S]*)?(?:\n+Instructions:[\s\S]*)?$/i.exec(s);
  if (liveVoiceMatch) {
    s = liveVoiceMatch[1].trim();
  }

  // Unwrap hook.mjs wake wrapper (supports same-line or newline pre-turn git checkpoint note):
  // "The user said this to you by voice through Jynx...:\n\"<prompt>\"..."
  const wakeVoiceMatch = /^The user said this to you by voice[^:]*:\s*\n?"([\s\S]*?)"\s*(?:[\s\n]+\(Pre-turn git checkpoint[\s\S]*)?$/i.exec(s);
  if (wakeVoiceMatch) {
    s = wakeVoiceMatch[1].trim();
  }

  // Unwrap Bridge / Headless spokenSystemPrompt prefix:
  s = s.replace(/^You are answering a live hands-free voice request through Jynx[\s\S]*?User request:\s*/i, "");

  // Strip control prefixes in any order (e.g. "[VOICE_TASK ...] [NEW_SESSION] <prompt>").
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^\[VOICE_TASK(?:\s+[^\]]*)?\]\s*/i, "")
      .replace(/^\[NEW_SESSION\]\s*/i, "")
      .replace(/^\[AUTO_LAUNCH\]\s*/i, "")
      .trim();
  }

  s = s
    .replace(/\n+Attached (?:images\/)?files from user[\s\S]*$/i, "")
    .replace(/\s*\(Pre-turn git checkpoint[^)]*\)\s*$/i, "")
    .replace(/\s*\(Heard by voice[^)]*\)\s*$/i, "")
    .replace(/\s*\(or maybe:[^)]*\)\s*$/i, "")
    .trim();

  if (!s) return "";
  return redactAndWithholdSensitive(s);
}

function extractTextFromContentBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" || block.type === "input_text" || block.type === "output_text") {
      if (typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text);
      }
    } else if (!block.type && typeof block.text === "string" && !block.thought && !block.functionCall && !block.functionResponse) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function parseTimestampMs(raw, fallbackMs) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function safeProjectLabel(cwd, home = homedir()) {
  if (!cwd) return "";
  const realCwd = safeRealpath(cwd);
  const realHome = safeRealpath(home);
  if (realCwd && realHome && realCwd === realHome) return "Home";
  return cleanSessionTitle(basename(realCwd || cwd));
}

function cleanSessionTitle(raw, cwd = "", home = homedir()) {
  let s = redactAndWithholdSensitive(String(raw || "").replace(/\s+/g, " ").trim());
  s = s.replace(/^["']|["']$/g, "").trim();
  if (s && s.length <= 40) return s;
  if (s) {
    const cut = s.slice(0, 40);
    const space = cut.lastIndexOf(" ");
    return (space >= 12 ? cut.slice(0, space) : cut).trim();
  }
  if (cwd) {
    const realCwd = safeRealpath(cwd);
    const realHome = safeRealpath(home);
    if (realCwd && realHome && realCwd === realHome) return "Home";
    const folder = basename(realCwd || cwd).replace(/[-_]+/g, " ").trim();
    if (folder && folder.toLowerCase() !== "scratch") {
      return (folder[0].toUpperCase() + folder.slice(1)).slice(0, 40);
    }
  }
  return "";
}

function buildDeterministicTurnId(harness, externalId, rawId, role, createdAt, rawText = "", occurrence = 0) {
  const basis = rawId
    ? `${harness}:${externalId}:${rawId}`
    : `${harness}:${externalId}:${role}:${createdAt}:${sha256Hex(rawText).slice(0, 12)}:${occurrence}`;
  return sha256Hex(basis).slice(0, 24);
}

function listRecentFiles(rootDir, { maxDepth = 3, filter = () => true, limit = MAX_RECENT_FILES_PER_HARNESS } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "subagents" || ent.name === "node_modules" || ent.name === ".git") continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && filter(full, ent.name)) {
        try {
          const st = statSync(full);
          found.push({ path: full, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // Ignore disappeared file.
        }
      }
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

function statMatchesCursor(prev, st) {
  return Boolean(
    prev &&
      st &&
      prev.dev === st.dev &&
      prev.ino === st.ino &&
      prev.size === st.size &&
      prev.mtimeMs === st.mtimeMs,
  );
}

function lookupRegistrySession(home, harness, externalId, registryDoc = null) {
  if (!externalId) return null;
  const reg = registryDoc ?? readJsonNoSymlink(join(home, ".jynx", "sessions.json"));
  const entry = reg?.sessions?.[`${harness}:${externalId}`];
  return entry && typeof entry === "object" ? entry : null;
}

function readSingleJsonBounded(filePath) {
  const st = assertNotSymlink(filePath);
  if (!st || !st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
  try {
    return { st, data: JSON.parse(readFileSync(filePath, "utf8")) };
  } catch {
    return null;
  }
}

function makeTurn(harness, externalId, rawId, role, rawText, createdAt, occurrence = 0) {
  const clean = sanitizeTurnText(rawText);
  if (!clean) return null;
  return {
    id: buildDeterministicTurnId(harness, externalId, rawId, role, createdAt, clean, occurrence),
    role,
    text: clean,
    created_at: createdAt,
  };
}

function createTurnBuilder(harness, externalId) {
  const seen = new Map();
  return (rawId, role, rawText, createdAt) => {
    const key = `${role}:${createdAt}:${sha256Hex(rawText).slice(0, 12)}`;
    const occ = seen.get(key) || 0;
    seen.set(key, occ + 1);
    return makeTurn(harness, externalId, rawId, role, rawText, createdAt, occ);
  };
}

function isPathInsideDir(targetPath, parentDir) {
  try {
    const realTarget = realpathSync(targetPath);
    const realParent = realpathSync(parentDir);
    return realTarget === realParent || realTarget.startsWith(`${realParent}${sep}`);
  } catch {
    return false;
  }
}

function collectClaudeSessions({ home, cursorDoc, registryDoc = null, sessionId, sessionName, cwd, transcriptPath }) {
  const results = [];
  const projectsDir = join(home, ".claude", "projects");
  let files = [];
  if (transcriptPath && existsSync(transcriptPath) && isPathInsideDir(transcriptPath, projectsDir)) {
    try {
      const st = statSync(transcriptPath);
      files = [{ path: transcriptPath, mtimeMs: st.mtimeMs }];
    } catch {
      files = [];
    }
  } else if (existsSync(projectsDir)) {
    files = listRecentFiles(projectsDir, {
      maxDepth: 2,
      filter: (_full, name) => name.endsWith(".jsonl") && !name.startsWith("agent-"),
    });
  }

  for (const f of files) {
    const prev = cursorDoc.files[f.path] || null;
    const extGuess = basename(f.path, ".jsonl");
    if (sessionId && extGuess !== sessionId && prev?.externalId !== sessionId && !transcriptPath) {
      continue;
    }
    let metaSessionId = prev?.externalId || extGuess;
    let metaCwd = cwd || prev?.cwd || "";
    let metaTitle = prev?.sessionName || "";
    let metaModel = prev?.model || "";
    let idx = 0;

    const tail = readJsonlTailIncremental(f.path, prev, {
      parseLine: (obj) => {
        if (!obj || typeof obj !== "object") return null;
        if (obj.sessionId && typeof obj.sessionId === "string") metaSessionId = obj.sessionId;
        if (obj.cwd && typeof obj.cwd === "string") metaCwd = obj.cwd;
        if (obj.customTitle && typeof obj.customTitle === "string") metaTitle = obj.customTitle;
        if (obj.type === "summary" && typeof obj.summary === "string" && !metaTitle) metaTitle = obj.summary;
        if (obj.isMeta || obj.isSidechain) return null;
        const msg = obj.message;
        if (!msg || typeof msg !== "object") return null;
        const role = msg.role === "user" || msg.role === "assistant" ? msg.role : null;
        if (!role) return null;
        if (typeof msg.model === "string" && msg.model) metaModel = msg.model;
        const rawText = extractTextFromContentBlocks(msg.content);
        if (!rawText) return null;
        const ts = parseTimestampMs(obj.timestamp, f.mtimeMs || Date.now());
        return { rawId: obj.uuid || obj.id || "", role, rawText, createdAt: ts, idx: idx++ };
      },
    });
    if (!tail) continue;
    if (tail.unchanged && !transcriptPath) continue;

    const reg = lookupRegistrySession(home, "claude", metaSessionId, registryDoc);
    const nonPromptTitle = sessionName || reg?.name || cleanSessionTitle(metaTitle, metaCwd, home);
    const promptTitle = cleanSessionTitle(tail.records.find((r) => r.role === "user")?.rawText || "", metaCwd, home);
    const resolvedName = nonPromptTitle || promptTitle || "Claude Code";
    const isPromptDerivedTitle = !nonPromptTitle && Boolean(promptTitle);

    const buildTurn = createTurnBuilder("claude", metaSessionId);
    const turns = tail.records
      .map((r) => buildTurn(r.rawId, r.role, r.rawText, r.createdAt))
      .filter(Boolean);

    const projectLabel = safeProjectLabel(metaCwd, home);
    results.push({
      filePath: f.path,
      cursor: { ...tail.cursor, externalId: metaSessionId, sessionName: resolvedName, cwd: metaCwd, model: metaModel },
      externalId: metaSessionId,
      sessionName: resolvedName,
      isPromptDerivedTitle,
      cwd: metaCwd,
      meta: {
        ...(metaModel ? { model: metaModel } : {}),
        ...(projectLabel ? { project: projectLabel } : {}),
      },
      turns,
    });
  }
  return results;
}

const HARNESS_DISPLAY_NAMES = {
  claude: "Claude Code",
  antigravity: "Antigravity",
  codex: "Codex",
  "grok-build": "Grok Build",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  vscode: "VS Code Copilot",
  cline: "Cline",
  roo: "Roo Code",
  windsurf: "Windsurf",
};

function manifestDisplayName(harnessId) {
  return HARNESS_DISPLAY_NAMES[harnessId] || harnessId || "Agent";
}

function collectAntigravitySessions({ home, cursorDoc, registryDoc = null, sessionId, sessionName, cwd }) {
  const results = [];
  const brainDir = join(home, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return results;

  let dirs = [];
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink());
  } catch {
    return results;
  }

  const candidates = [];
  for (const d of dirs) {
    if (sessionId && d.name !== sessionId) continue;
    const logPath = join(brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = lstatSync(logPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        candidates.push({ id: d.name, path: logPath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // No transcript log yet.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of candidates.slice(0, MAX_RECENT_FILES_PER_HARNESS)) {
    const prev = cursorDoc.files[item.path] || null;
    let metaModel = prev?.model || "";
    let metaEffort = prev?.effort || "";
    let idx = 0;
    const tail = readJsonlTailIncremental(item.path, prev, {
      parseLine: (obj) => {
        if (!obj || typeof obj !== "object") return null;
        const rawLineModel =
          (typeof obj.model === "string" && obj.model) ||
          (typeof obj.message?.model === "string" && obj.message.model) ||
          (typeof obj.modelName === "string" && obj.modelName) ||
          (typeof obj.metadata?.model === "string" && obj.metadata.model) ||
          "";
        if (rawLineModel) {
          const parsedModel = parseAntigravityModelAndEffort(rawLineModel);
          if (parsedModel.id) metaModel = parsedModel.id;
          if (parsedModel.observedEffort) metaEffort = parsedModel.observedEffort.toLowerCase();
        }
        const rawType = String(obj.type || "").toUpperCase();
        const rawSource = String(obj.source || "").toUpperCase();
        const rawRole = String(obj.role || obj.message?.role || obj.type || "").toLowerCase();
        let role = null;
        if (rawType === "USER_INPUT") {
          if (rawSource === "SYSTEM") return null;
          role = "user";
        } else if (rawType === "PLANNER_RESPONSE") {
          role = "assistant";
        } else if (rawType === "GENERIC" || rawType === "TOOL_RESULT" || rawType === "SYSTEM") {
          return null;
        } else if (rawRole === "user" || rawRole === "user_message") {
          role = "user";
        } else if (rawRole === "assistant" || rawRole === "model" || rawRole === "assistant_message" || rawRole === "model_response") {
          role = "assistant";
        }
        if (!role) return null;
        let rawText =
          extractTextFromContentBlocks(obj.message?.content) ||
          extractTextFromContentBlocks(obj.parts) ||
          extractTextFromContentBlocks(obj.content) ||
          (typeof obj.text === "string" ? obj.text : "");
        if (!rawText) return null;
        if (role === "user") {
          if (rawText.includes("<SYSTEM_MESSAGE>")) return null;
          const reqMatch = rawText.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
          if (reqMatch) {
            rawText = reqMatch[1].trim();
          } else {
            rawText = rawText.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").trim();
          }
          if (!rawText) return null;
        }
        const ts = parseTimestampMs(obj.timestamp || obj.created_at, item.mtimeMs);
        const rawId = obj.id || obj.uuid || (obj.step_index != null ? `step_${obj.step_index}` : "");
        return { rawId, role, rawText, createdAt: ts, idx: idx++ };
      },
    });
    if (!tail || (tail.unchanged && !sessionId)) continue;

    const reg = lookupRegistrySession(home, "antigravity", item.id, registryDoc);
    const resolvedCwd = cwd || reg?.cwd || "";
    const rawSessionName = String(sessionName || "").trim();
    const usableSessionName =
      rawSessionName &&
      !["scratch", "voice", "voice chat", "antigravity", "antigravity chat"].includes(rawSessionName.toLowerCase())
        ? rawSessionName
        : "";
    const regName = reg?.name && !["scratch", "voice", "voice chat", "antigravity", "antigravity chat"].includes(String(reg.name).trim().toLowerCase())
      ? reg.name
      : "";
    const nonPromptTitle = reg?.agentNamed && regName ? regName : (usableSessionName || regName);
    const promptTitle = cleanSessionTitle(tail.records.find((r) => r.role === "user")?.rawText || "", resolvedCwd, home);
    const resolvedName = nonPromptTitle || promptTitle || "Antigravity Chat";
    const isPromptDerivedTitle = !nonPromptTitle && Boolean(promptTitle);

    const buildTurn = createTurnBuilder("antigravity", item.id);
    const turns = tail.records
      .map((r) => buildTurn(r.rawId, r.role, r.rawText, r.createdAt))
      .filter(Boolean);

    const projectLabel = resolvedCwd && !resolvedCwd.includes(".gemini/antigravity/brain") ? safeProjectLabel(resolvedCwd, home) : "";
    results.push({
      filePath: item.path,
      cursor: {
        ...tail.cursor,
        externalId: item.id,
        sessionName: resolvedName,
        cwd: resolvedCwd,
        ...(metaModel ? { model: metaModel } : {}),
        ...(metaEffort ? { effort: metaEffort } : {}),
      },
      externalId: item.id,
      sessionName: resolvedName,
      isPromptDerivedTitle,
      cwd: resolvedCwd,
      meta: {
        ...(metaModel ? { model: metaModel } : {}),
        ...(metaEffort ? { effort: metaEffort } : {}),
        ...(projectLabel ? { project: projectLabel } : {}),
      },
      turns,
    });
  }
  return results;
}

function collectCodexSessions({ home, cursorDoc, registryDoc = null, sessionId, sessionName, cwd }) {
  const results = [];
  const sessionsDir = join(home, ".codex", "sessions");
  if (!existsSync(sessionsDir)) return results;

  const files = listRecentFiles(sessionsDir, {
    maxDepth: 5,
    filter: (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
  });

  for (const f of files) {
    const prev = cursorDoc.files[f.path] || null;
    let metaId = prev?.externalId || basename(f.path, ".jsonl");
    let metaCwd = cwd || prev?.cwd || "";
    let metaModel = prev?.model || "";
    let metaEffort = prev?.effort || "";
    let idx = 0;

    if (sessionId && prev?.externalId && prev.externalId !== sessionId && !f.path.includes(sessionId)) {
      continue;
    }

    const tail = readJsonlTailIncremental(f.path, prev, {
      parseLine: (obj) => {
        if (!obj || typeof obj !== "object") return null;
        if (obj.type === "session_meta" && obj.payload && typeof obj.payload === "object") {
          if (typeof obj.payload.id === "string" && obj.payload.id) metaId = obj.payload.id;
          if (typeof obj.payload.cwd === "string" && obj.payload.cwd) metaCwd = obj.payload.cwd;
          if (typeof obj.payload.model === "string" && obj.payload.model) metaModel = obj.payload.model;
          const rawEff = obj.payload.model_reasoning_effort || obj.payload.effort;
          if (typeof rawEff === "string" && isValidEffortToken(rawEff.trim())) metaEffort = rawEff.trim().toLowerCase();
          return null;
        }
        if (obj.type === "turn_context" && obj.payload && typeof obj.payload === "object") {
          if (typeof obj.payload.model === "string" && obj.payload.model) metaModel = obj.payload.model;
          const rawEff = obj.payload.effort || obj.payload.model_reasoning_effort;
          if (typeof rawEff === "string" && isValidEffortToken(rawEff.trim())) metaEffort = rawEff.trim().toLowerCase();
          return null;
        }
        const ts = parseTimestampMs(obj.timestamp, f.mtimeMs);
        if (obj.type === "event_msg" && obj.payload && typeof obj.payload === "object") {
          if (obj.payload.type === "user_message" && typeof obj.payload.message === "string") {
            return { rawId: obj.id || "", role: "user", rawText: obj.payload.message, createdAt: ts, idx: idx++, src: "event" };
          }
          if (obj.payload.type === "agent_message" && typeof obj.payload.message === "string") {
            return { rawId: obj.id || "", role: "assistant", rawText: obj.payload.message, createdAt: ts, idx: idx++, src: "event" };
          }
          return null;
        }
        if (obj.type === "response_item" && obj.payload?.type === "message") {
          const role = obj.payload.role === "user" || obj.payload.role === "assistant" ? obj.payload.role : null;
          if (!role) return null;
          const rawText = extractTextFromContentBlocks(obj.payload.content);
          if (!rawText || /^#\s*AGENTS\.md\b|^<instructions>/i.test(rawText.trim())) return null;
          return { rawId: obj.payload.id || "", role, rawText, createdAt: ts, idx: idx++, src: "response" };
        }
        return null;
      },
    });
    if (!tail || (tail.unchanged && !sessionId)) continue;
    if (sessionId && metaId !== sessionId && !f.path.includes(sessionId)) continue;

    // Deduplicate when Codex writes both event_msg and response_item for the same message.
    const dedupedRecords = [];
    for (const r of tail.records) {
      const prevRec = dedupedRecords[dedupedRecords.length - 1];
      if (
        prevRec &&
        prevRec.role === r.role &&
        prevRec.rawText.trim() === r.rawText.trim() &&
        Math.abs(prevRec.createdAt - r.createdAt) < 5000
      ) {
        continue;
      }
      dedupedRecords.push(r);
    }

    const reg = lookupRegistrySession(home, "codex", metaId, registryDoc);
    const nonPromptTitle = sessionName || reg?.name;
    const promptTitle = cleanSessionTitle(dedupedRecords.find((r) => r.role === "user")?.rawText || "", metaCwd, home);
    const resolvedName = nonPromptTitle || promptTitle || "Codex";
    const isPromptDerivedTitle = !nonPromptTitle && Boolean(promptTitle);

    const buildTurn = createTurnBuilder("codex", metaId);
    const turns = dedupedRecords
      .map((r) => buildTurn(r.rawId, r.role, r.rawText, r.createdAt))
      .filter(Boolean);

    const projectLabel = safeProjectLabel(metaCwd, home);
    results.push({
      filePath: f.path,
      cursor: {
        ...tail.cursor,
        externalId: metaId,
        sessionName: resolvedName,
        cwd: metaCwd,
        model: metaModel,
        ...(metaEffort ? { effort: metaEffort } : {}),
      },
      externalId: metaId,
      sessionName: resolvedName,
      isPromptDerivedTitle,
      cwd: metaCwd,
      meta: {
        ...(metaModel ? { model: metaModel } : {}),
        ...(metaEffort ? { effort: metaEffort } : {}),
        ...(projectLabel ? { project: projectLabel } : {}),
      },
      turns,
    });
  }
  return results;
}

function collectCursorSessions({ home, cursorDoc, registryDoc = null, sessionId, sessionName, cwd }) {
  const results = [];
  const projectsDir = join(home, ".cursor", "projects");
  if (!existsSync(projectsDir)) return results;

  const files = listRecentFiles(projectsDir, {
    maxDepth: 4,
    filter: (full, name) => full.includes("agent-transcripts") && (name.endsWith(".jsonl") || name.endsWith(".json")),
  });

  for (const f of files) {
    const extId = basename(f.path).replace(/\.(jsonl|json)$/i, "");
    if (sessionId && extId !== sessionId) continue;
    const prev = cursorDoc.files[f.path] || null;
    let records = [];
    let nextCursor = prev;

    if (f.path.endsWith(".jsonl")) {
      let idx = 0;
      const tail = readJsonlTailIncremental(f.path, prev, {
        parseLine: (obj) => {
          if (!obj || typeof obj !== "object") return null;
          const role = obj.role === "user" || obj.role === "assistant" ? obj.role : null;
          if (!role) return null;
          const rawText = extractTextFromContentBlocks(obj.message?.content ?? obj.content) || (typeof obj.text === "string" ? obj.text : "");
          if (!rawText) return null;
          const ts = parseTimestampMs(obj.timestamp || obj.created_at, f.mtimeMs);
          return { rawId: obj.id || "", role, rawText, createdAt: ts, idx: idx++ };
        },
      });
      if (!tail || (tail.unchanged && !sessionId)) continue;
      records = tail.records;
      nextCursor = tail.cursor;
    } else {
      if (statMatchesCursor(prev, f)) continue;
      const read = readSingleJsonBounded(f.path);
      if (!read) continue;
      const { st, data } = read;
      if (statMatchesCursor(prev, st)) continue;
      const arr = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.turns) ? data.turns : [];
      const seenCount = Number(prev?.turnCount || 0);
      records = arr
        .slice(seenCount)
        .map((m, i) => {
          const role = m?.role === "user" || m?.role === "assistant" ? m.role : null;
          const rawText = extractTextFromContentBlocks(m?.content) || (typeof m?.text === "string" ? m.text : "");
          if (!role || !rawText) return null;
          return { rawId: m.id || "", role, rawText, createdAt: parseTimestampMs(m.timestamp || m.created_at, f.mtimeMs), idx: seenCount + i };
        })
        .filter(Boolean);
      nextCursor = { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, turnCount: arr.length };
    }

    const reg = lookupRegistrySession(home, "grok-build", extId, registryDoc);
    const resolvedCwd = cwd || reg?.cwd || "";
    const nonPromptTitle = sessionName || reg?.name || prev?.sessionName;
    const promptTitle = cleanSessionTitle(sanitizeTurnText(records.find((r) => r.role === "user")?.rawText || ""), resolvedCwd, home);
    const resolvedName = nonPromptTitle || promptTitle || "Grok Build";
    const isPromptDerivedTitle = !nonPromptTitle && Boolean(promptTitle);

    const buildTurn = createTurnBuilder("grok-build", extId);
    const turns = records
      .map((r) => buildTurn(r.rawId, r.role, r.rawText, r.createdAt))
      .filter(Boolean);

    const projectLabel = safeProjectLabel(resolvedCwd, home);
    results.push({
      filePath: f.path,
      cursor: { ...nextCursor, externalId: extId, sessionName: resolvedName, cwd: resolvedCwd },
      externalId: extId,
      sessionName: resolvedName,
      isPromptDerivedTitle,
      cwd: resolvedCwd,
      meta: projectLabel ? { project: projectLabel } : {},
      turns,
    });
  }
  return results;
}

function collectGeminiCliSessions({ home, cursorDoc, registryDoc = null, sessionId, sessionName, cwd }) {
  const results = [];
  const tmpDir = join(home, ".gemini", "tmp");
  if (!existsSync(tmpDir)) return results;

  const files = listRecentFiles(tmpDir, {
    maxDepth: 3,
    filter: (full, name) => basename(dirname(full)) === "chats" && name.startsWith("session-") && name.endsWith(".json"),
  });

  for (const f of files) {
    const prev = cursorDoc.files[f.path] || null;
    if (!sessionId && statMatchesCursor(prev, f)) continue;
    const read = readSingleJsonBounded(f.path);
    if (!read) continue;
    const { st, data } = read;
    if (statMatchesCursor(prev, st) && !sessionId) continue;

    const extId = String(data?.sessionId || basename(f.path, ".json")).trim();
    if (sessionId && extId !== sessionId) continue;

    const msgs = Array.isArray(data?.messages) ? data.messages : [];
    const seenCount = Number(prev?.turnCount || 0);
    const sliceFrom = msgs.length < seenCount ? 0 : seenCount;
    let model = prev?.model || "";
    const turns = [];
    for (let i = sliceFrom; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || typeof m !== "object") continue;
      const t = String(m.type || m.role || "").toLowerCase();
      const role = t === "user" ? "user" : t === "gemini" || t === "model" || t === "assistant" ? "assistant" : null;
      if (!role) continue;
      if (typeof m.model === "string" && m.model) model = m.model;
      const rawText = extractTextFromContentBlocks(m.content) || (typeof m.text === "string" ? m.text : "");
      const ts = parseTimestampMs(m.timestamp, f.mtimeMs);
      const turn = makeTurn("gemini", extId, m.id || "", role, rawText, ts, i);
      if (turn) turns.push(turn);
    }

    const reg = lookupRegistrySession(home, "gemini", extId, registryDoc);
    const resolvedCwd = cwd || reg?.cwd || "";
    const nonPromptTitle = sessionName || reg?.name;
    const promptTitle = cleanSessionTitle(msgs.find((m) => String(m?.type || m?.role).toLowerCase() === "user")?.content || "", resolvedCwd, home);
    const resolvedName = nonPromptTitle || promptTitle || "Gemini CLI";
    const isPromptDerivedTitle = !nonPromptTitle && Boolean(promptTitle);

    const projectLabel = safeProjectLabel(resolvedCwd, home);
    results.push({
      filePath: f.path,
      cursor: { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, turnCount: msgs.length, externalId: extId, sessionName: resolvedName },
      externalId: extId,
      sessionName: resolvedName,
      isPromptDerivedTitle,
      cwd: resolvedCwd,
      meta: {
        ...(model ? { model } : {}),
        ...(projectLabel ? { project: projectLabel } : {}),
      },
      turns,
    });
  }
  return results;
}

function collectOpenCodeSessions({ home, cursorDoc, sessionId, sessionName }) {
  const results = [];
  const msgRoot = join(home, ".local", "share", "opencode", "storage", "message");
  if (!existsSync(msgRoot)) return results;

  const partRoot = join(home, ".local", "share", "opencode", "storage", "part");
  let sessionDirs = [];
  try {
    sessionDirs = readdirSync(msgRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink());
  } catch {
    return results;
  }
  if (!sessionId && sessionDirs.length > MAX_RECENT_FILES_PER_HARNESS * 2) {
    const withMtime = [];
    for (const d of sessionDirs) {
      try {
        const st = statSync(join(msgRoot, d.name));
        withMtime.push({ d, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore disappeared directory.
      }
    }
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
    sessionDirs = withMtime.slice(0, MAX_RECENT_FILES_PER_HARNESS * 2).map((x) => x.d);
  }

  for (const dirEnt of sessionDirs) {
    const sessId = dirEnt.name;
    if (sessionId && sessId !== sessionId) continue;
    const sessDir = join(msgRoot, sessId);
    const msgFiles = listRecentFiles(sessDir, {
      maxDepth: 1,
      filter: (_full, name) => name.endsWith(".json"),
      limit: 60,
    });
    if (msgFiles.length === 0) continue;

    const prev = cursorDoc.files[sessDir] || null;
    const latestMtime = msgFiles[0].mtimeMs;
    if (prev && prev.mtimeMs === latestMtime && prev.fileCount === msgFiles.length) continue;

    const seenIds = new Set(Array.isArray(prev?.seenIds) ? prev.seenIds : []);
    const turns = [];
    let model = prev?.model || "";
    let firstUserText = "";

    // Chronological order
    const ordered = [...msgFiles].reverse();
    for (let i = 0; i < ordered.length; i++) {
      const read = readSingleJsonBounded(ordered[i].path);
      if (!read?.data) continue;
      const m = read.data;
      const msgId = String(m.id || basename(ordered[i].path, ".json"));
      const role = m.role === "user" || m.role === "assistant" ? m.role : null;
      if (!role) continue;
      if (typeof m.modelID === "string" && m.modelID) model = m.modelID;

      let rawText = extractTextFromContentBlocks(m.parts ?? m.content) || (typeof m.text === "string" ? m.text : "");
      if (!rawText && existsSync(join(partRoot, msgId))) {
        const parts = listRecentFiles(join(partRoot, msgId), {
          maxDepth: 1,
          filter: (_f, n) => n.endsWith(".json"),
          limit: 20,
        }).reverse();
        const textBits = [];
        for (const pf of parts) {
          const pr = readSingleJsonBounded(pf.path);
          if (pr?.data?.type === "text" && typeof pr.data.text === "string") textBits.push(pr.data.text);
        }
        rawText = textBits.join("\n").trim();
      }
      if (!rawText) continue;
      if (role === "user" && !firstUserText) firstUserText = rawText;
      if (seenIds.has(msgId)) continue;
      seenIds.add(msgId);
      const ts = parseTimestampMs(m.time?.created ?? m.created_at, ordered[i].mtimeMs);
      const turn = makeTurn("opencode", sessId, msgId, role, rawText, ts, i);
      if (turn) turns.push(turn);
    }

    const promptTitle = cleanSessionTitle(firstUserText, "", home);
    const resolvedName = sessionName || promptTitle || "OpenCode";
    results.push({
      filePath: sessDir,
      cursor: { mtimeMs: latestMtime, fileCount: msgFiles.length, seenIds: [...seenIds].slice(-120), externalId: sessId, sessionName: resolvedName, model },
      externalId: sessId,
      sessionName: resolvedName,
      isPromptDerivedTitle: !sessionName && Boolean(promptTitle),
      cwd: "",
      meta: model ? { model } : {},
      turns,
    });
  }
  return results;
}

function collectVsCodeSessions({ home, plat, cursorDoc, sessionId, sessionName }) {
  const results = [];
  const wsStorage = join(vsCodeUserDir(home, plat), "workspaceStorage");
  if (!existsSync(wsStorage)) return results;

  const files = listRecentFiles(wsStorage, {
    maxDepth: 3,
    filter: (full, name) => basename(dirname(full)) === "chatSessions" && name.endsWith(".json"),
  });

  for (const f of files) {
    const prev = cursorDoc.files[f.path] || null;
    if (statMatchesCursor(prev, f)) continue;
    const read = readSingleJsonBounded(f.path);
    if (!read?.data) continue;
    const { st, data } = read;
    if (statMatchesCursor(prev, st)) continue;

    const extId = String(data.sessionId || basename(f.path, ".json")).trim();
    if (sessionId && extId !== sessionId) continue;

    let wsFolder = "";
    const wsJson = readJsonNoSymlink(join(dirname(dirname(f.path)), "workspace.json"));
    if (typeof wsJson?.folder === "string" && wsJson.folder.startsWith("file://")) {
      try {
        wsFolder = decodeURIComponent(new URL(wsJson.folder).pathname);
      } catch {
        wsFolder = "";
      }
    }

    const requests = Array.isArray(data.requests) ? data.requests : [];
    const seenCount = Number(prev?.turnCount || 0);
    const sliceFrom = requests.length < seenCount ? 0 : seenCount;
    const turns = [];
    let model = prev?.model || "";
    let firstUser = "";

    for (let i = sliceFrom; i < requests.length; i++) {
      const req = requests[i];
      if (!req || typeof req !== "object") continue;
      const ts = parseTimestampMs(req.timestamp ?? data.lastMessageDate ?? data.creationDate, f.mtimeMs);
      if (typeof req.modelId === "string" && req.modelId) model = req.modelId;
      const userText = typeof req.message?.text === "string" ? req.message.text : "";
      if (userText) {
        if (!firstUser) firstUser = userText;
        const uTurn = makeTurn("vscode", extId, req.requestId ? `${req.requestId}:u` : "", "user", userText, ts, i * 2);
        if (uTurn) turns.push(uTurn);
      }
      if (Array.isArray(req.response)) {
        const assistantParts = [];
        for (const part of req.response) {
          if (!part || typeof part !== "object") continue;
          if (part.kind === "toolInvocationSerialized" || part.kind === "thinking" || part.kind === "progressMessage") continue;
          if (typeof part.value === "string" && part.value.trim()) assistantParts.push(part.value);
        }
        const aText = assistantParts.join("\n").trim();
        if (aText) {
          const aTurn = makeTurn("vscode", extId, req.requestId ? `${req.requestId}:a` : "", "assistant", aText, ts + 1, i * 2 + 1);
          if (aTurn) turns.push(aTurn);
        }
      }
    }

    const nonPromptTitle = sessionName || cleanSessionTitle(data.customTitle || "", wsFolder, home);
    const promptTitle = cleanSessionTitle(firstUser, wsFolder, home);
    const resolvedName = nonPromptTitle || promptTitle || "VS Code Copilot";
    const projectLabel = safeProjectLabel(wsFolder, home);

    results.push({
      filePath: f.path,
      cursor: { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, turnCount: requests.length, externalId: extId, sessionName: resolvedName },
      externalId: extId,
      sessionName: resolvedName,
      isPromptDerivedTitle: !nonPromptTitle && Boolean(promptTitle),
      cwd: wsFolder,
      meta: {
        ...(model ? { model } : {}),
        ...(projectLabel ? { project: projectLabel } : {}),
      },
      turns,
    });
  }
  return results;
}

function collectTaskHistorySessions(harnessId, { home, plat, cursorDoc, sessionId, sessionName }) {
  const results = [];
  const extDir =
    harnessId === "cline"
      ? join(vsCodeUserDir(home, plat), "globalStorage", "saoudrizwan.claude-dev", "tasks")
      : join(vsCodeUserDir(home, plat), "globalStorage", "rooveterinaryinc.roo-cline", "tasks");
  if (!existsSync(extDir)) return results;

  const files = listRecentFiles(extDir, {
    maxDepth: 2,
    filter: (_full, name) => name === "api_conversation_history.json",
  });

  for (const f of files) {
    const extId = basename(dirname(f.path));
    if (sessionId && extId !== sessionId) continue;
    const prev = cursorDoc.files[f.path] || null;
    if (statMatchesCursor(prev, f)) continue;
    const read = readSingleJsonBounded(f.path);
    if (!read || !Array.isArray(read.data)) continue;
    const { st, data } = read;
    if (statMatchesCursor(prev, st)) continue;

    const seenCount = Number(prev?.turnCount || 0);
    const sliceFrom = data.length < seenCount ? 0 : seenCount;
    const turns = [];
    let firstUser = "";

    for (let i = sliceFrom; i < data.length; i++) {
      const m = data[i];
      if (!m || typeof m !== "object") continue;
      const role = m.role === "user" || m.role === "assistant" ? m.role : null;
      if (!role) continue;
      const rawText = extractTextFromContentBlocks(m.content);
      if (!rawText) continue;
      if (role === "user" && !firstUser) firstUser = rawText;
      const ts = parseTimestampMs(m.ts ?? m.timestamp, f.mtimeMs);
      const turn = makeTurn(harnessId, extId, m.id || "", role, rawText, ts, i);
      if (turn) turns.push(turn);
    }

    const fallbackTitle = harnessId === "cline" ? "Cline Task" : "Roo Code Task";
    const promptTitle = cleanSessionTitle(firstUser, "", home);
    const resolvedName = sessionName || promptTitle || fallbackTitle;
    results.push({
      filePath: f.path,
      cursor: { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, turnCount: data.length, externalId: extId, sessionName: resolvedName },
      externalId: extId,
      sessionName: resolvedName,
      isPromptDerivedTitle: !sessionName && Boolean(promptTitle),
      cwd: "",
      meta: {},
      turns,
    });
  }
  return results;
}

function collectWindsurfSessions({ home, cursorDoc, sessionId, sessionName }) {
  const results = [];
  const cascadeDir = join(home, ".codeium", "windsurf", "cascade");
  if (!existsSync(cascadeDir)) return results;

  const files = listRecentFiles(cascadeDir, {
    maxDepth: 2,
    filter: (_full, name) => name.endsWith(".json") || name.endsWith(".jsonl"),
  });

  for (const f of files) {
    const extId = basename(f.path).replace(/\.(jsonl|json)$/i, "");
    if (sessionId && extId !== sessionId) continue;
    const prev = cursorDoc.files[f.path] || null;
    if (statMatchesCursor(prev, f)) continue;
    const read = readSingleJsonBounded(f.path);
    if (!read?.data) continue;
    const { st, data } = read;
    if (statMatchesCursor(prev, st)) continue;

    const arr = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : Array.isArray(data?.turns) ? data.turns : [];
    if (arr.length === 0) continue;
    const seenCount = Number(prev?.turnCount || 0);
    const sliceFrom = arr.length < seenCount ? 0 : seenCount;
    const turns = [];
    let firstUser = "";

    for (let i = sliceFrom; i < arr.length; i++) {
      const m = arr[i];
      if (!m || typeof m !== "object") continue;
      const role = m.role === "user" || m.role === "assistant" ? m.role : null;
      if (!role) continue;
      const rawText = extractTextFromContentBlocks(m.content) || (typeof m.text === "string" ? m.text : "");
      if (!rawText) continue;
      if (role === "user" && !firstUser) firstUser = rawText;
      const ts = parseTimestampMs(m.timestamp ?? m.created_at, f.mtimeMs);
      const turn = makeTurn("windsurf", extId, m.id || "", role, rawText, ts, i);
      if (turn) turns.push(turn);
    }

    const nonPromptTitle = sessionName || cleanSessionTitle(data?.title || "", "", home);
    const promptTitle = cleanSessionTitle(firstUser, "", home);
    const resolvedName = nonPromptTitle || promptTitle || "Windsurf";
    results.push({
      filePath: f.path,
      cursor: { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, turnCount: arr.length, externalId: extId, sessionName: resolvedName },
      externalId: extId,
      sessionName: resolvedName,
      isPromptDerivedTitle: !nonPromptTitle && Boolean(promptTitle),
      cwd: "",
      meta: {},
      turns,
    });
  }
  return results;
}

function loadApprovedProjectsSafe(home = homedir()) {
  const candidates = [join(home, ".jynx", "bridge-projects.json"), join(home, ".jynx", "mac-projects.json")];
  for (const file of candidates) {
    const parsed = readJsonNoSymlink(file);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((p) => p && typeof p.name === "string" && typeof p.path === "string" && p.path.trim())
        .map((p) => ({
          id: typeof p.id === "string" && p.id.trim() ? p.id.trim() : opaqueProjectId(p.path),
          name: p.name.trim(),
          path: p.path,
          realPath: safeRealpath(p.path),
        }));
    }
  }
  return [];
}

function stripLocalPathsFromString(raw, home = homedir()) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  if (home) {
    s = s.split(home).join("~");
  }
  // If string looks like a local filesystem path or file URL, keep only basename.
  if (/^(?:~|\/|[a-zA-Z]:\\|file:\/\/)/.test(s) && !/^https?:\/\//i.test(s)) {
    s = basename(s.replace(/^file:\/\//i, ""));
  }
  // Strip query strings from any URLs that might carry tokens.
  s = s.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1");
  return redactAndWithholdSensitive(s);
}

function sanitizeMcpServerNames(mcpObj) {
  if (!mcpObj || typeof mcpObj !== "object" || Array.isArray(mcpObj)) return [];
  return Object.keys(mcpObj)
    .slice(0, 32)
    .map((name) => ({
      id: `mcp:${redactSecrets(name).slice(0, 40)}`,
      name: redactSecrets(name).slice(0, 60),
      kind: "mcp",
      enabled: mcpObj[name]?.disabled === true || mcpObj[name]?.enabled === false ? false : true,
    }));
}

function listSkillDirEntries(dirPath) {
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return [];
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith("."))
      .slice(0, 40)
      .map((d) => ({
        id: `skill:${redactSecrets(d.name).slice(0, 40)}`,
        name: redactSecrets(d.name).slice(0, 60),
        kind: "skill",
        enabled: true,
      }));
  } catch {
    return [];
  }
}

function sanitizeHooksList(hooksObj, isJynxCheck) {
  if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj)) return [];
  const out = [];
  for (const [event, val] of Object.entries(hooksObj)) {
    const arr = Array.isArray(val) ? val : val && typeof val === "object" ? [val] : [];
    if (arr.length === 0) continue;
    const isJynx = isJynxCheck(event, val);
    out.push({
      event: redactSecrets(String(event)).slice(0, 40),
      name: isJynx ? "jynx" : "user-hook",
      enabled: true,
      source: isJynx ? "jynx" : "user",
    });
    if (out.length >= 32) break;
  }
  return out;
}

/** Reads the bundled CLI package version from package.json, falling back to CLI_VERSION. */
export function readCliVersion(packageJsonPath = join(__dirname, "package.json")) {
  const pkg = readJsonNoSymlink(packageJsonPath);
  const ver = typeof pkg?.version === "string" ? pkg.version.trim() : "";
  return ver || CLI_VERSION;
}

/** Detects the installed hook version from ~/.jynx/hook.mjs by matching `HOOK_VERSION = "..."`. */
export function detectInstalledHookVersion(home = homedir()) {
  const hookPath = join(home, ".jynx", "hook.mjs");
  try {
    const st = assertNotSymlink(hookPath);
    if (!st || !st.isFile()) return null;
    const fd = openSync(hookPath, "r");
    try {
      const len = Math.min(st.size, 8192);
      if (len <= 0) return null;
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, 0);
      const head = buf.subarray(0, n).toString("utf8");
      const m = head.match(/\bHOOK_VERSION\s*=\s*["']([^"'\r\n]+)["']/);
      return m ? m[1].trim() || null : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

const EFFORT_TOKEN_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const MODEL_TOKEN_RE = /^[a-zA-Z0-9._:/@\[\]-]{1,80}$/;

function isValidEffortToken(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !trimmed.includes("..") && EFFORT_TOKEN_RE.test(trimmed);
}

function isValidModelToken(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !trimmed.includes("..") && !trimmed.startsWith("<") && MODEL_TOKEN_RE.test(trimmed);
}

function normalizeEffortDisplay(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!isValidEffortToken(trimmed)) return null;
  const low = trimmed.toLowerCase();
  if (low === "low") return "Low";
  if (low === "medium" || low === "med") return "Medium";
  if (low === "high") return "High";
  if (low === "xhigh" || low === "extra" || low === "extra_high" || low === "extra-high") return "XHigh";
  if (low === "max") return "Max";
  if (low === "minimal" || low === "min") return "Minimal";
  return trimmed[0].toUpperCase() + trimmed.slice(1);
}

function inferProviderForModel(modelId, explicitProvider = "") {
  const exp = String(explicitProvider || "").trim().toLowerCase();
  if (exp === "anthropic" || exp === "claude") return "claude";
  if (exp === "google" || exp === "gemini" || exp === "vertex") return "gemini";
  if (exp === "openai") return "openai";
  if (exp === "xai" || exp === "grok") return "xai";
  if (exp && /^[a-z0-9._-]{1,32}$/.test(exp) && !exp.startsWith("-") && !exp.includes("..")) return exp;

  const s = String(modelId || "").toLowerCase();
  if (/claude|sonnet|opus|haiku/.test(s)) return "claude";
  if (/gemini|neon|carbon|hydrogen|orchestrator/.test(s)) return "gemini";
  if (/\bgpt[-_.0-9]|codex|\bo[134](?:-|$)/.test(s)) return "openai";
  if (/grok/.test(s)) return "xai";
  return "custom";
}

function inferTierForModel(modelId) {
  const s = String(modelId || "").toLowerCase();
  if (/haiku|hydrogen|flash|mini|nano|fast/.test(s)) return "fast";
  if (/opus|neon|carbon|orchestrator|\bo3\b|pro|deep|ultra/.test(s)) return "deep";
  return "balanced";
}

function formatModelLabel(modelId, explicitLabel = "") {
  const cleanExp = redactAndWithholdSensitive(String(explicitLabel || "").trim()).slice(0, 80);
  if (cleanExp) return cleanExp;
  const id = String(modelId || "").trim();
  const low = id.toLowerCase();
  if (low === "sonnet") return "Claude Sonnet";
  if (low === "opus") return "Claude Opus";
  if (low === "haiku") return "Claude Haiku";
  if (low === "orchestrator") return "Orchestrator";
  if (low === "gemini-4-neon") return "Gemini 4 Neon";
  if (low === "gemini-4-carbon") return "Gemini 4 Carbon";
  if (low === "gemini-4-hydrogen" || low === "gemini-4-hydrogen-tiered") return "Gemini 4 Hydrogen";
  const claudeVer = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-\d{8})?$/i.exec(id);
  if (claudeVer) {
    const family = claudeVer[1][0].toUpperCase() + claudeVer[1].slice(1).toLowerCase();
    return `Claude ${family} ${claudeVer[2]}.${claudeVer[3]}`;
  }
  const gptVer = /^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i.exec(id);
  if (gptVer) {
    const suffix = gptVer[2] ? ` ${gptVer[2].replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}` : "";
    return `GPT-${gptVer[1]}${suffix}`.slice(0, 80);
  }
  return id.slice(0, 80);
}

function describeModel(modelId, provider, explicitDesc = "") {
  const cleanExp = redactAndWithholdSensitive(String(explicitDesc || "").trim()).slice(0, 120);
  if (cleanExp) return cleanExp;
  const low = String(modelId || "").toLowerCase();
  if (low.includes("orchestrator")) return "Pairs a planner model with a fast executor";
  if (low.includes("neon")) return "Flagship Gemini reasoning model";
  if (low.includes("carbon")) return "Frontier Gemini model for complex coding";
  if (low.includes("hydrogen")) return "Fast Gemini model for everyday tasks";
  if (low.includes("opus")) return "Deepest reasoning for complex tasks";
  if (low.includes("sonnet")) return "Balanced speed and reasoning for daily work";
  if (low.includes("haiku")) return "Fastest lightweight model for quick tasks";
  if (provider === "openai") return "OpenAI reasoning model for coding";
  if (provider === "gemini") return "Google Gemini model";
  if (provider === "claude") return "Anthropic Claude model";
  if (provider === "xai") return "xAI Grok coding model";
  return "Configured model";
}

function formatQuotaRemaining(raw) {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const pct = raw >= 0 && raw <= 1 ? Math.round(raw * 100) : Math.round(Math.max(0, Math.min(100, raw)));
    return `${pct}%`;
  }
  const str = String(raw).trim();
  if (!str) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = Number(str);
    const pct = n >= 0 && n <= 1 ? Math.round(n * 100) : Math.round(Math.max(0, Math.min(100, n)));
    return `${pct}%`;
  }
  return redactAndWithholdSensitive(str).slice(0, 16) || undefined;
}

function defaultEffortsForModel(modelId, provider) {
  const low = String(modelId || "").toLowerCase();
  if (low.includes("orchestrator")) return null;
  if (provider === "openai") {
    if (/gpt-5|codex|\bo[134](?:-|$)/.test(low)) return ["Low", "Medium", "High", "XHigh"];
    return null;
  }
  if (provider === "claude") return ["Low", "Medium", "High"];
  if (provider === "gemini") {
    if (/gemini-2\.5|gemini-3|gemini-4|neon|carbon|hydrogen/.test(low)) return ["Low", "Medium", "High", "XHigh"];
    return null;
  }
  return null;
}

function buildModelEntry({
  id,
  label = "",
  tier = "",
  is_default = false,
  controllable = true,
  scope = "per_turn",
  description = "",
  efforts = null,
  default_effort = null,
  effort_controllable = undefined,
  quota_remaining = undefined,
  provider = "",
}) {
  const cleanId = String(id || "").trim();
  if (!isValidModelToken(cleanId)) return null;
  const resolvedProvider = inferProviderForModel(cleanId, provider);
  const resolvedTier = ["fast", "balanced", "deep"].includes(tier) ? tier : inferTierForModel(cleanId);
  const validEfforts = Array.isArray(efforts)
    ? efforts
        .map((e) => normalizeEffortDisplay(String(e || "")))
        .filter((e, idx, arr) => e && arr.indexOf(e) === idx)
        .slice(0, 8)
    : null;
  let resolvedDefaultEffort = default_effort ? normalizeEffortDisplay(default_effort) : null;
  if (validEfforts && validEfforts.length > 0) {
    if (!resolvedDefaultEffort || !validEfforts.some((e) => e.toLowerCase() === resolvedDefaultEffort.toLowerCase())) {
      resolvedDefaultEffort = validEfforts.includes("Medium") ? "Medium" : validEfforts[0];
    } else {
      const exact = validEfforts.find((e) => e.toLowerCase() === resolvedDefaultEffort.toLowerCase());
      if (exact) resolvedDefaultEffort = exact;
    }
  } else {
    resolvedDefaultEffort = null;
  }
  const cleanDesc = describeModel(cleanId, resolvedProvider, description);
  const cleanQuota = formatQuotaRemaining(quota_remaining);

  const entry = {
    id: cleanId.slice(0, 80),
    label: formatModelLabel(cleanId, label),
    tier: resolvedTier,
    is_default: Boolean(is_default),
    controllable: Boolean(controllable),
    scope: scope === "new_session" ? "new_session" : "per_turn",
    provider: resolvedProvider,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    ...(validEfforts && validEfforts.length > 0 ? { efforts: validEfforts } : {}),
    ...(resolvedDefaultEffort ? { default_effort: resolvedDefaultEffort } : {}),
    ...(typeof effort_controllable === "boolean"
      ? { effort_controllable }
      : validEfforts && validEfforts.length > 0
        ? { effort_controllable: Boolean(controllable) }
        : {}),
    ...(cleanQuota ? { quota_remaining: cleanQuota } : {}),
  };
  return entry;
}

function readRecentJsonlObjects(filePath, maxBytes = 96 * 1024) {
  try {
    const st = assertNotSymlink(filePath);
    if (!st || !st.isFile() || st.size <= 0) return [];
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fd = openSync(filePath, "r");
    let raw = "";
    try {
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, start);
      raw = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
    const lines = raw.split(/\r?\n/);
    if (start > 0 && lines.length > 0) lines.shift();
    const out = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t || Buffer.byteLength(t, "utf8") > MAX_JSONL_LINE_BYTES) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj === "object") out.push(obj);
      } catch {
        // Ignore truncated/corrupt line.
      }
    }
    return out;
  } catch {
    return [];
  }
}

function readJsonOrJsoncNoSymlink(filePath) {
  const direct = readJsonNoSymlink(filePath);
  if (direct) return direct;
  try {
    const st = assertNotSymlink(filePath);
    if (!st || !st.isFile() || st.size > MAX_JSON_FILE_BYTES) return null;
    const raw = readFileSync(filePath, "utf8");
    const stripped = raw
      .replace(/^\uFEFF/, "")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,\s*([}\]])/g, "$1");
    const parsed = JSON.parse(stripped);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** Parses an Antigravity model ID (e.g. `gemini-4-neon-high`) into base model, effort, and provider. */
export function parseAntigravityModelAndEffort(rawModel) {
  const raw = String(rawModel || "").trim();
  if (!raw || !isValidModelToken(raw)) return { id: "", observedEffort: null, provider: "gemini", efforts: null };
  const low = raw.toLowerCase();
  if (low.includes("orchestrator")) {
    return { id: low, observedEffort: null, provider: "gemini", efforts: null };
  }
  const suffixMatch = /^(.*)-(low|medium|high|xhigh|extra)$/i.exec(raw);
  const baseId = suffixMatch && suffixMatch[1] ? suffixMatch[1] : raw;
  const observedEffort = suffixMatch ? normalizeEffortDisplay(suffixMatch[2]) : null;
  const provider = inferProviderForModel(baseId);
  const efforts =
    provider === "claude"
      ? ["Low", "Medium", "High"]
      : provider === "gemini"
        ? ["Low", "Medium", "High", "XHigh"]
        : defaultEffortsForModel(baseId, provider);
  return { id: baseId, observedEffort, provider, efforts };
}

function scanAntigravityTranscriptModels(home, limit = 16) {
  const brainDir = join(home, ".gemini", "antigravity", "brain");
  if (!existsSync(brainDir)) return [];
  let dirs = [];
  try {
    dirs = readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink());
  } catch {
    return [];
  }
  const logs = [];
  for (const d of dirs) {
    const logPath = join(brainDir, d.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = lstatSync(logPath);
      if (st.isFile() && !st.isSymbolicLink()) {
        logs.push({ path: logPath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore missing transcript.
    }
  }
  logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const seen = new Map();
  for (const item of logs.slice(0, limit)) {
    const objs = readRecentJsonlObjects(item.path);
    for (let i = objs.length - 1; i >= 0; i--) {
      const obj = objs[i];
      const rawModel =
        (typeof obj.model === "string" && obj.model) ||
        (typeof obj.message?.model === "string" && obj.message.model) ||
        (typeof obj.modelName === "string" && obj.modelName) ||
        (typeof obj.metadata?.model === "string" && obj.metadata.model) ||
        "";
      if (!rawModel) continue;
      const parsed = parseAntigravityModelAndEffort(rawModel);
      if (!parsed.id) continue;
      if (!seen.has(parsed.id)) {
        seen.set(parsed.id, { ...parsed, mtimeMs: item.mtimeMs });
      }
    }
  }
  return [...seen.values()];
}

function parseAntigravityLsModelPayload(data) {
  const list =
    data?.userStatus?.cascadeModelConfigData?.clientModelConfigs ??
    data?.cascadeModelConfigData?.clientModelConfigs ??
    data?.clientModelConfigs ??
    data?.models;
  if (!Array.isArray(list)) return [];
  const defaultId =
    data?.userStatus?.cascadeModelConfigData?.defaultOverrideModelConfig?.modelOrAlias?.model ||
    data?.defaultModel ||
    "";
  const out = [];
  for (const cfg of list) {
    if (!cfg || typeof cfg !== "object") continue;
    const rawId =
      cfg?.modelOrAlias?.model ||
      cfg?.modelOrAlias?.alias ||
      cfg?.modelId ||
      cfg?.id ||
      cfg?.model ||
      "";
    if (typeof rawId !== "string" || !rawId.trim()) continue;
    const quotaRemaining =
      cfg?.quotaInfo?.remainingFraction ??
      cfg?.quotaRemaining ??
      cfg?.quota_remaining ??
      cfg?.remainingFraction;
    const explicitEfforts = Array.isArray(cfg?.efforts)
      ? cfg.efforts
      : Array.isArray(cfg?.thinkingLevels)
        ? cfg.thinkingLevels
        : null;
    out.push({
      rawId: rawId.trim(),
      label: typeof cfg.label === "string" ? cfg.label.trim() : typeof cfg.displayName === "string" ? cfg.displayName.trim() : "",
      description: typeof cfg.description === "string" ? cfg.description.trim() : "",
      quotaRemaining,
      isDefault: Boolean(cfg.isDefault || cfg.is_default || (defaultId && rawId.trim() === defaultId)),
      efforts: explicitEfforts,
      defaultEffort: typeof cfg.default_effort === "string" ? cfg.default_effort : typeof cfg.defaultEffort === "string" ? cfg.defaultEffort : "",
      provider: typeof cfg.provider === "string" ? cfg.provider : "",
    });
  }
  return out;
}

/**
 * Queries the local Antigravity Language Server (`ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`)
 * for available models and live `quota_remaining` fractions when running alongside Antigravity.
 */
const LIVE_MODELS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function liveModelsCachePath(harnessId, home = homedir()) {
  const safe = String(harnessId || "harness").replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(home, ".jynx", `${safe}-live-models.json`);
}

function readLiveModelsCache(harnessId, home = homedir(), now = Date.now()) {
  try {
    const file = liveModelsCachePath(harnessId, home);
    const parsed = readJsonNoSymlink(file);
    if (!parsed || !Array.isArray(parsed.models) || parsed.models.length === 0) return null;
    const updatedAt = Number(parsed.updated_at || 0);
    if (updatedAt > 0 && now - updatedAt > LIVE_MODELS_CACHE_TTL_MS) return null;
    return parsed.models;
  } catch {
    return null;
  }
}

function writeLiveModelsCache(harnessId, models, home = homedir(), now = Date.now()) {
  if (!Array.isArray(models) || models.length === 0) return;
  try {
    const dir = join(home, ".jynx");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = liveModelsCachePath(harnessId, home);
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) return;
    writeFileSync(file, JSON.stringify({ updated_at: now, models }, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // Non-fatal cache write.
  }
}

export async function discoverLiveAntigravityModels({ env = process.env, fetchImpl = globalThis.fetch, home = homedir() } = {}) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (!addr || !csrf || typeof fetchImpl !== "function") {
    return readLiveModelsCache("antigravity", home);
  }
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(addr)) {
    return null;
  }

  const headers = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "x-antigravity-csrf-token": csrf,
  };
  for (const method of [
    "exa.language_server_pb.LanguageServerService/GetUserStatus",
    "exa.language_server_pb.LanguageServerService/GetCommandModelConfigs",
  ]) {
    try {
      const res = await fetchImpl(`http://${addr}/${method}`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const body = await res.json();
        const parsed = parseAntigravityLsModelPayload(body);
        if (parsed.length > 0) {
          writeLiveModelsCache("antigravity", parsed, home);
          return parsed;
        }
        continue;
      }
      if (res.status !== 404 && res.status !== 405 && res.status !== 501) {
        return readLiveModelsCache("antigravity", home);
      }
    } catch {
      return readLiveModelsCache("antigravity", home);
    }
  }
  return readLiveModelsCache("antigravity", home);
}

function scanClaudeTranscriptModels(home, limit = 12) {
  const projectsDir = join(home, ".claude", "projects");
  if (!existsSync(projectsDir)) return [];
  const files = listRecentFiles(projectsDir, {
    maxDepth: 2,
    filter: (_full, name) => name.endsWith(".jsonl") && !name.startsWith("agent-"),
    limit,
  });
  const seen = new Map();
  for (const f of files) {
    const objs = readRecentJsonlObjects(f.path, 64 * 1024);
    for (let i = objs.length - 1; i >= 0; i--) {
      const m = objs[i]?.message?.model ?? objs[i]?.model;
      if (typeof m !== "string") continue;
      const clean = m.trim();
      if (!isValidModelToken(clean)) continue;
      if (!seen.has(clean)) seen.set(clean, clean);
    }
  }
  return [...seen.values()];
}

function scanCodexRolloutModels(home, limit = 12) {
  const sessionsDir = join(home, ".codex", "sessions");
  if (!existsSync(sessionsDir)) return { models: [], effort: null };
  const files = listRecentFiles(sessionsDir, {
    maxDepth: 5,
    filter: (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
    limit,
  });
  const seen = new Map();
  let latestEffort = null;
  for (const f of files) {
    const objs = readRecentJsonlObjects(f.path, 64 * 1024);
    for (let i = 0; i < objs.length; i++) {
      const obj = objs[i];
      const payload = obj?.payload;
      if (!payload || typeof payload !== "object") continue;
      const m = payload.model;
      if (typeof m === "string" && isValidModelToken(m.trim()) && !seen.has(m.trim())) {
        seen.set(m.trim(), m.trim());
      }
      const eff = payload.model_reasoning_effort || payload.effort;
      if (!latestEffort && typeof eff === "string") {
        const norm = normalizeEffortDisplay(eff);
        if (norm) latestEffort = norm;
      }
    }
  }
  return { models: [...seen.values()], effort: latestEffort };
}

function scanSingleJsonChatModels(dirPath, { maxDepth = 3, fileFilter, extractor, limit = 12 }) {
  if (!existsSync(dirPath)) return [];
  const files = listRecentFiles(dirPath, { maxDepth, filter: fileFilter, limit });
  const seen = new Map();
  for (const f of files) {
    const read = readSingleJsonBounded(f.path);
    if (!read?.data) continue;
    const found = extractor(read.data);
    for (const item of found) {
      const id = typeof item === "string" ? item.trim() : String(item?.id || "").trim();
      const provider = typeof item === "object" && item ? String(item.provider || "") : "";
      if (!isValidModelToken(id) || seen.has(id)) continue;
      seen.set(id, { id, provider });
    }
  }
  return [...seen.values()];
}

function addUniqueModel(map, entry) {
  if (!entry || !entry.id) return;
  const existing = map.get(entry.id);
  if (!existing) {
    map.set(entry.id, entry);
    return;
  }
  map.set(entry.id, {
    ...existing,
    ...entry,
    is_default: Boolean(existing.is_default || entry.is_default),
    efforts: entry.efforts || existing.efforts,
    default_effort: entry.default_effort || existing.default_effort,
    quota_remaining: entry.quota_remaining || existing.quota_remaining,
  });
}

/**
 * Discovers normalized capabilities for a local harness, stripping all raw local paths
 * and secrets, deriving opaque `projects[].id = sha256(realpath).slice(0, 16)`, and
 * setting `controllable: true` on projects ONLY when matched to user-approved folders.
 */
export function discoverHarnessCapabilities(
  harnessId,
  { home = homedir(), plat = platform(), discoveredCwds = [], now = Date.now(), packageJsonPath, liveAntigravityModels = null } = {},
) {
  const displayNames = {
    claude: "Claude Code",
    antigravity: "Antigravity",
    codex: "Codex",
    "grok-build": "Grok Build",
    gemini: "Gemini CLI",
    opencode: "OpenCode",
    vscode: "VS Code Copilot",
    cline: "Cline",
    roo: "Roo Code",
    windsurf: "Windsurf",
  };

  const approvedProjects = loadApprovedProjectsSafe(home);
  const approvedByRealPath = new Map(approvedProjects.map((p) => [p.realPath, p]));

  const realHome = safeRealpath(home);
  const projectsMap = new Map();
  const addProject = (dirPath, isApprovedHint = false) => {
    const real = safeRealpath(dirPath);
    if (!real || real.includes("/.gemini/antigravity/brain/")) return;
    const id = sha256Hex(real).slice(0, 16);
    const approved = approvedByRealPath.get(real);
    const controllable = Boolean(approved || isApprovedHint);
    const isUserHome = Boolean(realHome && real === realHome);
    const rawName = approved?.name || (isUserHome ? "Home" : basename(real)) || "project";
    const name = redactAndWithholdSensitive(rawName).slice(0, 60);
    if (!name) return;
    const existing = projectsMap.get(id);
    if (!existing || controllable) {
      projectsMap.set(id, { id, name, controllable, ...(controllable ? { scope: "new_session" } : {}) });
    }
  };

  for (const ap of approvedProjects) {
    addProject(ap.path, true);
  }
  for (const cwd of discoveredCwds) {
    if (projectsMap.size >= 25) break;
    addProject(cwd, false);
  }

  let models = [];
  let modes = [];
  let plugins = [];
  let hooks = [];
  const automations = [];

  if (harnessId === "claude") {
    const settings = readJsonNoSymlink(join(home, ".claude", "settings.json")) || {};
    const claudeJson = readJsonNoSymlink(join(home, ".claude.json")) || {};
    const defaultModel = typeof settings.model === "string" && isValidModelToken(settings.model.trim()) ? settings.model.trim() : "";
    const defaultEffort = normalizeEffortDisplay(settings.effortLevel) || "Medium";
    const claudeEfforts = ["Low", "Medium", "High", "Max"];
    const recentModels = scanClaudeTranscriptModels(home);

    const modelMap = new Map();
    const coreSpecs = [
      { id: "sonnet", label: "Claude Sonnet", tier: "balanced", description: "Balanced speed and reasoning for daily work" },
      { id: "opus", label: "Claude Opus", tier: "deep", description: "Deepest reasoning for complex tasks" },
      { id: "haiku", label: "Claude Haiku", tier: "fast", description: "Fastest lightweight model for quick tasks" },
    ];
    const hasCustomExact = Boolean(defaultModel && !["sonnet", "opus", "haiku"].includes(defaultModel));
    for (const spec of coreSpecs) {
      const isDef = hasCustomExact ? false : !defaultModel ? spec.id === "sonnet" : defaultModel.includes(spec.id);
      addUniqueModel(
        modelMap,
        buildModelEntry({
          ...spec,
          is_default: isDef,
          controllable: true,
          scope: "per_turn",
          efforts: claudeEfforts,
          default_effort: defaultEffort,
          effort_controllable: true,
          provider: "claude",
        }),
      );
    }
    const extraCandidates = [...(hasCustomExact ? [defaultModel] : []), ...recentModels];
    for (const mId of extraCandidates) {
      if (modelMap.has(mId)) continue;
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: hasCustomExact && mId === defaultModel,
          controllable: true,
          scope: "per_turn",
          efforts: claudeEfforts,
          default_effort: defaultEffort,
          effort_controllable: true,
          provider: "claude",
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    modes = [
      {
        id: "plan_mode",
        label: "Plan Mode",
        kind: "toggle",
        default_value: settings?.permissions?.defaultMode === "plan",
        controllable: true,
        scope: "per_turn",
      },
    ];
    plugins = [
      ...sanitizeMcpServerNames(claudeJson.mcpServers),
      ...listSkillDirEntries(join(home, ".claude", "skills")),
      ...listSkillDirEntries(join(home, ".agents", "skills")),
    ];
    hooks = sanitizeHooksList(settings.hooks, (_ev, val) => JSON.stringify(val).includes(".jynx"));
  } else if (harnessId === "antigravity") {
    const mcp = readJsonNoSymlink(join(home, ".gemini", "config", "mcp_config.json")) || {};
    const agHooks = readJsonNoSymlink(join(home, ".gemini", "config", "hooks.json")) || {};
    const agCliSettings = readJsonNoSymlink(join(home, ".gemini", "antigravity-cli", "settings.json")) || {};
    const agSettings = readJsonNoSymlink(join(home, ".gemini", "antigravity", "settings.json")) || {};
    const configuredModelRaw =
      (typeof agCliSettings.model === "string" && agCliSettings.model.trim()) ||
      (typeof agSettings.model === "string" && agSettings.model.trim()) ||
      "";
    const configuredEffortRaw =
      (typeof agCliSettings.effort === "string" && agCliSettings.effort.trim()) ||
      (typeof agSettings.effort === "string" && agSettings.effort.trim()) ||
      "";
    const configuredEffort = normalizeEffortDisplay(configuredEffortRaw);
    const transcriptModels = scanAntigravityTranscriptModels(home);

    const modelMap = new Map();
    if (Array.isArray(liveAntigravityModels)) {
      for (const lm of liveAntigravityModels) {
        const parsed = parseAntigravityModelAndEffort(lm.rawId);
        if (!parsed.id) continue;
        const labelLower = String(lm.label || "").toLowerCase();
        const isOrchestrator = parsed.id.toLowerCase().includes("orchestrator") || labelLower.includes("orchestrator");
        let explicitProvider = lm.provider ? inferProviderForModel(parsed.id, lm.provider) : parsed.provider;
        if (explicitProvider === "custom" && labelLower) {
          if (labelLower.includes("claude") || labelLower.includes("opus") || labelLower.includes("sonnet") || labelLower.includes("haiku")) {
            explicitProvider = "claude";
          } else if (labelLower.includes("gemini") || labelLower.includes("orchestrator")) {
            explicitProvider = "gemini";
          } else if (labelLower.includes("gpt") || labelLower.includes("codex") || /\bo[134]\b/.test(labelLower)) {
            explicitProvider = "openai";
          } else if (labelLower.includes("grok")) {
            explicitProvider = "xai";
          }
        }
        const efforts = lm.efforts
          ? lm.efforts
          : isOrchestrator
            ? null
            : explicitProvider === "claude"
              ? ["Low", "Medium", "High"]
              : ["Low", "Medium", "High", "XHigh"];
        addUniqueModel(
          modelMap,
          buildModelEntry({
            id: parsed.id,
            label: lm.label || "",
            description: lm.description || "",
            is_default: Boolean(lm.isDefault),
            controllable: true,
            scope: "per_turn",
            efforts,
            default_effort: lm.defaultEffort || parsed.observedEffort || configuredEffort || (efforts ? "Medium" : null),
            effort_controllable: Boolean(efforts && efforts.length > 0),
            quota_remaining: lm.quotaRemaining,
            provider: explicitProvider,
          }),
        );
      }
    }

    const addDiscoveredAg = (rawModel, isDefault = false) => {
      const parsed = parseAntigravityModelAndEffort(rawModel);
      if (!parsed.id) return;
      const existing = modelMap.get(parsed.id);
      if (existing) {
        if (isDefault && !existing.is_default) existing.is_default = true;
        if (parsed.observedEffort && !existing.default_effort) existing.default_effort = parsed.observedEffort;
        return;
      }
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: parsed.id,
          is_default: isDefault,
          controllable: true,
          scope: "per_turn",
          efforts: parsed.efforts,
          default_effort: parsed.observedEffort || configuredEffort || (parsed.efforts ? "Medium" : null),
          effort_controllable: Boolean(parsed.efforts && parsed.efforts.length > 0),
          provider: parsed.provider,
        }),
      );
    };

    if (configuredModelRaw) {
      addDiscoveredAg(configuredModelRaw, true);
    }
    for (let i = 0; i < transcriptModels.length; i++) {
      addDiscoveredAg(
        transcriptModels[i].observedEffort
          ? `${transcriptModels[i].id}-${transcriptModels[i].observedEffort.toLowerCase()}`
          : transcriptModels[i].id,
        false,
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    if (models.length > 0 && !models.some((m) => m.is_default)) {
      models[0].is_default = true;
    }

    plugins = [
      ...sanitizeMcpServerNames(mcp.mcpServers),
      ...listSkillDirEntries(join(home, ".gemini", "config", "skills")),
    ];
    hooks = sanitizeHooksList(agHooks, (ev, val) => ev.includes("jynx") || JSON.stringify(val).includes("jynx"));
  } else if (harnessId === "codex") {
    const tomlPath = join(home, ".codex", "config.toml");
    const st = assertNotSymlink(tomlPath);
    let rawToml = "";
    if (st?.isFile()) {
      try {
        rawToml = readFileSync(tomlPath, "utf8");
      } catch {
        rawToml = "";
      }
    }
    const modelMatch = rawToml.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = rawToml.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    const rolloutInfo = scanCodexRolloutModels(home);
    const defaultModel =
      (modelMatch && isValidModelToken(modelMatch[1].trim()) ? modelMatch[1].trim() : "") ||
      rolloutInfo.models[0] ||
      "gpt-5";
    const defaultEffort = normalizeEffortDisplay(effortMatch?.[1]) || rolloutInfo.effort || "Medium";
    const codexEfforts = ["Low", "Medium", "High", "XHigh"];

    const modelMap = new Map();
    for (const mId of [defaultModel, ...rolloutInfo.models]) {
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: mId === defaultModel,
          controllable: true,
          scope: "per_turn",
          efforts: codexEfforts,
          default_effort: defaultEffort,
          effort_controllable: true,
          provider: "openai",
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    const mcpNames = [];
    for (const m of rawToml.matchAll(/^\s*\[mcp_servers\.([^\]]+)\]/gm)) {
      const name = redactSecrets(m[1].trim()).slice(0, 60);
      if (name) mcpNames.push({ id: `mcp:${name}`, name, kind: "mcp", enabled: true });
    }
    plugins = [...mcpNames, ...listSkillDirEntries(join(home, ".codex", "skills"))];
    if (/^\s*notify\s*=/m.test(rawToml)) {
      hooks.push({
        event: "notify",
        name: rawToml.includes(".jynx") ? "jynx" : "user-hook",
        enabled: true,
        source: rawToml.includes(".jynx") ? "jynx" : "user",
      });
    }
  } else if (harnessId === "grok-build") {
    const mcp = readJsonNoSymlink(join(home, ".cursor", "mcp.json")) || {};
    const cursorHooks = readJsonNoSymlink(join(home, ".cursor", "hooks.json")) || {};
    const cliCfg = readJsonNoSymlink(join(home, ".cursor", "cli-config.json")) || {};
    const cursorSettings = readJsonNoSymlink(join(home, ".cursor", "settings.json")) || {};
    const grokSettings = readJsonNoSymlink(join(home, ".grok", "settings.json")) || {};
    const configuredModel =
      (typeof cliCfg.model === "string" && cliCfg.model.trim()) ||
      (typeof cliCfg.defaultModel === "string" && cliCfg.defaultModel.trim()) ||
      (typeof cursorSettings.model === "string" && cursorSettings.model.trim()) ||
      (typeof grokSettings.model === "string" && grokSettings.model.trim()) ||
      "";
    const transcriptModels = [];
    const cursorProjectsDir = join(home, ".cursor", "projects");
    if (existsSync(cursorProjectsDir)) {
      const files = listRecentFiles(cursorProjectsDir, {
        maxDepth: 4,
        filter: (full, name) => full.includes("agent-transcripts") && (name.endsWith(".jsonl") || name.endsWith(".json")),
        limit: 12,
      });
      for (const f of files) {
        if (f.path.endsWith(".jsonl")) {
          for (const obj of readRecentJsonlObjects(f.path, 64 * 1024)) {
            const m = obj.model || obj.message?.model || obj.modelName;
            if (typeof m === "string" && isValidModelToken(m.trim())) transcriptModels.push(m.trim());
          }
        } else {
          const read = readSingleJsonBounded(f.path);
          const arr = Array.isArray(read?.data) ? read.data : Array.isArray(read?.data?.messages) ? read.data.messages : [];
          for (const item of arr) {
            const m = item?.model || item?.modelName;
            if (typeof m === "string" && isValidModelToken(m.trim())) transcriptModels.push(m.trim());
          }
          if (typeof read?.data?.model === "string" && isValidModelToken(read.data.model.trim())) {
            transcriptModels.push(read.data.model.trim());
          }
        }
      }
    }
    const modelMap = new Map();
    for (const mId of [...(configuredModel ? [configuredModel] : []), ...transcriptModels]) {
      const prov = inferProviderForModel(mId);
      const eff = defaultEffortsForModel(mId, prov);
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: configuredModel ? mId === configuredModel : modelMap.size === 0,
          controllable: true,
          scope: "per_turn",
          efforts: eff,
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = [
      ...sanitizeMcpServerNames(mcp.mcpServers),
      ...listSkillDirEntries(join(home, ".cursor", "skills")),
    ];
    hooks = sanitizeHooksList(cursorHooks.hooks, (_ev, val) => JSON.stringify(val).includes(".jynx"));
  } else if (harnessId === "gemini") {
    const settings = readJsonNoSymlink(join(home, ".gemini", "settings.json")) || {};
    const cfgModel =
      (typeof settings.model === "string" && settings.model.trim()) ||
      (typeof settings.model?.name === "string" && settings.model.name.trim()) ||
      (typeof settings.general?.model === "string" && settings.general.model.trim()) ||
      "";
    const recentModels = scanSingleJsonChatModels(join(home, ".gemini", "tmp"), {
      maxDepth: 3,
      fileFilter: (full, name) => basename(dirname(full)) === "chats" && name.startsWith("session-") && name.endsWith(".json"),
      extractor: (data) => (Array.isArray(data?.messages) ? data.messages.map((m) => m?.model).filter(Boolean) : []),
    });
    const defaultModel = isValidModelToken(cfgModel) ? cfgModel : recentModels[0]?.id || "gemini-2.5-pro";
    const modelMap = new Map();
    for (const mId of [defaultModel, ...recentModels.map((r) => r.id)]) {
      const eff = defaultEffortsForModel(mId, "gemini");
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: mId === defaultModel,
          controllable: true,
          scope: "per_turn",
          efforts: eff,
          effort_controllable: false,
          provider: "gemini",
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = [
      ...sanitizeMcpServerNames(settings.mcpServers),
      ...listSkillDirEntries(join(home, ".gemini", "skills")),
    ];
    hooks = sanitizeHooksList(settings.hooks, (_ev, val) => JSON.stringify(val).includes(".jynx"));
  } else if (harnessId === "opencode") {
    const cfg = readJsonNoSymlink(join(home, ".config", "opencode", "opencode.json")) || {};
    const msgRoot = join(home, ".local", "share", "opencode", "storage", "message");
    const discovered = [];
    if (existsSync(msgRoot)) {
      try {
        const sessionDirs = readdirSync(msgRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink());
        for (const d of sessionDirs.slice(0, 12)) {
          const items = scanSingleJsonChatModels(join(msgRoot, d.name), {
            maxDepth: 1,
            fileFilter: (_full, name) => name.endsWith(".json"),
            extractor: (m) => (typeof m?.modelID === "string" ? [{ id: m.modelID, provider: m.providerID || "" }] : []),
            limit: 12,
          });
          discovered.push(...items);
        }
      } catch {
        // Ignore unreadable opencode storage.
      }
    }
    const cfgModels = [cfg.model, cfg.small_model].filter((m) => typeof m === "string" && isValidModelToken(m.trim())).map((m) => ({ id: m.trim(), provider: "" }));
    const defaultEffort = normalizeEffortDisplay(cfg.reasoningEffort || cfg.effort);
    const modelMap = new Map();
    for (const item of [...cfgModels, ...discovered]) {
      const prov = inferProviderForModel(item.id, item.provider);
      const eff = defaultEffortsForModel(item.id, prov);
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: item.id,
          is_default: cfgModels.length > 0 ? item.id === cfgModels[0].id : modelMap.size === 0,
          controllable: true,
          scope: "per_turn",
          efforts: eff,
          default_effort: defaultEffort,
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = sanitizeMcpServerNames(cfg.mcp);
  } else if (harnessId === "vscode") {
    const codeUser = vsCodeUserDir(home, plat);
    const mcp = readJsonNoSymlink(join(codeUser, "mcp.json")) || {};
    const vscSettings = readJsonOrJsoncNoSymlink(join(codeUser, "settings.json")) || {};
    const cfgModel =
      typeof vscSettings["github.copilot.selectedCompletionModel"] === "string"
        ? vscSettings["github.copilot.selectedCompletionModel"].trim()
        : "";
    const recentModels = scanSingleJsonChatModels(join(codeUser, "workspaceStorage"), {
      maxDepth: 3,
      fileFilter: (full, name) => basename(dirname(full)) === "chatSessions" && name.endsWith(".json"),
      extractor: (data) => (Array.isArray(data?.requests) ? data.requests.map((r) => r?.modelId).filter(Boolean) : []),
    });
    const modelMap = new Map();
    for (const mId of [...(isValidModelToken(cfgModel) ? [cfgModel] : []), ...recentModels.map((r) => r.id)]) {
      const prov = inferProviderForModel(mId);
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: modelMap.size === 0,
          controllable: false,
          scope: "new_session",
          efforts: defaultEffortsForModel(mId, prov),
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = sanitizeMcpServerNames(mcp.servers);
  } else if (harnessId === "cline") {
    const clineRoot = join(vsCodeUserDir(home, plat), "globalStorage", "saoudrizwan.claude-dev");
    const mcp = readJsonNoSymlink(join(clineRoot, "settings", "cline_mcp_settings.json")) || {};
    const state = readJsonNoSymlink(join(clineRoot, "state", "globalState.json")) || {};
    const cfgEffort = normalizeEffortDisplay(state.reasoningEffort);
    const cfgModels = [
      state.actModeApiModelId,
      state.planModeApiModelId,
      state.apiModelId,
      state.anthropicApiModelId,
      state.openAiModelId,
    ]
      .filter((m) => typeof m === "string" && isValidModelToken(m.trim()))
      .map((m) => m.trim());
    const recentModels = scanSingleJsonChatModels(join(clineRoot, "tasks"), {
      maxDepth: 2,
      fileFilter: (_full, name) => name === "api_conversation_history.json",
      extractor: (data) => (Array.isArray(data) ? data.map((m) => m?.model).filter(Boolean) : []),
    });
    const modelMap = new Map();
    for (const mId of [...cfgModels, ...recentModels.map((r) => r.id)]) {
      const prov = inferProviderForModel(mId, typeof state.apiProvider === "string" ? state.apiProvider : "");
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: modelMap.size === 0,
          controllable: false,
          scope: "new_session",
          efforts: defaultEffortsForModel(mId, prov),
          default_effort: cfgEffort,
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = sanitizeMcpServerNames(mcp.mcpServers);
  } else if (harnessId === "roo") {
    const rooRoot = join(vsCodeUserDir(home, plat), "globalStorage", "rooveterinaryinc.roo-cline");
    const mcp = readJsonNoSymlink(join(rooRoot, "settings", "mcp_settings.json")) || {};
    const state = readJsonNoSymlink(join(rooRoot, "state", "globalState.json")) || {};
    const cfgEffort = normalizeEffortDisplay(state.reasoningEffort);
    const cfgModels = [state.apiModelId, state.openAiModelId, state.model]
      .filter((m) => typeof m === "string" && isValidModelToken(m.trim()))
      .map((m) => m.trim());
    const recentModels = scanSingleJsonChatModels(join(rooRoot, "tasks"), {
      maxDepth: 2,
      fileFilter: (_full, name) => name === "api_conversation_history.json",
      extractor: (data) => (Array.isArray(data) ? data.map((m) => m?.model).filter(Boolean) : []),
    });
    const modelMap = new Map();
    for (const mId of [...cfgModels, ...recentModels.map((r) => r.id)]) {
      const prov = inferProviderForModel(mId, typeof state.apiProvider === "string" ? state.apiProvider : "");
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: modelMap.size === 0,
          controllable: false,
          scope: "new_session",
          efforts: defaultEffortsForModel(mId, prov),
          default_effort: cfgEffort,
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = sanitizeMcpServerNames(mcp.mcpServers);
  } else if (harnessId === "windsurf") {
    const wsRoot = join(home, ".codeium", "windsurf");
    const mcp = readJsonNoSymlink(join(wsRoot, "mcp_config.json")) || {};
    const userSettings = readJsonNoSymlink(join(wsRoot, "user_settings.json")) || readJsonNoSymlink(join(wsRoot, "settings.json")) || {};
    const cfgModel = typeof userSettings.model === "string" ? userSettings.model.trim() : "";
    const recentModels = [];
    const cascadeDir = join(wsRoot, "cascade");
    if (existsSync(cascadeDir)) {
      const files = listRecentFiles(cascadeDir, {
        maxDepth: 2,
        filter: (_full, name) => name.endsWith(".json") || name.endsWith(".jsonl"),
        limit: 12,
      });
      for (const f of files) {
        if (f.path.endsWith(".jsonl")) {
          for (const obj of readRecentJsonlObjects(f.path, 64 * 1024)) {
            const m = obj.model || obj.modelId;
            if (typeof m === "string" && isValidModelToken(m.trim())) recentModels.push(m.trim());
          }
        } else {
          const read = readSingleJsonBounded(f.path);
          if (typeof read?.data?.model === "string" && isValidModelToken(read.data.model.trim())) {
            recentModels.push(read.data.model.trim());
          }
          const arr = Array.isArray(read?.data) ? read.data : Array.isArray(read?.data?.messages) ? read.data.messages : Array.isArray(read?.data?.turns) ? read.data.turns : [];
          for (const item of arr) {
            const m = item?.model || item?.modelId;
            if (typeof m === "string" && isValidModelToken(m.trim())) recentModels.push(m.trim());
          }
        }
      }
    }
    const modelMap = new Map();
    for (const mId of [...(isValidModelToken(cfgModel) ? [cfgModel] : []), ...recentModels]) {
      const prov = inferProviderForModel(mId);
      addUniqueModel(
        modelMap,
        buildModelEntry({
          id: mId,
          is_default: modelMap.size === 0,
          controllable: false,
          scope: "new_session",
          efforts: defaultEffortsForModel(mId, prov),
          effort_controllable: false,
          provider: prov,
        }),
      );
    }
    models = [...modelMap.values()].slice(0, 40);
    plugins = sanitizeMcpServerNames(mcp.mcpServers);
  }

  const cliVersion = readCliVersion(packageJsonPath);
  const hookVersion = detectInstalledHookVersion(home);

  const rawManifest = {
    schema_version: 1,
    harness_id: harnessId,
    display_name: displayNames[harnessId] || harnessId,
    supports_history_sync: true,
    supports_remote_launch: [
      "claude",
      "antigravity",
      "codex",
      "grok-build",
      "gemini",
      "opencode",
      "windsurf",
      "vscode",
      "cline",
      "roo",
    ].includes(harnessId),
    ...(cliVersion ? { cli_version: cliVersion } : {}),
    ...(hookVersion ? { hook_version: hookVersion } : {}),
    models,
    modes,
    projects: [...projectsMap.values()].slice(0, 25),
    plugins: plugins.slice(0, 40),
    hooks: hooks.slice(0, 32),
    automations,
    updated_at: now,
  };

  return sanitizeCapabilitiesManifest(rawManifest, home);
}

/** Recursively strips raw local paths, URL query secrets, and sensitive tokens from a capabilities manifest. */
export function sanitizeCapabilitiesManifest(manifest, home = homedir()) {
  const walk = (val, keyName = "") => {
    if (typeof val === "string") {
      if (keyName === "id" && /^[a-f0-9]{16}$/.test(val)) return val;
      return stripLocalPathsFromString(val, home);
    }
    if (Array.isArray(val)) return val.map((item) => walk(item));
    if (val && typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (k === "path" || k === "cwd" || k === "realPath" || k === "command") continue;
        out[k] = walk(v, k);
      }
      return out;
    }
    return val;
  };
  return walk(manifest);
}

function stableManifestHash(manifest) {
  const copy = { ...manifest };
  delete copy.updated_at;
  return sha256Hex(JSON.stringify(copy));
}

function formatTurnForWire(turn, e2eePublicKey) {
  const clean = redactAndWithholdSensitive(turn.text);
  const wireText = e2eePublicKey
    ? encryptBoundedForPhone(clean, e2eePublicKey, {
        initialMaxBytes: MAX_E2EE_UTF8_BYTES,
        maxEnvelopeChars: MAX_E2EE_ENVELOPE_CHARS,
      })
    : clean.slice(0, MAX_PLAINTEXT_CHARS);
  return {
    id: turn.id,
    role: turn.role,
    text: wireText,
    created_at: turn.created_at,
    source: turn.source,
  };
}

async function postHistoryBatches(conn, sessionPayload, turns, fetchImpl) {
  const endpoint = `${conn.origin}/v1/agent/sessions/history`;
  const cutoff = Date.now() - HISTORY_KEEP_MS;
  const freshTurns = turns
    .filter((t) => Number.isFinite(t.created_at) && t.created_at >= cutoff)
    .slice(-60);

  if (freshTurns.length === 0) return { ok: true, uploaded: 0 };

  let uploaded = 0;
  let batch = [];
  let batchBytes = 0;

  const flush = async () => {
    if (batch.length === 0) return true;
    const body = JSON.stringify({
      ...sessionPayload,
      turns: batch,
    });
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${conn.key}`,
        "Content-Type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return false;
    uploaded += batch.length;
    batch = [];
    batchBytes = 0;
    return true;
  };

  for (const t of freshTurns) {
    const wire = formatTurnForWire(t, conn.e2eePublicKey);
    const estBytes = Buffer.byteLength(JSON.stringify(wire), "utf8");
    if (batch.length >= MAX_TURNS_PER_BATCH || (batch.length > 0 && batchBytes + estBytes > MAX_BATCH_PAYLOAD_BYTES)) {
      const ok = await flush();
      if (!ok) return { ok: false, uploaded };
    }
    batch.push(wire);
    batchBytes += estBytes;
  }

  const ok = await flush();
  return { ok, uploaded };
}

/**
 * Syncs transcripts and capabilities for a single harness (either targeted from a hook
 * or across recent local transcripts during a sweep).
 */
export async function syncHarnessHistory({
  harness,
  sessionId = "",
  session = "",
  previousSession = "",
  cwd = "",
  transcriptPath = "",
  home = homedir(),
  plat = platform(),
  source = "hook",
  force = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
  registryDoc = undefined,
  connection = undefined,
} = {}) {
  if (!harness || !HARNESS_IDS.includes(harness)) {
    return { ok: false, reason: "unsupported_harness" };
  }

  const conn = connection !== undefined ? connection : resolveHarnessConnection(harness, { home, plat });
  if (!conn) {
    return { ok: true, skipped: "no_harness_key" };
  }
  if (conn.e2eeBlocked) {
    return { ok: true, skipped: "e2ee_key_unavailable" };
  }

  const lockPath = join(home, ".jynx", "locks", `${harness}.lock`);
  const { acquired, result } = await withFileLock(
    lockPath,
    async () => {
      const cursorDoc = readCursorFile(harness, home);
      const loadedRegistryDoc = registryDoc !== undefined ? registryDoc : readJsonNoSymlink(join(home, ".jynx", "sessions.json"));
      const collectorArgs = { home, plat, cursorDoc, registryDoc: loadedRegistryDoc, sessionId, sessionName: session, cwd, transcriptPath };

      let sessions = [];
      switch (harness) {
        case "claude":
          sessions = collectClaudeSessions(collectorArgs);
          break;
        case "antigravity":
          sessions = collectAntigravitySessions(collectorArgs);
          break;
        case "codex":
          sessions = collectCodexSessions(collectorArgs);
          break;
        case "grok-build":
          sessions = collectCursorSessions(collectorArgs);
          break;
        case "gemini":
          sessions = collectGeminiCliSessions(collectorArgs);
          break;
        case "opencode":
          sessions = collectOpenCodeSessions(collectorArgs);
          break;
        case "vscode":
          sessions = collectVsCodeSessions(collectorArgs);
          break;
        case "cline":
        case "roo":
          sessions = collectTaskHistorySessions(harness, collectorArgs);
          break;
        case "windsurf":
          sessions = collectWindsurfSessions(collectorArgs);
          break;
        default:
          sessions = [];
      }

      const discoveredCwds = [];
      if (cwd) discoveredCwds.push(cwd);
      for (const s of sessions) {
        if (s.cwd) discoveredCwds.push(s.cwd);
      }
      for (const cur of Object.values(cursorDoc.files)) {
        if (cur?.cwd) discoveredCwds.push(cur.cwd);
      }

      let cursorDirty = false;
      let totalUploaded = 0;

      for (const item of sessions) {
        const turnsWithSource = item.turns.map((t) => ({ ...t, source }));
        let uploadOk = true;
        const safeSessionName =
          conn.e2eePublicKey && item.isPromptDerivedTitle
            ? safeProjectLabel(item.cwd, home) || manifestDisplayName(harness)
            : item.sessionName;
        if (turnsWithSource.length > 0) {
          const mergedMeta = {
            ...(item.meta || {}),
            ...(harness ? { harness } : {}),
          };
          const payload = {
            session: safeSessionName.slice(0, 40),
            ...(item.externalId ? { external_id: item.externalId } : {}),
            ...(previousSession && previousSession !== safeSessionName ? { previous_session: previousSession.slice(0, 40) } : {}),
            ...(Object.keys(mergedMeta).length > 0 ? { meta: sanitizeCapabilitiesManifest(mergedMeta, home) } : {}),
          };
          const res = await postHistoryBatches(conn, payload, turnsWithSource, fetchImpl);
          uploadOk = res.ok;
          totalUploaded += res.uploaded;
        }
        if (uploadOk) {
          const prevFile = cursorDoc.files[item.filePath];
          const sameFile =
            prevFile &&
            prevFile.dev === item.cursor?.dev &&
            prevFile.ino === item.cursor?.ino &&
            Number(item.cursor?.size || 0) >= Number(prevFile.byteOffset || 0);
          const nextCursor = {
            ...item.cursor,
            ...(sameFile && Number.isFinite(item.cursor?.byteOffset)
              ? { byteOffset: Math.max(Number(prevFile.byteOffset || 0), Number(item.cursor.byteOffset || 0)) }
              : {}),
          };
          if (item.turns.length > 0) {
            nextCursor.lastTurnId = item.turns[item.turns.length - 1].id;
          }
          cursorDoc.files[item.filePath] = nextCursor;
          cursorDirty = true;
        }
      }

      // Prune stale cursor file entries (> 14 days old or missing)
      const now = Date.now();
      for (const [fPath, cur] of Object.entries(cursorDoc.files)) {
        if (now - Number(cur?.mtimeMs || 0) > HISTORY_KEEP_MS * 2 && !existsSync(fPath)) {
          delete cursorDoc.files[fPath];
          cursorDirty = true;
        }
      }

      // Capabilities discovery + 24h heartbeat cache (background sweeps throttle re-scans when idle)
      const capHeartbeatStale = now - Number(cursorDoc.last_capabilities_at || 0) >= CAPABILITY_HEARTBEAT_MS;
      const capScanCooldownActive =
        source === "sweep" &&
        !force &&
        totalUploaded === 0 &&
        Boolean(cursorDoc.last_capabilities_hash) &&
        !capHeartbeatStale &&
        now - Number(cursorDoc.last_capabilities_scan_at || 0) < CAPABILITY_SCAN_COOLDOWN_MS;
      let capabilitiesUpdated = false;
      if (!capScanCooldownActive) {
        const liveAntigravityModels =
          harness === "antigravity"
            ? await discoverLiveAntigravityModels({ env, fetchImpl, home }).catch(() => null)
            : null;
        const manifest = discoverHarnessCapabilities(harness, {
          home,
          plat,
          discoveredCwds,
          now,
          liveAntigravityModels,
        });
        const capHash = stableManifestHash(manifest);
        if (source === "sweep" && now - Number(cursorDoc.last_capabilities_scan_at || 0) >= CAPABILITY_SCAN_COOLDOWN_MS) {
          cursorDoc.last_capabilities_scan_at = now;
          cursorDirty = true;
        }
        if (force || capHash !== cursorDoc.last_capabilities_hash || capHeartbeatStale) {
          try {
            const res = await fetchImpl(`${conn.origin}/v1/agent/capabilities`, {
              method: "PUT",
              headers: {
                Authorization: `Bearer ${conn.key}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(manifest),
              signal: AbortSignal.timeout(6_000),
            });
            if (res.ok) {
              cursorDoc.last_capabilities_hash = capHash;
              cursorDoc.last_capabilities_at = now;
              cursorDoc.last_capabilities_scan_at = now;
              cursorDirty = true;
              capabilitiesUpdated = true;
            }
          } catch {
            // Non-fatal; retry on next sweep.
          }
        }
      }

      if (cursorDirty || totalUploaded > 0) {
        cursorDoc.last_synced_at = now;
        writeCursorFile(harness, cursorDoc, home);
      }

      return {
        ok: true,
        harness,
        sessionsScanned: sessions.length,
        turnsUploaded: totalUploaded,
        capabilitiesUpdated,
      };
    },
    { ttlMs: HOOK_LOCK_TTL_MS, waitMs: 1500, pollMs: 25 },
  );

  if (!acquired) {
    return { ok: true, skipped: "harness_locked" };
  }
  return result;
}

/**
 * Lease-guarded sweep across all installed/configured local harnesses.
 * Protected by ~/.jynx/sweep.lock (40s TTL) so MacApp, Sidecar, Bridge, and hooks never duplicate work.
 */
export async function runHistorySyncSweep({
  home = homedir(),
  plat = platform(),
  harnesses = HARNESS_IDS,
  force = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
  registryDoc = undefined,
} = {}) {
  const lockPath = join(home, ".jynx", "sweep.lock");
  const { acquired, result } = await withFileLock(
    lockPath,
    async () => {
      const registryDoc = readJsonNoSymlink(join(home, ".jynx", "sessions.json"));
      const targets = [];
      for (const harness of harnesses) {
        const conn = resolveHarnessConnection(harness, { home, plat });
        if (!conn || conn.e2eeBlocked) continue;
        targets.push({ harness, conn });
      }
      const results = await Promise.all(
        targets.map(async ({ harness, conn }) => {
          try {
            return await syncHarnessHistory({
              harness,
              home,
              plat,
              source: "sweep",
              force,
              env,
              fetchImpl,
              registryDoc,
              connection: conn,
            });
          } catch (err) {
            return { ok: false, harness, error: err?.message || String(err) };
          }
        }),
      );
      try {
        atomicWriteJsonSync(join(home, ".jynx", "sweep-lease.json"), { lastSweepAt: Date.now(), pid: process.pid }, 0o600);
      } catch {
        // Non-fatal.
      }
      return { ok: true, results };
    },
    { ttlMs: SWEEP_LOCK_TTL_MS, waitMs: 0 },
  );

  if (!acquired) {
    return { ok: true, skipped: "sweep_locked" };
  }
  return result;
}

export function parseSyncArgs(argv) {
  const opts = {
    sweep: false,
    force: false,
    harness: "",
    sessionId: "",
    session: "",
    previousSession: "",
    cwd: "",
    transcriptPath: "",
    home: homedir(),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sweep") opts.sweep = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--harness" && argv[i + 1]) opts.harness = argv[++i];
    else if (a.startsWith("--harness=")) opts.harness = a.slice(10);
    else if (a === "--session-id" && argv[i + 1]) opts.sessionId = argv[++i];
    else if (a.startsWith("--session-id=")) opts.sessionId = a.slice(13);
    else if (a === "--session" && argv[i + 1]) opts.session = argv[++i];
    else if (a.startsWith("--session=")) opts.session = a.slice(10);
    else if (a === "--previous-session" && argv[i + 1]) opts.previousSession = argv[++i];
    else if (a.startsWith("--previous-session=")) opts.previousSession = a.slice(19);
    else if (a === "--cwd" && argv[i + 1]) opts.cwd = argv[++i];
    else if (a.startsWith("--cwd=")) opts.cwd = a.slice(6);
    else if (a === "--transcript-path" && argv[i + 1]) opts.transcriptPath = argv[++i];
    else if (a.startsWith("--transcript-path=")) opts.transcriptPath = a.slice(18);
    else if (a === "--home" && argv[i + 1]) opts.home = argv[++i];
    else if (a.startsWith("--home=")) opts.home = a.slice(7);
  }
  return opts;
}

async function main() {
  const opts = parseSyncArgs(process.argv.slice(2));
  if (opts.sweep) {
    await runHistorySyncSweep({ home: opts.home, force: opts.force });
    return;
  }
  if (opts.harness) {
    await syncHarnessHistory({
      harness: opts.harness,
      sessionId: opts.sessionId,
      session: opts.session,
      previousSession: opts.previousSession,
      cwd: opts.cwd,
      transcriptPath: opts.transcriptPath,
      home: opts.home,
      source: "hook",
      force: opts.force,
    });
  }
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  main().catch(() => {
    process.exitCode = 0;
  });
}
