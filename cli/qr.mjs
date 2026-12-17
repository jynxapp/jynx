/**
 * Zero-dependency ISO/IEC 18004 Byte-mode QR Code encoder (Versions 1-5, ECC Level L, up to 106 UTF-8 bytes)
 * and compact Unicode half-block terminal renderer.
 */

const VERSIONS = [
  null,
  { size: 21, dataCw: 19, ecCw: 7, align: [] },
  { size: 25, dataCw: 34, ecCw: 10, align: [6, 18] },
  { size: 29, dataCw: 55, ecCw: 15, align: [6, 22] },
  { size: 33, dataCw: 80, ecCw: 20, align: [6, 26] },
  { size: 37, dataCw: 108, ecCw: 26, align: [6, 30] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) {
        rem[i] ^= gfMul(gen[i + 1], factor);
      }
    }
  }
  return rem;
}

function formatBits(mask) {
  // ECC level L = 01 (2 bits), followed by 3-bit mask.
  const data = (0b01 << 3) | (mask & 0x07);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyFormat(grid, size, mask) {
  const bits = formatBits(mask);
  const bit = (i) => (bits >> i) & 1;

  // Copy 1 around top-left finder (bit 14 at (8,0) -> bit 0 at (0,8))
  const c1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i++) {
    const [r, c] = c1[i];
    grid[r][c] = bit(14 - i);
  }

  // Copy 2 along bottom-left (bits 14..8) and top-right (bits 7..0)
  for (let i = 0; i < 7; i++) {
    grid[size - 1 - i][8] = bit(14 - i);
  }
  for (let i = 0; i < 8; i++) {
    grid[8][size - 8 + i] = bit(7 - i);
  }
}

function penaltyScore(grid, size) {
  let score = 0;
  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < size; r++) {
    let runRow = 1;
    let runCol = 1;
    for (let i = 1; i < size; i++) {
      if (grid[r][i] === grid[r][i - 1]) runRow++;
      else {
        if (runRow >= 5) score += 3 + (runRow - 5);
        runRow = 1;
      }
      if (grid[i][r] === grid[i - 1][r]) runCol++;
      else {
        if (runCol >= 5) score += 3 + (runCol - 5);
        runCol = 1;
      }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 4: dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (grid[r][c]) dark++;
  const pct = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** Encodes a UTF-8 string (up to 106 bytes) into a 2D QR boolean/0-1 matrix. */
export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  let version = 0;
  for (let v = 1; v < VERSIONS.length; v++) {
    if (bytes.length <= VERSIONS[v].dataCw - 2) {
      version = v;
      break;
    }
  }
  if (!version) {
    throw new Error(`QR payload too long (${bytes.length} bytes; max 106 bytes).`);
  }

  const spec = VERSIONS[version];
  const size = spec.size;

  // Build Byte-mode bit stream
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxDataBits = spec.dataCw * 8;
  pushBits(0, Math.min(4, maxDataBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCw = new Uint8Array(spec.dataCw);
  let cwIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i + b];
    dataCw[cwIdx++] = val;
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; cwIdx < spec.dataCw; p++) dataCw[cwIdx++] = padBytes[p % 2];

  const ecCw = rsEncode(dataCw, spec.ecCw);
  const allCw = new Uint8Array(dataCw.length + ecCw.length);
  allCw.set(dataCw, 0);
  allCw.set(ecCw, dataCw.length);

  // Prepare base matrix + reserved function mask
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setFn = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r][c] = dark ? 1 : 0;
    reserved[r][c] = 1;
  };

  // Finder patterns + 1-module separators
  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(ar + dr, ac + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Dark module and format info reservation
  setFn(4 * version + 9, 8, true);
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    reserved[8][size - 8 + i] = 1;
    if (i < 7) reserved[size - 1 - i][8] = 1;
  }

  // Place data + ECC bits in standard upward/downward zigzag
  let bitIndex = 0;
  const totalBits = allCw.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 0; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (c < 0 || reserved[row][c]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          const cw = allCw[bitIndex >> 3];
          dark = (cw >> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        base[row][c] = dark;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick the lowest-penalty matrix
  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const grid = base.map((row) => row.slice());
    const maskFn = MASKS[m];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && maskFn(r, c)) grid[r][c] ^= 1;
      }
    }
    applyFormat(grid, size, m);
    const sc = penaltyScore(grid, size);
    if (sc < bestScore) {
      bestScore = sc;
      bestGrid = grid;
    }
  }

  return bestGrid.map((row) => Array.from(row));
}

/**
 * Renders a QR matrix into compact Unicode half-blocks (`▀`, `▄`, `█`, ` `) with a quiet zone.
 * `invert: true` (default) renders light quiet zone + dark modules for standard dark terminals.
 */
export function renderQrUnicode(text, { border = 2, invert = true } = {}) {
  const matrix = Array.isArray(text) ? text : encodeQrMatrix(text);
  const size = matrix.length;
  const paddedSize = size + border * 2;
  const isBright = (r, c) => {
    const mr = r - border;
    const mc = c - border;
    const dark = mr >= 0 && mc >= 0 && mr < size && mc < size ? matrix[mr][mc] === 1 : false;
    return invert ? !dark : dark;
  };
  const lines = [];
  for (let r = 0; r < paddedSize; r += 2) {
    let line = "";
    for (let c = 0; c < paddedSize; c++) {
      const top = isBright(r, c);
      const bottom = r + 1 < paddedSize ? isBright(r + 1, c) : invert;
      if (top && bottom) line += "\u2588"; // █
      else if (top && !bottom) line += "\u2580"; // ▀
      else if (!top && bottom) line += "\u2584"; // ▄
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
