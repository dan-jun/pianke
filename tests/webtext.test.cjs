'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { extractReadableText, decodeEntities, assertPublicUrl, fetchWebText } = require('../webtext.cjs');

const page = `<!doctype html><html><head><title>示例 &amp; 文章</title>
<style>.x{color:red}</style><script>var leak = 1;</script></head>
<body><nav><a href="/">首页</a></nav>
<h1>正文标题</h1>
<p>第一段内容，讲清楚背景和动机。</p>
<p>第二段内容，给出方法与结果。</p>
<ul><li>要点甲</li><li>要点乙</li></ul>
<footer>版权所有</footer></body></html>`;

test('decodes the common entities plus numeric ones', () => {
  assert.equal(decodeEntities('a &amp; b &lt;c&gt; &#65; &#x4e2d; &nbsp;'), 'a & b <c> A 中  ');
  assert.equal(decodeEntities('&unknown;'), '&unknown;');
});

test('extracts title and paragraphs, dropping scripts, styles and chrome', () => {
  const result = extractReadableText(page);
  assert.equal(result.title, '示例 & 文章');
  assert.ok(result.paragraphs.includes('第一段内容，讲清楚背景和动机。'));
  assert.ok(result.paragraphs.includes('第二段内容，给出方法与结果。'));
  assert.ok(result.paragraphs.some(line => line.includes('要点甲')));
  assert.ok(!result.text.includes('var leak'));
  assert.ok(!result.text.includes('color:red'));
  assert.ok(!result.text.includes('版权所有'), 'footer is dropped');
  assert.ok(!result.text.includes('首页'), 'nav is dropped');
  assert.match(result.text, /第一段内容[\s\S]*第二段内容/);
});

test('falls back to h1 or a placeholder title', () => {
  assert.equal(extractReadableText('<html><body><h1>只有 h1</h1><p>段落内容够长就可以了</p></body></html>').title, '只有 h1');
  assert.equal(extractReadableText('<html><body><p>段落内容够长就可以了</p></body></html>').title, '网页内容');
});

test('short fragments and empty pages produce no paragraphs', () => {
  assert.deepEqual(extractReadableText('').paragraphs, []);
  assert.deepEqual(extractReadableText('<p>a</p><p>b</p>').paragraphs, []);
});

test('paragraph count is capped', () => {
  const many = Array.from({ length: 600 }, (_, index) => `<p>这是第 ${index} 段足够长的正文内容</p>`).join('');
  assert.equal(extractReadableText(`<html><body>${many}</body></html>`).paragraphs.length, 400);
});

test('assertPublicUrl 拦截本机/内网 IPv4、IPv6、尾随点域名与凭据地址', () => {
  for (const bad of [
    'http://localhost/secret',
    'http://localhost./secret',
    'http://sub.localhost/secret',
    'http://foo.local./secret',
    'http://0.1.2.3/secret',
    'http://127.0.0.1:8080/a',
    'http://10.0.0.1/a',
    'http://192.168.1.1/a',
    'http://169.254.169.254/latest/meta-data',
    'http://172.16.0.5/a',
    'http://[::1]/a',
    'http://[::ffff:127.0.0.1]/a',
    'http://[fe80::1]/a',
    'http://[fd00::1]/a'
  ]) {
    assert.throws(() => assertPublicUrl(bad), /内网/);
  }
  assert.throws(() => assertPublicUrl('https://user:pass@example.com/a'), /用户名或密码/);
  assert.throws(() => assertPublicUrl('file:///etc/passwd'), /http/);
  assert.equal(assertPublicUrl('https://example.com/post').hostname, 'example.com');
});

test('fetchWebText 使用 manual 逐跳校验重定向并拦截 SSRF 跳板与流式超限正文', async () => {
  // 1) 302 重定向到 127.0.0.1 必须被拦截（redirect: 'manual'）
  const ssrfRedirectFetch = async (_url, opts) => {
    assert.equal(opts.redirect, 'manual');
    return {
      status: 302,
      ok: false,
      headers: new Headers({ location: 'http://127.0.0.1/admin' }),
      body: { cancel: async () => {} }
    };
  };
  await assert.rejects(fetchWebText('https://example.com/jump', { fetchImpl: ssrfRedirectFetch }), /内网/);

  // 2) 重定向次数过多（>5 跳）必须报错
  let hopCount = 0;
  const loopFetch = async () => {
    hopCount += 1;
    return {
      status: 302,
      ok: false,
      headers: new Headers({ location: `https://example.com/hop-${hopCount}` }),
      body: { cancel: async () => {} }
    };
  };
  await assert.rejects(fetchWebText('https://example.com/start', { fetchImpl: loopFetch }), /重定向次数过多/);

  // 3) 合法公网 302 重定向可正常跟随并读取正文
  let call = 0;
  const okRedirectFetch = async url => {
    call += 1;
    if (call === 1) {
      return { status: 301, ok: false, headers: new Headers({ location: 'https://example.org/final' }), body: { cancel: async () => {} } };
    }
    assert.equal(url, 'https://example.org/final');
    return new Response('<html><body><p>公开文章正文内容足够长。</p></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' }
    });
  };
  const okRes = await fetchWebText('https://example.com/old', { fetchImpl: okRedirectFetch });
  assert.match(okRes.html, /公开文章正文内容/);

  // 4) 流式 4MB 上限：未读完超长流即提前中止并取消 reader，不全文缓冲
  let chunksPulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    }
  });
  const bigStreamFetch = async () => new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  await assert.rejects(
    fetchWebText('https://example.com/huge', { fetchImpl: bigStreamFetch, maxBytes: 4096 }),
    /超过 4MB/
  );
  assert.equal(cancelled, true);
  assert.ok(chunksPulled <= 6, `应在超限后立即中断流读取，实际拉取 ${chunksPulled} 块`);
});
