import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { INLINE_SENSITIVE_PATH_RE } from "./paths.mjs";

export const E2EE_ENVELOPE_PREFIX = "JYNX_E2EE_V1:";
export const E2EE_KEY_MISMATCH_MARKER = "[Encrypted message: key mismatch]";

export const SECRET_PATTERNS = [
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
  [/(\b(?:Cookie|Set-Cookie|x-api-key|x-antigravity-csrf-token|x-auth-token)["']?\s*:\s*["'])(?!\[REDACTED:)([^"'\r\n]{4,})(["'])/gi, "$1[REDACTED:HEADER_SECRET]$3"],
  [/(\b(?:Cookie|Set-Cookie|x-api-key|x-antigravity-csrf-token|x-auth-token)["']?\s*:\s*)(?!\[REDACTED:|["'\s])([^\r\n]{4,})/gi, "$1[REDACTED:HEADER_SECRET]"],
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

/** Scrubs API keys, tokens, private keys, and credentials before anything leaves the machine. */
export function redactSecrets(value) {
  let out = String(value ?? "");
  if (!out) return out;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Withholds sensitive paths (all harness config dirs, ~/.ssh, .env, keys) and scrubs all secrets. */
export function redactAndWithholdSensitive(value) {
  let out = String(value ?? "");
  if (!out) return out;
  out = out.replace(INLINE_SENSITIVE_PATH_RE, "[REDACTED:SENSITIVE_PATH]");
  return redactSecrets(out);
}

/** True when a string contains a Jynx E2EE envelope or key-mismatch marker. */
export function isEncryptedEnvelope(rawText) {
  const s = String(rawText || "");
  return s.includes(E2EE_ENVELOPE_PREFIX) || s.includes(E2EE_KEY_MISMATCH_MARKER);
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

/**
 * Zero-knowledge E2EE encryption for Jynx iOS Vault using X25519 + HKDF-SHA256 + AES-256-GCM.
 * Produces `JYNX_E2EE_V1:<base64-json>`.
 */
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
  return `${E2EE_ENVELOPE_PREFIX}${Buffer.from(envelope, "utf8").toString("base64")}`;
}

/**
 * Encrypts plaintext with a strict UTF-8 byte budget and shrink-and-reencrypt loop
 * so the resulting envelope is guaranteed <= maxEnvelopeChars. NEVER downgrades to plaintext.
 */
export function encryptBoundedForPhone(
  plaintext,
  recipientPublicKeyBase64,
  { initialMaxBytes = 2100, maxEnvelopeChars = 4000, minBytes = 48 } = {},
) {
  let budget = Math.max(minBytes, initialMaxBytes);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = truncateUtf8Bytes(plaintext, budget);
    const sealed = encryptForPhone(candidate, recipientPublicKeyBase64);
    if (sealed.length <= maxEnvelopeChars) return sealed;
    if (budget <= minBytes) break;
    budget = Math.max(minBytes, Math.floor(budget * 0.72));
  }
  return encryptForPhone("", recipientPublicKeyBase64);
}

/**
 * Decrypts a `JYNX_E2EE_V1:<base64-json>` envelope locally using the recipient's X25519 private key
 * (raw 32-byte base64, PKCS8 PEM, or KeyObject). Returns plaintext on success, or null on failure.
 */
export function decryptFromPhone(sealed, recipientPrivateKey) {
  const raw = String(sealed ?? "");
  if (!raw.startsWith(E2EE_ENVELOPE_PREFIX)) return raw;
  if (!recipientPrivateKey) return null;
  try {
    let privateKeyObj = recipientPrivateKey;
    if (typeof recipientPrivateKey === "string") {
      const trimmed = recipientPrivateKey.trim();
      if (!trimmed) return null;
      if (trimmed.includes("BEGIN PRIVATE KEY")) {
        privateKeyObj = createPrivateKey(trimmed);
      } else {
        const privRaw = Buffer.from(trimmed, "base64");
        if (privRaw.length !== 32) return null;
        const pkcs8Prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
        privateKeyObj = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, privRaw]), format: "der", type: "pkcs8" });
      }
    }
    const env = JSON.parse(Buffer.from(raw.slice(E2EE_ENVELOPE_PREFIX.length), "base64").toString("utf8"));
    if (!env || typeof env.epk !== "string" || typeof env.nonce !== "string" || typeof env.ct !== "string") return null;
    const epkRaw = Buffer.from(env.epk, "base64");
    const nonce = Buffer.from(env.nonce, "base64");
    const ctAndTag = Buffer.from(env.ct, "base64");
    if (epkRaw.length !== 32 || nonce.length !== 12 || ctAndTag.length < 16) return null;
    const spkiPrefix = Buffer.from("302a300506032b656e032100", "hex");
    const ephPub = createPublicKey({ key: Buffer.concat([spkiPrefix, epkRaw]), format: "der", type: "spki" });
    const shared = diffieHellman({ privateKey: privateKeyObj, publicKey: ephPub });
    const symKey = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("jynx-e2ee-v1", "utf8"), 32));
    const decipher = createDecipheriv("aes-256-gcm", symKey, nonce);
    decipher.setAuthTag(ctAndTag.subarray(ctAndTag.length - 16));
    return Buffer.concat([decipher.update(ctAndTag.subarray(0, ctAndTag.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export const CONTROL_TOKEN_RE = /^[a-zA-Z0-9._:/@\[\]-]{1,80}$/;
export const EFFORT_TOKEN_RE = /^[a-zA-Z0-9._-]{1,32}$/;
export const CONTROL_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Strict whitelist of allowed keys inside `control_meta` (mirrors server/src/index.ts). */
export const CONTROL_META_KEYS = new Set(["model", "effort", "mode_values", "project_id", "plugin", "command"]);

export const UNSAFE_REMOTE_MODE_KEYS = new Set([
  "sandbox_mode",
  "sandbox",
  "permission_mode",
  "approval_policy",
  "auto_approve",
  "dangerously_skip_permissions",
  "bypass_permissions",
]);

export const SAFE_PERMISSION_VALUES = new Set([
  "request_review",
  "turbo",
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "on-request",
  "full-auto",
  "read-only",
  "auto_edit",
]);

/** Strictly validates `control_meta.effort` (`^[a-zA-Z0-9._-]{1,32}$`, rejecting leading `-` and `..`). */
export function isValidEffortToken(value) {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !trimmed.includes("..") && EFFORT_TOKEN_RE.test(trimmed);
}

export function opaqueProjectHash(dirPath) {
  try {
    return createHash("sha256").update(realpathSync(dirPath)).digest("hex").slice(0, 16);
  } catch {
    return createHash("sha256").update(resolve(dirPath)).digest("hex").slice(0, 16);
  }
}

/**
 * Strictly validates remote `control_meta` against allowlist regexes, unsafe mode key blocks,
 * optional registered capabilities, and explicitly user-approved projects ONLY.
 */
export function validateControlMeta(
  rawMeta,
  { approvedProjects = [], capabilities = null, resolveSkillFile = null } = {},
) {
  if (rawMeta === undefined || rawMeta === null || rawMeta === "") {
    return { ok: true, value: null };
  }
  let meta = rawMeta;
  if (typeof meta === "string") {
    if (meta.length > 4096) return { ok: false, reason: "control_meta_too_large" };
    try {
      meta = JSON.parse(meta);
    } catch {
      return { ok: false, reason: "invalid_control_meta_json" };
    }
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return { ok: false, reason: "invalid_control_meta" };
  }
  for (const key of Object.keys(meta)) {
    if (key === "project" && meta.project_id) continue;
    if (!CONTROL_META_KEYS.has(key)) {
      return { ok: false, reason: "unknown_control_meta_key" };
    }
  }

  const out = {};
  for (const field of ["model", "plugin", "command"]) {
    if (meta[field] !== undefined && meta[field] !== null && meta[field] !== "") {
      const val = String(meta[field]).trim();
      if (val.startsWith("-") || val.includes("..") || !CONTROL_TOKEN_RE.test(val)) {
        return { ok: false, reason: `invalid_${field}` };
      }
      if (field === "model" && Array.isArray(capabilities?.models)) {
        const allowed = capabilities.models.some((m) => m && m.id === val && m.controllable === true);
        if (!allowed) return { ok: false, reason: "model_not_controllable" };
      }
      if (field === "plugin" && Array.isArray(capabilities?.plugins)) {
        const allowed =
          capabilities.plugins.some((p) => p && (p.id === val || p.name === val)) ||
          (val.startsWith("skill:") && typeof resolveSkillFile === "function" && Boolean(resolveSkillFile(val)));
        if (!allowed) return { ok: false, reason: "plugin_not_registered" };
      }
      out[field] = val;
    }
  }

  if (meta.effort !== undefined && meta.effort !== null && meta.effort !== "") {
    const eff = String(meta.effort).trim();
    if (!isValidEffortToken(eff)) {
      return { ok: false, reason: "invalid_effort" };
    }
    if (out.model && Array.isArray(capabilities?.models)) {
      const matched = capabilities.models.find((m) => m && m.id === out.model);
      if (matched) {
        if (matched.effort_controllable === false) {
          return { ok: false, reason: "effort_not_controllable" };
        }
        if (Array.isArray(matched.efforts) && matched.efforts.length > 0) {
          const allowedEff = matched.efforts.some((e) => typeof e === "string" && e.toLowerCase() === eff.toLowerCase());
          if (!allowedEff) return { ok: false, reason: "effort_not_supported" };
        }
      }
    }
    out.effort = eff;
  }

  if (meta.project_id !== undefined && meta.project_id !== null && meta.project_id !== "") {
    const pid = String(meta.project_id).trim();
    if (!CONTROL_PROJECT_ID_RE.test(pid)) {
      return { ok: false, reason: "invalid_project_id" };
    }
    const match = (Array.isArray(approvedProjects) ? approvedProjects : []).find(
      (p) => p && typeof p.path === "string" && (p.id === pid || opaqueProjectHash(p.path) === pid),
    );
    if (!match || !existsSync(match.path)) {
      return { ok: false, reason: "unapproved_project" };
    }
    try {
      const real = realpathSync(match.path);
      out.project = { ...match, id: pid, name: String(match.name || "").trim(), path: real };
      out.project_id = pid;
    } catch {
      return { ok: false, reason: "unapproved_project" };
    }
  }

  if (meta.mode_values !== undefined && meta.mode_values !== null) {
    if (typeof meta.mode_values !== "object" || Array.isArray(meta.mode_values)) {
      return { ok: false, reason: "invalid_mode_values" };
    }
    const safeModes = {};
    for (const [k, v] of Object.entries(meta.mode_values).slice(0, 20)) {
      if (!/^[a-zA-Z0-9._-]{1,60}$/.test(k)) return { ok: false, reason: "invalid_mode_key" };
      if (UNSAFE_REMOTE_MODE_KEYS.has(k.toLowerCase())) {
        return { ok: false, reason: "unsafe_mode_override" };
      }
      if (k.toLowerCase() === "permissions") {
        if (typeof v !== "string" || !SAFE_PERMISSION_VALUES.has(v.trim())) {
          return { ok: false, reason: "unsafe_mode_override" };
        }
        safeModes[k] = v.trim();
        continue;
      }
      if (typeof v === "boolean") {
        safeModes[k] = v;
      } else if (typeof v === "string") {
        const sv = v.trim();
        if (sv.startsWith("-") || !CONTROL_TOKEN_RE.test(sv)) {
          return { ok: false, reason: "invalid_mode_value" };
        }
        safeModes[k] = sv;
      } else {
        return { ok: false, reason: "invalid_mode_value" };
      }
    }
    if (Object.keys(safeModes).length > 0) out.mode_values = safeModes;
  }

  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

export const RATE_LIMIT_PATTERN =
  /\b(usage limit|usage_limit_reached|5[- ]hour (?:limit|cap)|weekly (?:limit|cap)|rate limit(?:ed)?|rate_limit_error|too many requests|http\s*429|status\s*429|error\s*429|\b429\b|quota exceeded|resource_exhausted|credit balance|spending limit|monthly limit|budget exceeded|hit your limit|limit reached|insufficient_quota)\b/i;

export const OVERLOADED_PATTERN =
  /\b(overloaded_error|temporarily overloaded|provider is overloaded|overloaded|http\s*529|status\s*529|error\s*529|\b529\b|http\s*503|status\s*503|error\s*503|\b503\b|service unavailable|temporarily unavailable)\b/i;

export const AUTH_ERROR_PATTERN =
  /\b(http\s*401|status\s*401|error\s*401|\b401\b|http\s*403|status\s*403|error\s*403|\b403\b|authentication_error|invalid_api_key|invalid api key|expired api key|oauth token expired|unauthorized|not logged in|api key (?:is )?(?:invalid|revoked|expired))\b/i;

/**
 * Classifies a tool or API failure message into structured failover categories:
 * `auth_error` (never failover), `overloaded` (529/503), `rate_limit` (429/quota/caps), or `other`.
 */
export function classifyFailure(message, stdout = "", exitCode = null) {
  const combined = [String(message ?? ""), String(stdout ?? "")].filter(Boolean).join("\n").trim();
  if (!combined) {
    return { category: "other", retryable: false, failoverEligible: false, matched: false, exitCode };
  }
  if (AUTH_ERROR_PATTERN.test(combined)) {
    return { category: "auth_error", retryable: false, failoverEligible: false, matched: true, exitCode };
  }
  if (OVERLOADED_PATTERN.test(combined)) {
    return { category: "overloaded", retryable: true, failoverEligible: true, matched: true, exitCode };
  }
  if (RATE_LIMIT_PATTERN.test(combined)) {
    return { category: "rate_limit", retryable: true, failoverEligible: true, matched: true, exitCode };
  }
  return { category: "other", retryable: false, failoverEligible: false, matched: false, exitCode };
}
