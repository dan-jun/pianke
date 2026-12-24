'use strict';

/**
 * Multi-Index Hashing (MIH, Norouzi et al. 2012) for 64-bit dHash (BigInt).
 *
 * 将 64 位哈希切分为 m = 8 个互不相交的 8-bit 子段（每张表 256 个桶）：
 * - 由抽屉原理：若 Hamming(h1, h2) <= r 且 r < 8，至少有 1 个 8-bit 子段完全相同（0 错），
 *   即 queryRadius(h, r <= 7) 在 O(m) = O(1) 次查表内保证 100% 召回，彻底消除 O(K^2) 全扫描。
 * - 当 8 <= r <= 15 时，至少有 1 个子段最多差 1 bit，对每个子段做 1-bit 翻转探测（共 72 次桶查询）
 *   仍可保证 100% 召回。
 */

const CHUNKS = 8;
const BUCKETS_PER_TABLE = 256;

function popcount64(x) {
  let diff = BigInt.asUintN(64, BigInt(x));
  let dist = 0;
  while (diff) {
    diff &= diff - 1n;
    dist += 1;
  }
  return dist;
}

function createMihIndex() {
  const tables = Array.from({ length: CHUNKS }, () => Array.from({ length: BUCKETS_PER_TABLE }, () => []));
  const items = [];

  function insert(id, hash64, payload = null) {
    const h = BigInt.asUintN(64, BigInt(hash64));
    const slot = items.length;
    items.push({ id, hash: h, payload });
    for (let c = 0; c < CHUNKS; c += 1) {
      const bucketKey = Number((h >> BigInt(c * 8)) & 0xffn);
      tables[c][bucketKey].push(slot);
    }
    return slot;
  }

  function queryRadius(hash64, radius = 6) {
    const r = Math.max(0, Math.floor(Number(radius) || 0));
    if (!items.length) return [];
    const h = BigInt.asUintN(64, BigInt(hash64));

    // 大半径直接扫描全部（当 r >= 16 时抽屉原理需 >= 2-bit 探测，直接遍历更省）
    if (r > 15) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const dist = popcount64(h ^ items[i].hash);
        if (dist <= r) out.push({ ...items[i], distance: dist });
      }
      return out;
    }

    const seen = new Set();
    const out = [];
    const scanBucket = (c, key) => {
      const bucket = tables[c][key];
      for (let i = 0; i < bucket.length; i += 1) {
        const slot = bucket[i];
        if (seen.has(slot)) continue;
        seen.add(slot);
        const item = items[slot];
        const dist = popcount64(h ^ item.hash);
        if (dist <= r) out.push({ ...item, distance: dist });
      }
    };

    for (let c = 0; c < CHUNKS; c += 1) {
      const key = Number((h >> BigInt(c * 8)) & 0xffn);
      scanBucket(c, key);
      if (r >= CHUNKS) {
        for (let bit = 0; bit < 8; bit += 1) {
          scanBucket(c, key ^ (1 << bit));
        }
      }
    }
    return out;
  }

  return {
    insert,
    queryRadius,
    size() {
      return items.length;
    }
  };
}

module.exports = { createMihIndex, popcount64, CHUNKS };
