/**
 * 极简 IndexedDB 封装（只在 SW 中使用）
 *
 * 为什么不用第三方库：需要的只有 5 个操作，依赖一个 50KB 的库不划算；
 * 为什么放在 SW：IndexedDB 是扩展 origin 的存储，内容脚本里的 IndexedDB 属于**网页 origin**，
 * 在页面里写缓存等于污染用户浏览数据，也拿不到跨站共享。
 */
(function () {
  'use strict';

  const CLT = globalThis.CLT;
  const DB_NAME = 'clt-cache';
  const DB_VERSION = 1;

  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        reject(err);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('translations')) {
          const store = db.createObjectStore('translations', { keyPath: 'key' });
          store.createIndex('byLastUsed', 'lastUsedAt');
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
      request.onblocked = () => reject(new Error('IndexedDB blocked by another connection'));
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });

    return dbPromise;
  }

  async function getMany(storeName, keys) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const out = new Array(keys.length);

      keys.forEach((key, index) => {
        const request = store.get(key);
        request.onsuccess = () => {
          out[index] = request.result;
        };
      });

      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error || new Error('read failed'));
      tx.onabort = () => reject(tx.error || new Error('read aborted'));
    });
  }

  async function putMany(storeName, records) {
    if (!records.length) return 0;
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const record of records) store.put(record);

      tx.oncomplete = () => resolve(records.length);
      tx.onerror = () => reject(tx.error || new Error('write failed'));
      tx.onabort = () => reject(tx.error || new Error('write aborted'));
    });
  }

  async function deleteMany(storeName, keys) {
    if (!keys.length) return 0;
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const key of keys) store.delete(key);

      tx.oncomplete = () => resolve(keys.length);
      tx.onerror = () => reject(tx.error || new Error('delete failed'));
      tx.onabort = () => reject(tx.error || new Error('delete aborted'));
    });
  }

  /** O(1) 量级的条数查询，用来避免每次写入都做全表扫描 */
  async function count(storeName) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const request = tx.objectStore(storeName).count();
      request.onsuccess = () => resolve(request.result || 0);
      tx.onerror = () => reject(tx.error || new Error('count failed'));
      tx.onabort = () => reject(tx.error || new Error('count aborted'));
    });
  }

  async function clear(storeName) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('clear failed'));
      tx.onabort = () => reject(tx.error || new Error('clear aborted'));
    });
  }

  /**
   * 用游标扫出轻量元信息（key/bytes/lastUsedAt），不把译文全量载进内存。
   * 只在统计与淘汰时调用。
   */
  async function scanMeta(storeName) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const out = [];
      const request = store.openCursor();

      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const value = cursor.value || {};
        out.push({
          key: value.key,
          src: value.src,
          tgt: value.tgt,
          bytes: value.bytes || 0,
          lastUsedAt: value.lastUsedAt || 0
        });
        cursor.continue();
      };

      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error || new Error('scan failed'));
      tx.onabort = () => reject(tx.error || new Error('scan aborted'));
    });
  }

  CLT.idb = Object.freeze({ open, getMany, putMany, deleteMany, clear, count, scanMeta });
})();
