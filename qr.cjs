'use strict';

// Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1..20, ECC Level L/M).
// Zero external dependencies; generates SVG and data:image/svg+xml URLs for QR login.

const ALIGNMENT_POSITIONS = [
  [], // 0 (unused)
  [], // 1
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90]
];

// [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1Data, group2Blocks, group2Data]
// Level M (format bits 00) and Level L (format bits 01) for Versions 1..20.
const EC_TABLES = {
  L: [
    null,
    [19, 7, 1, 19, 0, 0],
    [34, 10, 1, 34, 0, 0],
    [55, 15, 1, 55, 0, 0],
    [80, 20, 1, 80, 0, 0],
    [108, 26, 1, 108, 0, 0],
    [136, 18, 2, 68, 0, 0],
    [156, 20, 2, 78, 0, 0],
    [194, 24, 2, 97, 0, 0],
    [232, 30, 2, 116, 0, 0],
    [274, 18, 2, 68, 2, 69],
    [324, 20, 4, 81, 0, 0],
    [370, 24, 2, 92, 2, 93],
    [428, 26, 4, 107, 0, 0],
    [461, 30, 3, 115, 1, 116],
    [523, 22, 5, 87, 1, 88],
    [589, 24, 5, 98, 1, 99],
    [647, 28, 1, 107, 5, 108],
    [721, 30, 5, 120, 1, 121],
    [795, 28, 3, 113, 4, 114],
    [861, 28, 3, 107, 5, 108]
  ],
  M: [
    null,
    [16, 10, 1, 16, 0, 0],
    [28, 16, 1, 28, 0, 0],
    [44, 26, 1, 44, 0, 0],
    [64, 18, 2, 32, 0, 0],
    [86, 24, 2, 43, 0, 0],
    [108, 16, 4, 27, 0, 0],
    [124, 18, 4, 31, 0, 0],
    [154, 22, 2, 38, 2, 39],
    [182, 22, 3, 36, 2, 37],
    [216, 26, 4, 43, 1, 44],
    [254, 30, 1, 50, 4, 51],
    [290, 22, 6, 36, 2, 37],
    [334, 22, 8, 37, 1, 38],
    [365, 24, 4, 40, 5, 41],
    [415, 24, 5, 41, 5, 42],
    [453, 28, 7, 45, 3, 46],
    [507, 28, 10, 46, 1, 47],
    [563, 26, 9, 43, 4, 44],
    [627, 26, 3, 44, 11, 45],
    [669, 26, 3, 41, 13, 42]
  ]
};

const LEVEL_BITS = { L: 1, M: 0 };

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const buf = new Uint8Array(data.length + ecLen);
  buf.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = buf[i];
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      buf[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return Array.from(buf.subarray(data.length));
}

function chooseVersion(byteLen, level) {
  const table = EC_TABLES[level];
  for (let v = 1; v <= 20; v += 1) {
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    const capBits = table[v][0] * 8;
    if (headerBits + byteLen * 8 <= capBits) return v;
  }
  throw new Error('二维码内容过长，超出支持范围。');
}

function encodeData(bytes, version, level) {
  const [totalData, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = EC_TABLES[level][version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  // Mode indicator: Byte = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    pushBits(padBytes[padIdx % 2], 8);
    padIdx += 1;
  }
  const dataBytes = new Array(totalData);
  for (let i = 0; i < totalData; i += 1) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i * 8 + b];
    dataBytes[i] = v;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i += 1) {
    const block = dataBytes.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i += 1) {
    const block = dataBytes.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      interleaved.push(block[i]);
    }
  }
  return interleaved;
}

function buildMatrixBase(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Int8Array(size)); // 0=unset, 1=dark, -1=light
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setModule = (r, c, dark, isReserved = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : -1;
    if (isReserved) reserved[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setModule(r, c, inOuter && (onBorder || inCore), true);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const pos = ALIGNMENT_POSITIONS[version];
  for (const r of pos) {
    for (const c of pos) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setModule(r + dr, c + dc, dark, true);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!reserved[6][i]) setModule(6, i, i % 2 === 0, true);
    if (!reserved[i][6]) setModule(i, 6, i % 2 === 0, true);
  }

  // Dark module
  setModule(size - 8, 8, true, true);

  // Reserve format info cells
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      reserved[8][i] = 1;
      reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Reserve version info cells (versions >= 7)
  if (version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 3; j += 1) {
        reserved[i][size - 11 + j] = 1;
        reserved[size - 11 + j][i] = 1;
      }
    }
  }

  return { size, modules, reserved };
}

function placeDataBits(base, codewords) {
  const { size, modules, reserved } = base;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let up = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = col - dc;
        if (reserved[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3];
          dark = Boolean((byte >>> (7 - (bitIdx & 7))) & 1);
          bitIdx += 1;
        }
        modules[r][c] = dark ? 1 : -1;
      }
    }
    up = !up;
  }
}

function bchRemainder(data, poly, dataBits, polyBits) {
  let rem = data << (polyBits - 1);
  for (let i = dataBits + polyBits - 2; i >= polyBits - 1; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - (polyBits - 1));
  }
  return (data << (polyBits - 1)) | rem;
}

function writeFormatAndVersion(modules, version, level, maskId) {
  const size = modules.length;
  const formatData = (LEVEL_BITS[level] << 3) | maskId;
  const formatBits = bchRemainder(formatData, 0x537, 5, 11) ^ 0x5412;

  for (let i = 0; i < 15; i += 1) {
    const dark = ((formatBits >>> i) & 1) === 1 ? 1 : -1;
    // Vertical around top-left & bottom-left
    if (i < 6) modules[i][8] = dark;
    else if (i < 8) modules[i + 1][8] = dark;
    else modules[size - 15 + i][8] = dark;

    // Horizontal around top-left & top-right
    if (i < 8) modules[8][size - 1 - i] = dark;
    else if (i < 9) modules[8][15 - i] = dark;
    else modules[8][14 - i] = dark;
  }

  if (version >= 7) {
    const versionBits = bchRemainder(version, 0x1f25, 6, 13);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((versionBits >>> i) & 1) === 1 ? 1 : -1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      modules[r][c] = dark;
      modules[c][r] = dark;
    }
  }
}

function maskCondition(maskId, r, c) {
  switch (maskId) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function penaltyScore(modules) {
  const size = modules.length;
  let score = 0;
  // Rule 1: adjacent runs >= 5
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    let colColor = modules[0][r];
    let colLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) runLen += 1;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
      if (modules[c][r] === colColor) colLen += 1;
      else {
        if (colLen >= 5) score += 3 + (colLen - 5);
        colColor = modules[c][r];
        colLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
    if (colLen >= 5) score += 3 + (colLen - 5);
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
    }
  }
  // Rule 3: finder-like 1:1:3:1:1 with 4 light modules
  const isPattern = arr => {
    for (let i = 0; i <= arr.length - 11; i += 1) {
      const p1 = arr[i] === 1 && arr[i + 1] === -1 && arr[i + 2] === 1 && arr[i + 3] === 1 && arr[i + 4] === 1 && arr[i + 5] === -1 && arr[i + 6] === 1 &&
        arr[i + 7] === -1 && arr[i + 8] === -1 && arr[i + 9] === -1 && arr[i + 10] === -1;
      const p2 = arr[i] === -1 && arr[i + 1] === -1 && arr[i + 2] === -1 && arr[i + 3] === -1 &&
        arr[i + 4] === 1 && arr[i + 5] === -1 && arr[i + 6] === 1 && arr[i + 7] === 1 && arr[i + 8] === 1 && arr[i + 9] === -1 && arr[i + 10] === 1;
      if (p1 || p2) score += 40;
    }
  };
  const colBuf = new Int8Array(size);
  for (let r = 0; r < size; r += 1) {
    isPattern(modules[r]);
    for (let c = 0; c < size; c += 1) colBuf[c] = modules[c][r];
    isPattern(colBuf);
  }
  // Rule 4: dark ratio
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c] === 1) darkCount += 1;
    }
  }
  const pct = (darkCount * 100) / (size * size);
  const prev5 = Math.floor(Math.abs(pct - 50) / 5);
  score += prev5 * 10;
  return score;
}

function encodeQrMatrix(text, { level = 'M' } = {}) {
  const ecc = level === 'L' ? 'L' : 'M';
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (!bytes.length) throw new Error('二维码内容不能为空。');
  const version = chooseVersion(bytes.length, ecc);
  const codewords = encodeData(bytes, version, ecc);
  const base = buildMatrixBase(version);
  placeDataBits(base, codewords);

  let bestScore = Infinity;
  let bestModules = null;
  for (let maskId = 0; maskId < 8; maskId += 1) {
    const candidate = base.modules.map(row => Int8Array.from(row));
    for (let r = 0; r < base.size; r += 1) {
      for (let c = 0; c < base.size; c += 1) {
        if (!base.reserved[r][c] && maskCondition(maskId, r, c)) {
          candidate[r][c] = -candidate[r][c];
        }
      }
    }
    writeFormatAndVersion(candidate, version, ecc, maskId);
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }
  return {
    version,
    size: base.size,
    modules: bestModules.map(row => Array.from(row, v => v === 1))
  };
}

function encodeQrSvg(text, { level = 'M', margin = 3, scale = 6 } = {}) {
  const { version, size, modules } = encodeQrMatrix(text, { level });
  const dim = (size + margin * 2) * scale;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        parts.push(`M${(c + margin) * scale},${(r + margin) * scale}h${scale}v${scale}h-${scale}z`);
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${parts.join('')}" fill="#111"/></svg>`;
  const dataUrl = 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64');
  return { version, size, modules, svg, dataUrl };
}

module.exports = { encodeQrMatrix, encodeQrSvg };
