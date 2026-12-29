import { readFileSync } from "node:fs";
import { platform } from "node:os";

const SPEC_URL = new URL("../harnesses.json", import.meta.url);
export const HARNESS_SPEC = Object.freeze(JSON.parse(readFileSync(SPEC_URL, "utf8")));

export const HARNESSES = Object.freeze(HARNESS_SPEC.harnesses || []);
export const GENERIC_MCP = Object.freeze(HARNESS_SPEC.genericMcp);
export const COMPANIONS_SPEC = Object.freeze(HARNESS_SPEC.companions || {});
export const STATE_FILES_SPEC = Object.freeze(HARNESS_SPEC.stateFiles || {});
export const FALLBACK_POLICY = Object.freeze(HARNESS_SPEC.fallbackPolicy || {});
export const MCP_TOOLS = Object.freeze(HARNESS_SPEC.mcpTools || []);

export const HARNESS_IDS = Object.freeze(HARNESSES.map((h) => h.id));
export const LOCAL_HISTORY_HARNESS_IDS = Object.freeze(
  HARNESSES.filter((h) => h.capabilities?.hasLocalHistorySync).map((h) => h.id),
);
export const HEADLESS_HARNESS_IDS = Object.freeze(
  HARNESSES.filter((h) => h.capabilities?.supportsHeadless).map((h) => h.id),
);
export const NATIVE_HOOK_HARNESS_IDS = Object.freeze(
  HARNESSES.filter((h) => h.capabilities?.hasNativeHooks).map((h) => h.id),
);

const HARNESS_BY_ID = new Map(HARNESSES.map((h) => [h.id, h]));

function collapseKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}

const ALIAS_TO_CANONICAL = new Map();
for (const h of HARNESSES) {
  const candidates = [h.id, h.displayName, h.shortName, ...(h.aliases || [])];
  for (const c of candidates) {
    const trimmed = String(c || "").trim().toLowerCase();
    if (trimmed) ALIAS_TO_CANONICAL.set(trimmed, h.id);
    const collapsed = collapseKey(c);
    if (collapsed) ALIAS_TO_CANONICAL.set(collapsed, h.id);
  }
}

const GENERIC_ALIASES = new Set();
for (const c of [GENERIC_MCP.id, GENERIC_MCP.displayName, GENERIC_MCP.shortName, ...(GENERIC_MCP.aliases || [])]) {
  const trimmed = String(c || "").trim().toLowerCase();
  if (trimmed) GENERIC_ALIASES.add(trimmed);
  const collapsed = collapseKey(c);
  if (collapsed) GENERIC_ALIASES.add(collapsed);
}

/**
 * Resolves any known harness alias to its canonical harness ID (one of the 11 known harnesses),
 * or returns `null` if unknown, generic-mcp, or empty.
 */
export function canonicalHarnessId(raw) {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed) return null;
  return ALIAS_TO_CANONICAL.get(trimmed) ?? ALIAS_TO_CANONICAL.get(collapseKey(trimmed)) ?? null;
}

/**
 * Resolves a raw harness identifier to a canonical harness ID, `"generic-mcp"` for unknown/generic
 * non-empty identifiers, or `null` when empty.
 */
export function resolveHarnessId(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  return canonicalHarnessId(trimmed) ?? GENERIC_MCP.id;
}

/**
 * Normalizes a harness identifier or alias to its canonical ID (`cursor` -> `grok-build`,
 * `claude-code` -> `claude`, `agy` -> `antigravity`, `copilot` -> `vscode`, etc.).
 * Preserves unknown custom slugs unless `fallbackToGeneric: true` is passed.
 */
export function normalizeHarnessId(raw, { fallbackToGeneric = false } = {}) {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  if (!trimmed) return "";
  const canonical = canonicalHarnessId(trimmed);
  if (canonical) return canonical;
  if (GENERIC_ALIASES.has(trimmed) || GENERIC_ALIASES.has(collapseKey(trimmed))) {
    return GENERIC_MCP.id;
  }
  return fallbackToGeneric ? GENERIC_MCP.id : trimmed;
}

/** Returns the harness spec object for a canonical ID/alias, or `GENERIC_MCP` when requested. */
export function getHarness(id, { fallbackToGeneric = false } = {}) {
  const trimmed = String(id ?? "").trim();
  if (!trimmed) return null;
  const canonical = canonicalHarnessId(trimmed);
  if (canonical) return HARNESS_BY_ID.get(canonical) ?? null;
  const lower = trimmed.toLowerCase();
  if (GENERIC_ALIASES.has(lower) || GENERIC_ALIASES.has(collapseKey(lower)) || fallbackToGeneric) {
    return GENERIC_MCP;
  }
  return null;
}

/** Returns the canonical display name for any harness ID/alias, `"MCP Agent"` for unknown/generic, or `null` for empty. */
export function getHarnessDisplayName(id) {
  const resolved = resolveHarnessId(id);
  if (!resolved) return null;
  if (resolved === GENERIC_MCP.id) return GENERIC_MCP.displayName;
  return HARNESS_BY_ID.get(resolved)?.displayName ?? GENERIC_MCP.displayName;
}

/** Returns the short display name for any harness ID/alias. */
export function getHarnessShortName(id) {
  const resolved = resolveHarnessId(id);
  if (!resolved) return null;
  if (resolved === GENERIC_MCP.id) return GENERIC_MCP.shortName;
  return HARNESS_BY_ID.get(resolved)?.shortName ?? GENERIC_MCP.shortName;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Precompile STT corrections sorted longest-first with strict word boundaries.
const STT_CORRECTION_RULES = (() => {
  const pairs = [];
  for (const h of HARNESSES) {
    const map = h.sttCorrections || {};
    for (const [wrong, right] of Object.entries(map)) {
      if (wrong && right) pairs.push([wrong, right]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  return pairs.map(([wrong, right]) => ({
    regex: new RegExp(`(?<![a-z0-9])${escapeRegExp(wrong)}(?![a-z0-9])`, "gi"),
    replacement: right,
  }));
})();

/** Applies canonical speech-to-text harness corrections without mangling unrelated words. */
export function applySttCorrections(text) {
  let out = String(text ?? "");
  if (!out) return out;
  for (const rule of STT_CORRECTION_RULES) {
    out = out.replace(rule.regex, rule.replacement);
  }
  return out;
}

// Precompile spoken alias matchers longest-first so "claude desktop" beats "claude", "roo code" beats "roo", etc.
const SPOKEN_ALIAS_RULES = (() => {
  const items = [];
  for (const h of HARNESSES) {
    for (const alias of h.spokenAliases || []) {
      const clean = collapseKey(alias);
      if (clean) items.push({ id: h.id, phrase: clean });
    }
  }
  items.sort((a, b) => b.phrase.length - a.phrase.length);
  return items.map((item) => ({
    id: item.id,
    regex: new RegExp(`(?<![a-z0-9])${escapeRegExp(item.phrase)}(?![a-z0-9])`, "i"),
  }));
})();

const ALL_ALIAS_MATCH_RULES = (() => {
  const items = [];
  const seen = new Set();
  for (const h of HARNESSES) {
    const all = [h.displayName, ...(h.spokenAliases || []), ...(h.aliases || []), h.id];
    for (const raw of all) {
      const clean = collapseKey(raw);
      if (!clean) continue;
      const k = `${h.id}:${clean}`;
      if (seen.has(k)) continue;
      seen.add(k);
      items.push({ id: h.id, phrase: clean });
    }
  }
  items.sort((a, b) => b.phrase.length - a.phrase.length);
  return items.map((item) => ({
    id: item.id,
    regex: new RegExp(`(?<![a-z0-9])${escapeRegExp(item.phrase)}(?![a-z0-9])`, "i"),
  }));
})();

/** Resolves a spoken utterance to a canonical harness ID using STT corrections and longest-first spoken aliases. */
export function resolveSpokenHarness(text) {
  const corrected = collapseKey(applySttCorrections(text));
  if (!corrected) return null;
  for (const rule of SPOKEN_ALIAS_RULES) {
    if (rule.regex.test(corrected)) return rule.id;
  }
  return null;
}

/**
 * Infers a canonical harness ID from an agent name across all 11 harnesses.
 * Never misclassifies "Claude Desktop" as "claude".
 */
export function inferHarnessFromAgentName(name) {
  const raw = String(name ?? "").trim();
  if (!raw) return null;
  const direct = canonicalHarnessId(raw);
  if (direct) return direct;
  const spoken = resolveSpokenHarness(raw);
  if (spoken) return spoken;
  const normalized = collapseKey(applySttCorrections(raw));
  for (const rule of ALL_ALIAS_MATCH_RULES) {
    if (rule.regex.test(normalized)) return rule.id;
  }
  return null;
}

function normalizeCompanionName(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/['\u2018\u2019]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Detects whether an agent name/metadata represents a Desktop Companion (Mac/Windows/Linux/Desktop/Bridge)
 * following `companions.namePatterns` in `harnesses.json`.
 */
export function detectCompanion({ name = "", agentId = "", harnessId = "" } = {}) {
  const notCompanion = { isCompanion: false, companionId: null, isMacOS: false };
  if (String(harnessId ?? "").trim()) {
    return notCompanion;
  }
  const patterns = COMPANIONS_SPEC.namePatterns || {};
  const excludePrefixes = Array.isArray(patterns.excludePrefixes) ? patterns.excludePrefixes : ["wh_"];
  const rawNameLow = String(name ?? "").trim().toLowerCase();
  const rawIdLow = String(agentId ?? "").trim().toLowerCase();
  for (const prefix of excludePrefixes) {
    const p = String(prefix).toLowerCase();
    if ((rawNameLow && rawNameLow.startsWith(p)) || (rawIdLow && rawIdLow.startsWith(p))) {
      return notCompanion;
    }
  }

  const normalized = normalizeCompanionName(name);
  if (!normalized) return notCompanion;

  if (patterns.excludeHarnessAliases !== false) {
    const padded = ` ${normalized} `;
    for (const h of HARNESSES) {
      const names = [h.id, h.displayName, ...(h.aliases || [])];
      for (const n of names) {
        const np = normalizeCompanionName(n);
        if (!np) continue;
        if (normalized === np) return notCompanion;
        if (np.includes(" ") && padded.includes(` ${np} `)) return notCompanion;
      }
    }
  }

  const byId = patterns.byId || {};
  for (const compId of COMPANIONS_SPEC.ids || Object.keys(byId)) {
    const spec = byId[compId];
    if (!spec) continue;
    if (Array.isArray(spec.exact) && spec.exact.includes(normalized)) {
      return { isCompanion: true, companionId: compId, isMacOS: compId === "mac" };
    }
    if (Array.isArray(spec.containsSubstrings) && spec.containsSubstrings.some((sub) => normalized.includes(sub))) {
      return { isCompanion: true, companionId: compId, isMacOS: compId === "mac" };
    }
    if (
      Array.isArray(spec.containsWords) &&
      spec.containsWords.some((word) => new RegExp(`(?<![a-z0-9])${escapeRegExp(word)}(?![a-z0-9])`, "i").test(normalized))
    ) {
      return { isCompanion: true, companionId: compId, isMacOS: compId === "mac" };
    }
    if (Array.isArray(spec.suffixes) && spec.suffixes.some((suf) => normalized.endsWith(suf))) {
      return { isCompanion: true, companionId: compId, isMacOS: compId === "mac" };
    }
  }

  return notCompanion;
}

function capabilityRankScore(harnessId) {
  const h = HARNESS_BY_ID.get(harnessId);
  if (!h) return [0, 0, 0, 0];
  const c = h.capabilities || {};
  return [
    c.supportsHeadless ? 1 : 0,
    c.supportsRemoteLaunch ? 1 : 0,
    c.hasLocalHistorySync ? 1 : 0,
    c.isRemoteMcpOnly ? 0 : 1,
  ];
}

/** Comparator sorting canonical harness IDs by capability tier descending, then canonical ID ascending. */
export function compareHarnessByCapability(aId, bId) {
  const aRank = capabilityRankScore(aId);
  const bRank = capabilityRankScore(bId);
  for (let i = 0; i < aRank.length; i++) {
    if (aRank[i] !== bRank[i]) return bRank[i] - aRank[i];
  }
  return String(aId).localeCompare(String(bId));
}

/**
 * Canonical 3-step default harness resolution policy (NEVER hardcodes "claude" or "antigravity"):
 *   1. Explicit default / explicit tool (alias-normalized)
 *   2. Most recently active coding harness
 *   3. Highest-capability installed harness (alphabetical tie-break)
 * Returns `null` when nothing is specified or installed.
 */
export function resolveDefaultHarness({
  explicitTool = null,
  explicitDefault = null,
  recentActiveTool = null,
  activeHarnesses = [],
  installedTools = null,
  installedHarnesses = null,
} = {}) {
  // Step 1: explicit default
  const explicit = canonicalHarnessId(explicitTool ?? explicitDefault);
  if (explicit) return explicit;

  // Step 2: most recently active coding harness
  if (Array.isArray(activeHarnesses) && activeHarnesses.length > 0) {
    const valid = activeHarnesses
      .map((entry) => {
        if (typeof entry === "string") {
          const id = canonicalHarnessId(entry);
          return id ? { id, lastActiveAt: 0 } : null;
        }
        const id = canonicalHarnessId(entry?.id ?? entry?.tool ?? entry?.harness);
        return id ? { id, lastActiveAt: Number(entry?.lastActiveAt ?? entry?.updatedAt ?? 0) } : null;
      })
      .filter(Boolean);
    if (valid.length > 0) {
      valid.sort((a, b) => {
        if (b.lastActiveAt !== a.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
        return compareHarnessByCapability(a.id, b.id);
      });
      return valid[0].id;
    }
  }
  const recentSingle = canonicalHarnessId(recentActiveTool);
  if (recentSingle) return recentSingle;

  // Step 3: highest-capability installed harness, alphabetical tie-break
  const rawInstalled = installedTools ?? installedHarnesses ?? [];
  const installed = [...new Set((Array.isArray(rawInstalled) ? rawInstalled : []).map(canonicalHarnessId).filter(Boolean))];
  if (installed.length === 0) return null;
  installed.sort(compareHarnessByCapability);
  return installed[0];
}

/**
 * Detects active harnesses from process command lines and installed VS Code extension prefixes.
 * Prevents macOS app bundles (e.g. Claude.app) from falsely matching CLI binaries (claude).
 */
export function detectActiveHarnessesFromProcesses(processLines = [], installedExtensions = []) {
  const active = new Set();
  const extList = (Array.isArray(installedExtensions) ? installedExtensions : []).map((e) => String(e || "").toLowerCase());

  for (const rawLine of Array.isArray(processLines) ? processLines : []) {
    const line = String(rawLine || "").trim();
    if (!line) continue;
    const lowerLine = line.toLowerCase();

    // 1. Check .app bundle markers first so e.g. /Applications/Claude.app/... matches claude-desktop only.
    let matchedBundle = false;
    for (const h of HARNESSES) {
      const markers = h.detection?.processBundleMarkers || [];
      if (markers.some((m) => lowerLine.includes(String(m).toLowerCase()))) {
        active.add(h.id);
        matchedBundle = true;
      }
    }
    if (matchedBundle) continue;

    // 2. Match CLI binary basename (stripping Windows extensions).
    let token = line;
    if (token.startsWith('"')) {
      const m = token.match(/^"([^"]+)"/);
      if (m) token = m[1];
    } else {
      token = token.split(/\s+/)[0];
    }
    const base = token.replace(/^.*[\\/]/, "").toLowerCase();
    const stripped = base.replace(/\.(exe|cmd|bat|com)$/i, "");
    for (const h of HARNESSES) {
      if (h.detection?.vscodeExtensionPrefix) continue;
      const bins = h.detection?.binaries || [];
      if (bins.some((b) => b.toLowerCase() === base || b.toLowerCase() === stripped)) {
        active.add(h.id);
      }
    }
  }

  // 3. VS Code extensions (cline, roo) are active only when vscode is active AND the extension is installed.
  if (active.has("vscode") && extList.length > 0) {
    for (const h of HARNESSES) {
      const prefix = h.detection?.vscodeExtensionPrefix;
      if (!prefix) continue;
      const prefixLow = String(prefix).toLowerCase();
      if (extList.some((ext) => ext === prefixLow || ext.startsWith(`${prefixLow}-`) || ext.startsWith(prefixLow))) {
        active.add(h.id);
      }
    }
  }

  return HARNESS_IDS.filter((id) => active.has(id));
}

const PLACEHOLDER_SESSION_NAMES = Object.freeze(
  new Set([
    "",
    ...HARNESSES.flatMap((h) => (h.placeholderSessionNames || []).map((n) => String(n).trim().toLowerCase())),
    ...(GENERIC_MCP.placeholderSessionNames || []).map((n) => String(n).trim().toLowerCase()),
  ]),
);

/** Returns the unified set of placeholder session names across all harnesses and generic-mcp. */
export function getAllPlaceholderSessionNames() {
  return PLACEHOLDER_SESSION_NAMES;
}

/** True when a session label is empty or a generic/harness placeholder (from harnesses.json). */
export function isPlaceholderSessionName(name) {
  return PLACEHOLDER_SESSION_NAMES.has(String(name ?? "").trim().toLowerCase());
}

/** Returns the Tier 1 backup model failover chain for a harness from `harnesses.json`. */
export function getFailoverModelChain(harnessId) {
  const canonical = canonicalHarnessId(harnessId);
  if (!canonical) return [];
  const models = HARNESS_BY_ID.get(canonical)?.capabilities?.defaultFailoverTier1Models;
  return Array.isArray(models) ? [...models] : [];
}

/** Builds the map of Tier 1 backup model chains across all harnesses from `harnesses.json`. */
export function getAllBackupModelChains() {
  const out = {};
  for (const h of HARNESSES) {
    const models = h.capabilities?.defaultFailoverTier1Models;
    if (Array.isArray(models) && models.length > 0) {
      out[h.id] = [...models];
    }
  }
  return out;
}

/**
 * Returns the canonical cross-harness headless failover order derived from `harnesses.json`,
 * placing cross-harness-enabled CLIs first and including all headless-capable harnesses (including antigravity).
 */
export function getCrossHarnessFailoverOrder() {
  const primary = HARNESSES.filter(
    (h) => h.capabilities?.supportsHeadless && h.capabilities?.supportsCrossHarnessFailover,
  ).map((h) => h.id);
  const secondary = HARNESSES.filter(
    (h) => h.capabilities?.supportsHeadless && !h.capabilities?.supportsCrossHarnessFailover,
  ).map((h) => h.id);
  return [...primary, ...secondary];
}

/** Returns platform-specific companion label & device phrase from `harnesses.json`. */
export function platformCompanionRoute(plat = platform()) {
  const routes = COMPANIONS_SPEC.platformRoutes || {};
  return (
    routes[plat] ||
    routes.linux || {
      companionId: "linux",
      displayName: "Linux",
      devicePhrase: "your Linux machine",
      supportsMacOSNativeActions: false,
    }
  );
}
