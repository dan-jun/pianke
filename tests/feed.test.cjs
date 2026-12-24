'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { parseFeed, fetchFeed, diffNew, decodeEntities } = require('../feed.cjs');

const rss = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <title>课程更新</title>
  <item><title>第一讲 &amp; 介绍</title><link>https://example.com/a</link><guid>a</guid><pubDate>Mon, 02 Jan 2023 10:00:00 GMT</pubDate></item>
  <item><title><![CDATA[第二讲 <入门>]]></title><link>https://example.com/b</link><guid>b</guid></item>
</channel></rss>`;

const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015">
  <title>频道</title>
  <entry><title>视频一</title><link rel="alternate" href="https://example.com/v1"/><id>yt:video:1</id><published>2023-02-03T04:05:06Z</published></entry>
  <entry><title>视频二</title><link rel="alternate" href="https://example.com/v2"/><id>yt:video:2</id><updated>2023-03-03T04:05:06Z</updated></entry>
</feed>`;

function serve(body, status = 200, headers = {}) {
  const server = http.createServer((request, response) => {
    response.writeHead(status, { 'content-type': 'application/atom+xml', ...headers });
    response.end(body);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/feed.xml` })));
}

test('decodes entities including numeric ones', () => {
  assert.equal(decodeEntities('a&amp;b &lt;c&gt; &#39;d&#39; &#x4E2D;'), "a&b <c> 'd' 中");
  assert.equal(decodeEntities('&unknown; stays'), '&unknown; stays');
});

test('parses RSS items with entities and CDATA', () => {
  const feed = parseFeed(rss);
  assert.equal(feed.title, '课程更新');
  assert.equal(feed.items.length, 2);
  assert.deepEqual(feed.items[0], {
    id: 'a', title: '第一讲 & 介绍', link: 'https://example.com/a', published: '2023-01-02T10:00:00.000Z'
  });
  assert.equal(feed.items[1].title, '第二讲 <入门>');
  assert.equal(feed.items[1].published, '');
});

test('parses Atom entries and keeps the video link', () => {
  const feed = parseFeed(atom);
  assert.equal(feed.title, '频道');
  assert.deepEqual(feed.items.map(item => [item.id, item.title, item.link]), [
    ['yt:video:1', '视频一', 'https://example.com/v1'],
    ['yt:video:2', '视频二', 'https://example.com/v2']
  ]);
  assert.equal(feed.items[1].published, '2023-03-03T04:05:06.000Z');
});

test('limits items and rejects useless input', () => {
  assert.equal(parseFeed(rss, { limit: 1 }).items.length, 1);
  assert.throws(() => parseFeed(''), /为空/);
  assert.throws(() => parseFeed('<html>nothing</html>'), /没有找到可用的订阅条目/);
  assert.throws(() => parseFeed('<rss><channel><item></item></channel></rss>'), /没有可识别的编号/);
});

test('only entries that were absent before count as new', () => {
  assert.deepEqual(diffNew(['a'], [{ id: 'a' }, { id: 'b' }]).map(item => item.id), ['b']);
  assert.deepEqual(diffNew([], [{ id: 'a' }]).map(item => item.id), ['a']);
  assert.deepEqual(diffNew(['a', 'b'], [{ id: 'a' }]), []);
  assert.deepEqual(diffNew(undefined, null), []);
});

test('fetches a feed from a local server', async t => {
  const { server, url } = await serve(atom);
  t.after(() => server.close());
  const feed = await fetchFeed(url);
  assert.equal(feed.items.length, 2);
  assert.equal(feed.url, url);
  const missing = await serve('nope', 404);
  t.after(() => missing.server.close());
  await assert.rejects(fetchFeed(missing.url), /404/);
  await assert.rejects(fetchFeed('ftp://example.com/feed'), /http 或 https/);
  await assert.rejects(fetchFeed('not a url'), /有效的订阅地址/);
});

test('refuses an oversized feed and a hanging server', async t => {
  const huge = await serve('<rss><item><guid>x</guid></item></rss>', 200, { 'content-length': String(4 * 1024 * 1024) });
  t.after(() => huge.server.close());
  await assert.rejects(fetchFeed(huge.url), /过大/);

  const slow = http.createServer(() => { /* never answers */ });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  t.after(() => slow.close());
  await assert.rejects(fetchFeed(`http://127.0.0.1:${slow.address().port}/`, { timeoutMs: 150 }), /超时/);
});
