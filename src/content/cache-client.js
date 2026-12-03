/**
 * 缓存客户端（内容脚本侧）
 *
 * 页面里的 IndexedDB 属于**网页 origin**，所以缓存的所有读写都必须走消息交给 SW。
 * 这里额外承担一件事：按体积装箱（pack），避免一次消息把 64KB 上限撑爆——
 * 长段落文本很容易做到这一点（40 × 1500 字符就已经超了）。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const { MSG_TYPES, LIMITS } = CLT;

  /** 消息体上限 64KB，中文按 UTF-8 占 3 字节，这里按字符数保守折算 */
  const MAX_PAYLOAD_CHARS = 20000;

  const send = (type, payload) =>
    CLT.messages.sendRequest((message) => chrome.runtime.sendMessage(message), type, payload);

  /**
   * 按「条数 + 字符数」装箱（纯函数，可单测）
   * @param {Array<string>} texts
   * @param {number} maxCount
   * @param {number} maxChars
   * @returns {Array<Array<string>>}
   */
  function packTexts(texts, maxCount, maxChars) {
    const count = Number.isInteger(maxCount) ? maxCount : LIMITS.CACHE_BATCH;
    const chars = Number.isInteger(maxChars) ? maxChars : MAX_PAYLOAD_CHARS;

    const batches = [];
    let current = [];
    let size = 0;

    for (const text of texts || []) {
      if (typeof text !== 'string' || !text) continue;
      if (current.length && (current.length >= count || size + text.length > chars)) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(text);
      size += text.length;
    }

    if (current.length) batches.push(current);
    return batches;
  }

  /**
   * @param {Array<{text:string, translation:string}>} entries
   * @returns {Array<Array<{text:string, translation:string}>>}
   */
  function packEntries(entries, maxCount, maxChars) {
    const count = Number.isInteger(maxCount) ? maxCount : LIMITS.CACHE_BATCH;
    const chars = Number.isInteger(maxChars) ? maxChars : MAX_PAYLOAD_CHARS;

    const batches = [];
    let current = [];
    let size = 0;

    for (const entry of entries || []) {
      if (!entry || typeof entry.text !== 'string' || !entry.text) continue;
      const weight = entry.text.length + (entry.translation ? entry.translation.length : 0);
      if (current.length && (current.length >= count || size + weight > chars)) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(entry);
      size += weight;
    }

    if (current.length) batches.push(current);
    return batches;
  }

  /**
   * 批量查缓存（自动装箱）
   * @returns {Promise<{ok:boolean, hits:Object<string,string>, disabled:boolean, error?:object}>}
   */
  async function getMany(src, tgt, texts) {
    const hits = {};
    const batches = packTexts(texts);
    if (!batches.length) return { ok: true, hits, disabled: false };

    let disabled = false;
    for (const batch of batches) {
      const res = await send(MSG_TYPES.CACHE_GET, { src, tgt, texts: batch });
      if (!res.ok) return { ok: false, hits, disabled, error: res.error };
      if (res.data.disabled) disabled = true;
      Object.assign(hits, res.data.hits || {});
    }

    return { ok: true, hits, disabled };
  }

  /** 批量写缓存（自动装箱）；失败不抛出，缓存只是优化 */
  async function putMany(src, tgt, entries) {
    const batches = packEntries(entries);
    let stored = 0;
    let evicted = 0;

    for (const batch of batches) {
      const res = await send(MSG_TYPES.CACHE_PUT, { src, tgt, entries: batch });
      if (!res.ok) return { ok: false, stored, evicted, error: res.error };
      stored += res.data.stored || 0;
      evicted += res.data.evicted || 0;
    }

    return { ok: true, stored, evicted };
  }

  async function stats() {
    const res = await send(MSG_TYPES.CACHE_STATS, {});
    return res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error };
  }

  async function clear() {
    const res = await send(MSG_TYPES.CACHE_CLEAR, {});
    return res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error };
  }

  CLT.cacheClient = Object.freeze({
    getMany,
    putMany,
    stats,
    clear,
    packTexts,
    packEntries,
    MAX_PAYLOAD_CHARS
  });
})();
