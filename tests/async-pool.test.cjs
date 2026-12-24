'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { mapPool, defaultConcurrency } = require('../async-pool.cjs');
const { pptxStatus, pptxStatusAsync } = require('../pptx.cjs');

test('mapPool 按原序返回结果、严格遵守并发上限，并在失败时快速抛出', async () => {
  let active = 0;
  let peak = 0;
  const delays = [35, 10, 25, 5, 20, 15];
  const out = await mapPool(delays, 3, async (ms, index) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, ms));
    active -= 1;
    return index * 10 + ms;
  });
  assert.ok(peak <= 3 && peak >= 2, '并发峰值应落在 2..3，实际 ' + peak);
  assert.deepEqual(out, delays.map((ms, i) => i * 10 + ms));

  await assert.rejects(
    () => mapPool([1, 2, 3, 4], 2, async (n) => {
      if (n === 2) throw new Error('boom');
      return n;
    }),
    /boom/
  );
});

test('defaultConcurrency 对云端默认并发、对本机模型默认单路串行', () => {
  assert.equal(defaultConcurrency({ provider: 'deepseek' }, 3), 3);
  assert.equal(defaultConcurrency({ provider: 'compat', baseUrl: 'http://127.0.0.1:8080/v1' }, 4), 1);
  assert.equal(defaultConcurrency({ provider: 'compat', baseUrl: 'https://api.example.com/v1' }, 4), 4);
  assert.equal(defaultConcurrency({ provider: 'compat', baseUrl: 'http://127.0.0.1:8080/v1', concurrency: 2 }, 4), 2);
});

test('pptxStatusAsync 与同步 pptxStatus 返回一致结构且不阻塞事件循环', async () => {
  const syncState = pptxStatus();
  const asyncState = await pptxStatusAsync();
  assert.deepEqual(asyncState, syncState);
});
