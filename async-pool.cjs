'use strict';

const { isLocalBaseUrl } = require('./chat-api.cjs');

/**
 * 以受控并发遍历列表，按原索引保序返回结果；任意一项抛错会尽快中断后续派发并抛出。
 */
async function mapPool(items, concurrency, worker) {
  if (!Array.isArray(items) || !items.length) return [];
  const limit = Math.max(1, Math.min(items.length, Math.floor(Number(concurrency) || 1)));
  const results = new Array(items.length);
  let cursor = 0;
  let failed = null;

  const runWorker = async () => {
    while (!failed) {
      const index = cursor;
      if (index >= items.length) break;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        failed = error;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * 云端接口默认并发 3~4 路提速；本机兼容服务（如 llama-server --parallel 1）默认串行避免排队互相拖慢。
 */
function defaultConcurrency(options, cloudLimit = 3) {
  const custom = Number(options?.concurrency);
  if (Number.isInteger(custom) && custom >= 1 && custom <= 16) return custom;
  if (options?.provider === 'compat' && isLocalBaseUrl(options?.baseUrl)) return 1;
  return Math.max(1, cloudLimit);
}

module.exports = { mapPool, defaultConcurrency };
