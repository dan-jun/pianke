'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const router = require('../router.js');

test('an empty address lands on the content workspace', () => {
  for (const input of ['', '#', '#/', '/', null, undefined]) {
    const route = router.parse(input);
    assert.equal(route.page, 'content', 'input ' + String(input));
    assert.equal(route.id, null);
    assert.equal(route.known, true);
  }
});

test('a page key keeps its id and query', () => {
  const route = router.parse('#/content/abc-123?tab=qa');
  assert.equal(route.page, 'content');
  assert.equal(route.id, 'abc-123');
  assert.deepEqual(route.query, { tab: 'qa' });
  assert.equal(route.hash, '#/content/abc-123?tab=qa');
});

test('address prefixes are optional and repeated slashes are ignored', () => {
  const expected = { page: 'studio', id: null };
  for (const input of ['#/studio', '/studio', 'studio', '//studio//']) {
    const route = router.parse(input);
    assert.equal(route.page, expected.page, 'input ' + input);
    assert.equal(route.id, expected.id, 'input ' + input);
  }
});

test('an unknown page falls back to content but is reported', () => {
  const route = router.parse('#/no-such-page/x');
  assert.equal(route.page, 'content');
  assert.equal(route.requested, 'no-such-page');
  assert.equal(route.known, false);
  assert.equal(route.id, null);
});

test('the embed page keeps playback bounds and the loop flag', () => {
  const route = router.parse('#/embed/p1?start=12.5&end=30&loop=1');
  assert.equal(route.page, 'embed');
  assert.equal(route.id, 'p1');
  assert.deepEqual(route.query, { start: '12.5', end: '30', loop: '1' });
});

test('percent-encoded ids survive a round trip', () => {
  const id = '项目 一/二';
  const route = router.parse(router.href('content', id));
  assert.equal(route.id, id);
  assert.equal(route.hash, router.href('content', id));
});

test('href drops empty query values and unknown pages', () => {
  assert.equal(router.href('studio'), '#/studio');
  assert.equal(router.href('studio', null, { a: '', b: '2' }), '#/studio?b=2');
  assert.equal(router.href('nope', 'x'), '#/content/x');
});

test('every registered page is addressable and labelled', () => {
  const pages = router.pages();
  assert.ok(Object.keys(pages).length >= 19, 'expected the full page set');
  for (const [key, meta] of Object.entries(pages)) {
    assert.equal(router.isPage(key), true, key);
    assert.equal(typeof meta.label, 'string');
    assert.ok(meta.label.trim().length > 0, key + ' has no label');
    assert.equal(router.parse('#/' + key).page, key);
    assert.equal(router.parse('#/' + key).known, true);
  }
});

test('malformed escapes do not throw', () => {
  const route = router.parse('#/content/%E0%A4%A');
  assert.equal(route.page, 'content');
  assert.equal(typeof route.id, 'string');
});
