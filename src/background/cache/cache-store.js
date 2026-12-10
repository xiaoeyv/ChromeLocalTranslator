/**
 * 翻译缓存（业务层）
 *
 * 主键 = 源语言 + 目标语言 + 原文哈希：同一段英文翻成中文和翻成日文是两条记录，
 * 不会互相覆盖；同一段文本在任意页面、任意会话命中同一条。
 *
 * 容量策略：条目数为主（count 判定是 O(1) 的），体积为辅。
 * 超限时按 lastUsedAt 升序淘汰到目标容量的 90%，避免每次写入都触发一次淘汰。
 *
 * 缓存是**性能优化而非正确性依赖**：读写失败一律降级为空结果，绝不让翻译流程失败。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { LIMITS } = CLT;

  const STORE = 'translations';
  const PREVIEW_LEN = 80;

  let limits = {
    maxEntries:
      Number.isInteger(LIMITS.CACHE_MAX_ENTRIES) && LIMITS.CACHE_MAX_ENTRIES > 0
        ? LIMITS.CACHE_MAX_ENTRIES
        : 5000,
    maxBytes: LIMITS.CACHE_MAX_BYTES || 8 * 1024 * 1024
  };

  /* ---------- 纯函数（可单测） ---------- */

  /** 当前版本键前缀；不匹配的记录一律视为陈旧数据 */
  function keyPrefix(version) {
    return `v${Number.isInteger(version) ? version : CLT.CACHE_VERSION}|`;
  }

  function keyOf(src, tgt, hash) {
    return `${keyPrefix()}${src}|${tgt}|${hash}`;
  }

  function isStaleKey(key) {
    return typeof key !== 'string' || !key.startsWith(keyPrefix());
  }

  function previewOf(text) {
    const value = typeof text === 'string' ? text : '';
    return value.length > PREVIEW_LEN ? `${value.slice(0, PREVIEW_LEN)}…` : value;
  }

  /** 粗估记录占用（UTF-16 ≈ 2 字节/字符 + 固定开销），只用于容量控制，不追求精确 */
  function estimateBytes(translation, preview) {
    const a = typeof translation === 'string' ? translation.length : 0;
    const b = typeof preview === 'string' ? preview.length : 0;
    return (a + b + 120) * 2;
  }

  /**
   * 选出要淘汰的 key
   * @param {Array<{key:string, bytes:number, lastUsedAt:number}>} records 需按 lastUsedAt 升序
   * @param {{maxEntries?:number, maxBytes?:number, ratio?:number}} [options]
   * @returns {string[]}
   */
  function pickEvictions(records, options) {
    const opts = options || {};
    const maxEntries = Number.isInteger(opts.maxEntries) ? opts.maxEntries : limits.maxEntries;
    const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : limits.maxBytes;
    const ratio = typeof opts.ratio === 'number' ? opts.ratio : 0.9;

    let count = records.length;
    let bytes = 0;
    for (const record of records) bytes += record.bytes || 0;

    if (count <= maxEntries && bytes <= maxBytes) return [];

    const targetCount = Math.max(0, Math.floor(maxEntries * ratio));
    const targetBytes = Math.max(0, Math.floor(maxBytes * ratio));
    const doomed = [];

    for (const record of records) {
      if (count <= targetCount && bytes <= targetBytes) break;
      doomed.push(record.key);
      count -= 1;
      bytes -= record.bytes || 0;
    }

    return doomed;
  }

  /** SHA-256 前 128 位十六进制；极老环境退化为 FNV-1a（理论上不会发生） */
  async function hashText(text) {
    const value = String(text || '').trim();

    try {
      if (globalThis.crypto && globalThis.crypto.subtle && typeof TextEncoder !== 'undefined') {
        const data = new TextEncoder().encode(value);
        const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
        return Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, '0'))
          .join('')
          .slice(0, 32);
      }
    } catch (err) {
      // 落到退化路径
    }

    let hash = 0x811c9dc5;
    for (let i = 0; i < value.length; i += 1) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `fnv${hash.toString(16)}`;
  }

  /* ---------- 容量配置 ---------- */

  function configure(next) {
    const opts = next || {};
    if (Number.isInteger(opts.maxEntries) && opts.maxEntries >= 100) limits.maxEntries = opts.maxEntries;
    if (Number.isInteger(opts.maxBytes) && opts.maxBytes >= 64 * 1024) limits.maxBytes = opts.maxBytes;
    return { ...limits };
  }

  /* ---------- 读写 ---------- */

  async function getMany(payload) {
    const src = payload && payload.src;
    const tgt = payload && payload.tgt;
    const texts = Array.isArray(payload && payload.texts)
      ? payload.texts.filter((t) => typeof t === 'string').slice(0, LIMITS.CACHE_BATCH)
      : [];

    if (!texts.length) return { hits: {}, checked: 0 };

    try {
      const keys = [];
      for (const text of texts) keys.push(keyOf(src, tgt, await hashText(text)));

      const records = await CLT.idb.getMany(STORE, keys);
      const hits = {};
      const touch = [];
      const now = Date.now();

      records.forEach((record, index) => {
        if (!record || typeof record.translation !== 'string') return;
        hits[texts[index]] = record.translation;
        touch.push({ ...record, lastUsedAt: now });
      });

      // 命中即刷新 LRU 时间戳（失败不影响命中结果）
      if (touch.length) CLT.idb.putMany(STORE, touch).catch(() => {});

      return { hits, checked: texts.length };
    } catch (err) {
      console.warn('[CLT] 缓存读取失败，按未命中处理：', err && err.message);
      return { hits: {}, checked: texts.length, degraded: true };
    }
  }

  async function putMany(payload) {
    const src = payload && payload.src;
    const tgt = payload && payload.tgt;
    const entries = Array.isArray(payload && payload.entries)
      ? payload.entries.slice(0, LIMITS.CACHE_BATCH)
      : [];

    if (!entries.length) return { stored: 0, evicted: 0 };

    try {
      const now = Date.now();
      const records = [];

      for (const entry of entries) {
        const text = typeof entry.text === 'string' ? entry.text.trim() : '';
        const translation = typeof entry.translation === 'string' ? entry.translation.trim() : '';
        if (!text || !translation) continue;

        const preview = previewOf(text);
        const hash = await hashText(text);
        records.push({
          key: keyOf(src, tgt, hash),
          v: CLT.CACHE_VERSION,
          hash,
          src,
          tgt,
          preview,
          translation,
          bytes: estimateBytes(translation, preview),
          createdAt: now,
          lastUsedAt: now
        });
      }

      if (!records.length) return { stored: 0, evicted: 0 };

      await CLT.idb.putMany(STORE, records);

      putBatches += 1;
      const maintenance = await evictIfNeeded(putBatches % BYTE_CHECK_EVERY === 0);
      return { stored: records.length, evicted: maintenance.evicted, pruned: maintenance.pruned };
    } catch (err) {
      // 缓存写入是非关键路径：失败后翻译照常进行，不值得在控制台报警告。
      console.info('[CLT] 缓存写入失败（忽略）：', err && err.message);
      return { stored: 0, evicted: 0, degraded: true };
    }
  }

  /** 每 N 批写入强制检查一次体积（体积上限是次要约束，不值得每次都全表扫） */
  const BYTE_CHECK_EVERY = 10;
  let putBatches = 0;

  async function evictIfNeeded(force) {
    // 先用 count() 做 O(1) 判断，避免每次写入都对全表做游标扫描
    const total = await CLT.idb.count(STORE);
    if (!force && total <= limits.maxEntries) return { evicted: 0, pruned: 0 };

    const meta = await CLT.idb.scanMeta(STORE);
    if (!meta.length) return { evicted: 0, pruned: 0 };

    // 顺带清掉旧版本键：扫描成本已经付了，这里几乎零代价
    const stale = meta.filter((record) => isStaleKey(record.key)).map((record) => record.key);
    const fresh = meta.filter((record) => !isStaleKey(record.key));

    let evicted = 0;
    const doomed = fresh.length ? pickEvictions(fresh, limits) : [];
    const toDelete = doomed.concat(stale);
    if (toDelete.length) await CLT.idb.deleteMany(STORE, toDelete);

    evicted = doomed.length;
    return { evicted, pruned: stale.length };
  }

  async function stats() {
    try {
      const meta = await CLT.idb.scanMeta(STORE);
      let bytes = 0;
      let stale = 0;
      const pairs = new Set();
      for (const record of meta) {
        bytes += record.bytes || 0;
        if (isStaleKey(record.key)) {
          stale += 1;
          continue;
        }
        if (record.src && record.tgt) pairs.add(`${record.src}>${record.tgt}`);
      }
      return {
        entries: meta.length - stale,
        stale,
        bytes,
        pairs: pairs.size,
        version: CLT.CACHE_VERSION,
        maxEntries: limits.maxEntries,
        maxBytes: limits.maxBytes
      };
    } catch (err) {
      return {
        entries: 0,
        stale: 0,
        bytes: 0,
        pairs: 0,
        version: CLT.CACHE_VERSION,
        maxEntries: limits.maxEntries,
        maxBytes: limits.maxBytes,
        degraded: true
      };
    }
  }

  async function clear() {
    const before = await stats();
    try {
      await CLT.idb.clear(STORE);
      return { cleared: before.entries };
    } catch (err) {
      return { cleared: 0, degraded: true };
    }
  }

  CLT.bg = CLT.bg || {};
  CLT.bg.cache = Object.freeze({ getMany, putMany, stats, clear, configure });

  // 纯函数导出，供无浏览器环境的单测使用
  CLT.cacheLogic = Object.freeze({
    keyOf,
    keyPrefix,
    isStaleKey,
    previewOf,
    estimateBytes,
    pickEvictions,
    hashText
  });
})();
