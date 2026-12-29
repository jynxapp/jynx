import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalHarnessId, normalizeHarnessId, STATE_FILES_SPEC } from "../harnesses/registry.mjs";
import { deletedSessionsPath, sessionsRegistryPath, stateDir } from "./paths.mjs";

const DELETED_RETENTION_MS = (STATE_FILES_SPEC.deletedSessions?.retentionDays || 7) * 24 * 60 * 60 * 1000;
const DELETED_MAX_ENTRIES = STATE_FILES_SPEC.deletedSessions?.maxEntries || 200;
const SESSIONS_LOCK_TTL_MS = 5_000;
const SESSIONS_MAX_TITLE_LENGTH = STATE_FILES_SPEC.sessionsRegistry?.maxTitleLength || 120;

export function isSymbolicLinkPath(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export function assertNotSymlink(targetPath) {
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

/** Reads a JSON file safely, refusing symlinks. Returns null on missing or invalid JSON. */
export function readJsonNoSymlink(filePath) {
  try {
    const st = assertNotSymlink(filePath);
    if (!st || !st.isFile()) return null;
    const raw = readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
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

export function sleepSyncMs(ms) {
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
export function acquireFileLock(lockPath, { ttlMs = 40_000, waitMs = 0, pollMs = 20 } = {}) {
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
        const deadOwner =
          Number.isInteger(lockPid) && lockPid > 0 && !isPidAlive(lockPid) && Date.now() - cur.mtimeMs > 500;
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

/**
 * Shared locked atomic read-modify-write helper for `~/.jynx/sessions.json`.
 * Enforces maxTitleLength (120) on written session names and supports `skipIfUnchanged` to avoid unnecessary rewrites.
 */
export function updateSessionsRegistry(
  home = homedir(),
  mutator,
  { dir = null, skipIfUnchanged = false, maxTitleLength = SESSIONS_MAX_TITLE_LENGTH } = {},
) {
  const jynxDir = dir || join(home, ".jynx");
  const regPath = sessionsRegistryPath(jynxDir);
  const lockPath = join(jynxDir, STATE_FILES_SPEC.sessionsRegistry?.lockFilename || "sessions.lock");

  const runUpdate = () => {
    let doc = { version: 1, sessions: {} };
    let hasExisting = false;
    try {
      const st = assertNotSymlink(regPath);
      if (st?.isFile()) {
        hasExisting = true;
        const parsed = JSON.parse(readFileSync(regPath, "utf8"));
        if (parsed && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)) {
          doc = { version: parsed.version || 1, sessions: { ...parsed.sessions } };
        }
      }
    } catch {
      doc = { version: 1, sessions: {} };
    }
    const beforeSerialized = skipIfUnchanged && hasExisting ? JSON.stringify(doc) : null;
    const next = mutator(doc) || doc;
    if (next && typeof next.sessions === "object" && !Array.isArray(next.sessions)) {
      for (const entry of Object.values(next.sessions)) {
        if (entry && typeof entry.name === "string" && entry.name.length > maxTitleLength) {
          entry.name = entry.name.slice(0, maxTitleLength);
        }
      }
    }
    if (beforeSerialized !== null && JSON.stringify(next) === beforeSerialized) {
      return next;
    }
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

function normalizeDeletedEntryKey(rawKey) {
  const s = String(rawKey || "").trim();
  const colonIdx = s.indexOf(":");
  if (colonIdx <= 0) return s;
  const prefix = s.slice(0, colonIdx).trim();
  const rest = s.slice(colonIdx + 1);
  if (!rest) return "";
  if (prefix.toLowerCase() === "any") return `any:${rest}`;
  const canonical = canonicalHarnessId(prefix) || normalizeHarnessId(prefix);
  return `${canonical}:${rest}`;
}

/**
 * Pure parser for `deleted-sessions.json` supporting:
 *   - v2 canonical `{ version: 2, deleted: { "<harness>:<id>": ms } }`
 *   - legacy CLI v1 `{ version: 1, deleted: { ... } }`
 *   - legacy MacApp v1 `{ version: 1, ids: { ... }, names: { ... } }`
 *   - mixed transition documents (merging `deleted` + `ids`, keeping newest timestamp, normalizing aliases like `cursor:` -> `grok-build:`).
 */
export function parseDeletedSessionsDocument(doc) {
  const deletedByKey = {};
  const legacyDeletedNames = {};
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { version: 2, deleted: deletedByKey, legacyDeletedNames };
  }

  const mergeMap = (src, target) => {
    if (!src || typeof src !== "object" || Array.isArray(src)) return;
    for (const [rawKey, rawTs] of Object.entries(src)) {
      const ts = Number(rawTs);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const key = normalizeDeletedEntryKey(rawKey);
      if (!key) continue;
      if (target[key] === undefined || ts > target[key]) {
        target[key] = ts;
      }
    }
  };

  // Canonical `deleted` + legacy MacApp `ids`
  mergeMap(doc.deleted, deletedByKey);
  mergeMap(doc.ids, deletedByKey);
  // Legacy MacApp `names`
  mergeMap(doc.names, legacyDeletedNames);

  return { version: 2, deleted: deletedByKey, legacyDeletedNames };
}

function resolveStateDirArg(homeOrDir, isDir) {
  if (isDir) return homeOrDir;
  return homeOrDir ? join(homeOrDir, ".jynx") : stateDir();
}

/** Reads `deleted-sessions.json` (v2 canonical + legacy v1 CLI/MacApp compatibility). */
export function readDeletedSessions(homeOrDir = homedir(), { isDir = false } = {}) {
  const dir = resolveStateDirArg(homeOrDir, isDir);
  const parsed = readJsonNoSymlink(deletedSessionsPath(dir));
  return parseDeletedSessionsDocument(parsed);
}

/** Atomically records a deleted session tombstone in v2 `{ version: 2, deleted: { ... } }` format. */
export function recordDeletedSession(tool, id, homeOrDir = homedir(), now = Date.now(), { isDir = false } = {}) {
  const cleanTool = canonicalHarnessId(tool) || normalizeHarnessId(tool);
  const cleanId = String(id || "").trim();
  if (!cleanTool || !cleanId) return null;
  const dir = resolveStateDirArg(homeOrDir, isDir);
  const filePath = deletedSessionsPath(dir);
  const lockPath = join(dir, "deleted-sessions.lock");

  const run = () => {
    const parsed = parseDeletedSessionsDocument(readJsonNoSymlink(filePath));
    const nextDeleted = { ...parsed.deleted, [`${cleanTool}:${cleanId}`]: now };
    const cutoff = now - DELETED_RETENTION_MS;
    const pruned = Object.fromEntries(
      Object.entries(nextDeleted)
        .filter(([, ts]) => Number(ts) >= cutoff)
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, DELETED_MAX_ENTRIES),
    );
    const outDoc = { version: 2, deleted: pruned };
    atomicWriteJsonSync(filePath, outDoc, 0o600);
    return outDoc;
  };

  const { acquired, result } = withFileLockSync(lockPath, run, { ttlMs: 5_000, waitMs: 1_000, pollMs: 15 });
  return acquired ? result : null;
}

/** Clears a session tombstone from `deleted-sessions.json` and writes canonical v2 format. */
export function clearDeletedSession(tool, id, homeOrDir = homedir(), { isDir = false } = {}) {
  const cleanTool = canonicalHarnessId(tool) || normalizeHarnessId(tool);
  const cleanId = String(id || "").trim();
  if (!cleanTool || !cleanId) return false;
  const dir = resolveStateDirArg(homeOrDir, isDir);
  const filePath = deletedSessionsPath(dir);
  if (!existsSync(filePath)) return false;
  const lockPath = join(dir, "deleted-sessions.lock");

  const run = () => {
    const parsed = parseDeletedSessionsDocument(readJsonNoSymlink(filePath));
    const key = `${cleanTool}:${cleanId}`;
    if (!(key in parsed.deleted)) return false;
    delete parsed.deleted[key];
    atomicWriteJsonSync(filePath, { version: 2, deleted: parsed.deleted }, 0o600);
    return true;
  };

  const { acquired, result } = withFileLockSync(lockPath, run, { ttlMs: 5_000, waitMs: 1_000, pollMs: 15 });
  return acquired ? Boolean(result) : false;
}

/** True when a session has an active (non-expired) deletion tombstone in `deleted-sessions.json`. */
export function isSessionDeleted(tool, id, homeOrDir = homedir(), now = Date.now(), { isDir = false } = {}) {
  const cleanTool = canonicalHarnessId(tool) || normalizeHarnessId(tool);
  const cleanId = String(id || "").trim();
  if (!cleanTool || !cleanId) return false;
  const parsed = readDeletedSessions(homeOrDir, { isDir });
  const ts = Number(parsed.deleted[`${cleanTool}:${cleanId}`] ?? 0);
  return ts > 0 && now - ts < DELETED_RETENTION_MS;
}

/**
 * Stages `harnesses.json`, `core/*.mjs`, and `harnesses/*.mjs` alongside a staged CLI script
 * directory (`~/.jynx/`, `~/.jynx/bridge/`, or Antigravity sidecar) so installed scripts run
 * standalone without depending on the ephemeral `npx` cache.
 */
export function stageCoreModules(targetDir, sourceDir) {
  const staged = [];
  ensurePrivateDir(targetDir);

  const specSrc = join(sourceDir, "harnesses.json");
  if (existsSync(specSrc)) {
    const specDest = join(targetDir, "harnesses.json");
    atomicWriteFileSync(specDest, readFileSync(specSrc), 0o644);
    staged.push(specDest);
  }

  for (const sub of ["core", "harnesses"]) {
    const srcSubDir = join(sourceDir, sub);
    if (!existsSync(srcSubDir)) continue;
    const destSubDir = join(targetDir, sub);
    mkdirSync(destSubDir, { recursive: true, mode: 0o700 });
    for (const ent of readdirSync(srcSubDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".mjs")) continue;
      const srcFile = join(srcSubDir, ent.name);
      const destFile = join(destSubDir, ent.name);
      try {
        atomicWriteFileSync(destFile, readFileSync(srcFile), 0o644);
      } catch {
        copyFileSync(srcFile, destFile);
      }
      staged.push(destFile);
    }
  }

  return staged;
}
