'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { diffNew, fetchFeed, parseFeed } = require('../feed.cjs');

const formats = [
  {
    name: 'RSS',
    type: 'application/rss+xml',
    wrap: items => `<rss version="2.0"><channel><title>课程更新</title>${items}</channel></rss>`,
    first: '<item><guid>A</guid><title>第一讲 &amp; 介绍</title><link><![CDATA[https://example.org/1?课程=一&literal=&amp;]]></link></item>',
    duplicate: '<item><guid>A</guid><title>重复条目</title></item>',
    added: '<item><guid>B</guid><title>第二讲</title><link>https://example.org/2?课程=二&amp;part=&#50;</link></item>',
    empty: '<item></item>',
    firstLink: 'https://example.org/1?课程=一&literal=&amp;',
    addedLink: 'https://example.org/2?课程=二&part=2'
  },
  {
    name: 'Atom',
    type: 'application/atom+xml',
    wrap: items => `<feed xmlns="http://www.w3.org/2005/Atom"><title>课程更新</title>${items}</feed>`,
    first: '<entry><id>A</id><title>第一讲 &amp; 介绍</title><link rel="alternate" href="https://example.org/1?课程=&#x4E00;&amp;part=1"/></entry>',
    duplicate: '<entry><id>A</id><title>重复条目</title></entry>',
    added: '<entry><id>B</id><title>第二讲</title><link href="https://example.org/2?课程=二&amp;part=2"/></entry>',
    empty: '<entry></entry>',
    firstLink: 'https://example.org/1?课程=一&part=1',
    addedLink: 'https://example.org/2?课程=二&part=2'
  }
];

test('parses CDATA links literally and decodes entities in ordinary links', () => {
  for (const format of formats) {
    const feed = parseFeed(format.wrap(format.first + format.added));
    assert.deepEqual(feed.items.map(item => item.link), [format.firstLink, format.addedLink]);
  }
});

test('reports each unseen ID once, keeping the first occurrence in feed order', () => {
  const first = { id: 'A', title: '第一讲' };
  const added = { id: 'B', title: '第二讲' };
  const duplicate = { id: 'A', title: '重复条目' };
  assert.deepEqual(diffNew([], [first, duplicate]), [first]);
  assert.deepEqual(diffNew(['old'], [{ id: 'old' }, first, added, duplicate]), [first, added]);
});

for (const format of formats) {
  test(`${format.name} fetches and diffs successive responses from a loopback HTTP server`, async t => {
    let body = format.wrap(format.first + format.duplicate + format.empty);
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': `${format.type}; charset=utf-8` });
      response.end(body);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }));
    const url = `http://127.0.0.1:${server.address().port}/feed.xml`;

    const first = await fetchFeed(url);
    assert.equal(first.url, url);
    assert.equal(first.title, '课程更新');
    assert.deepEqual(first.items.map(item => item.id), ['A', 'A']);
    assert.deepEqual(first.items[0], { id: 'A', title: '第一讲 & 介绍', link: format.firstLink, published: '' });
    assert.deepEqual(diffNew([], first.items), [first.items[0]]);

    const seen = first.items.map(item => item.id);
    assert.deepEqual(diffNew(seen, (await fetchFeed(url)).items), []);

    body = format.wrap(format.added + format.first + format.added + format.empty);
    const updated = await fetchFeed(url);
    const fresh = diffNew(seen, updated.items);
    assert.deepEqual(fresh, [{ id: 'B', title: '第二讲', link: format.addedLink, published: '' }]);
    seen.push(...fresh.map(item => item.id));
    assert.deepEqual(diffNew(seen, (await fetchFeed(url)).items), []);

    body = format.wrap(format.empty);
    await assert.rejects(fetchFeed(url), /没有可识别的编号/);
    body = format.wrap('');
    await assert.rejects(fetchFeed(url), /没有找到可用的订阅条目/);
  });
}
