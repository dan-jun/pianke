'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  assertPublicHttpUrl,
  isXiaoyuzhouHost,
  isDirectAudioUrl,
  extractPodcastEpisode,
  importPodcastEpisode
} = require('../podcast-import.cjs');
const { extractPdfDocument, chunkPdfPages, resolvePdfPython } = require('../pdf-import.cjs');
const { askCollection } = require('../collection.cjs');
const { markdown } = require('../content.cjs');

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-general-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('podcast-import rejects private/loopback/unsafe URLs and validates public HTTP(S)', () => {
  assert.equal(assertPublicHttpUrl('https://www.xiaoyuzhoufm.com/episode/abc123'), 'https://www.xiaoyuzhoufm.com/episode/abc123');
  assert.equal(isXiaoyuzhouHost('www.xiaoyuzhoufm.com'), true);
  assert.equal(isXiaoyuzhouHost('evilxiaoyuzhoufm.com'), false);
  assert.equal(isDirectAudioUrl('https://cdn.example.com/ep1.mp3?token=1'), true);
  assert.equal(isDirectAudioUrl('https://cdn.example.com/ep1.html'), false);

  for (const bad of [
    '',
    'not-a-url',
    'file:///etc/passwd',
    'ftp://example.com/a.mp3',
    'https://user:pass@example.com/a.mp3',
    'http://127.0.0.1:7621/a.mp3',
    'http://localhost/ep',
    'https://192.168.1.10/ep',
    'https://10.0.0.5/ep',
    'https://172.16.0.1/ep',
    'https://169.254.169.254/latest',
    'http://[::1]/ep'
  ]) {
    assert.throws(() => assertPublicHttpUrl(bad), 'should reject: ' + bad);
  }
});

test('extractPodcastEpisode parses __NEXT_DATA__, og:audio, JSON-LD, and <audio>', () => {
  const nextHtml = `<html><head><title>Ignored - 小宇宙</title></head><body>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { episode: { title: 'Ep 10: 测度论', enclosure: { url: 'https://media.xyzcdn.net/ep10.m4a' }, duration: 1800 } } }
    })}</script></body></html>`;
  const nextRes = extractPodcastEpisode(nextHtml, 'https://www.xiaoyuzhoufm.com/episode/10');
  assert.equal(nextRes.title, 'Ep 10: 测度论');
  assert.equal(nextRes.audioUrl, 'https://media.xyzcdn.net/ep10.m4a');
  assert.equal(nextRes.duration, 1800);

  // og:audio with reversed attribute order and HTML entities
  const ogHtml = `<html><head>
    <meta content="https://cdn.pod.example/audio.mp3?a=1&amp;b=2" property="og:audio">
    <meta property="og:title" content="Podcast Ep &amp; Notes - 小宇宙">
  </head></html>`;
  const ogRes = extractPodcastEpisode(ogHtml, 'https://pod.example/ep/1');
  assert.equal(ogRes.audioUrl, 'https://cdn.pod.example/audio.mp3?a=1&b=2');
  assert.equal(ogRes.title, 'Podcast Ep & Notes');

  // JSON-LD fallback
  const ldHtml = `<html><head><title>LD Episode</title>
    <script type="application/ld+json">{"@type":"AudioObject","name":"JSON-LD Ep","contentUrl":"/files/ep.mp3"}</script>
  </head></html>`;
  const ldRes = extractPodcastEpisode(ldHtml, 'https://pod.example/shows/1');
  assert.equal(ldRes.audioUrl, 'https://pod.example/files/ep.mp3');
  assert.equal(ldRes.title, 'JSON-LD Ep');

  // <audio> tag fallback
  const tagHtml = '<html><body><h1>Audio Tag Ep</h1><audio controls src="https://cdn.example.org/talk.m4a"></audio></body></html>';
  assert.equal(extractPodcastEpisode(tagHtml, 'https://example.org/p').audioUrl, 'https://cdn.example.org/talk.m4a');

  // Private audio URL inside public page is blocked
  const ssrfHtml = '<html><head><meta property="og:audio" content="http://127.0.0.1/secret.mp3"></head></html>';
  assert.throws(() => extractPodcastEpisode(ssrfHtml, 'https://pod.example/ep'), /内网|本机/);

  // Missing audio URL throws friendly error
  assert.throws(() => extractPodcastEpisode('<html><body>No audio</body></html>', 'https://pod.example/ep'), /未在页面中找到/);
});

test('importPodcastEpisode streams audio, emits progress, and cleans up on abort', async t => {
  const directory = await tempDir(t);
  const progress = [];
  const res = await importPodcastEpisode('https://cdn.example.com/direct%20podcast.mp3', {
    directory,
    onProgress: info => progress.push(info),
    fetchImpl: async () => new Response(Buffer.from('ID3-fake-mp3-payload'), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '20' }
    })
  });
  assert.equal(res.title, 'direct podcast');
  assert.equal(path.extname(res.mediaPath), '.mp3');
  assert.equal((await fs.readFile(res.mediaPath, 'utf8')), 'ID3-fake-mp3-payload');
  assert.ok(progress.some(p => p.stage === 'connecting'));
  assert.ok(progress.some(p => p.stage === 'downloading' && p.percent === 100));

  // Abort cleanup
  const subDir = await tempDir(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(importPodcastEpisode('https://cdn.example.com/a.mp3', {
    directory: subDir,
    signal: controller.signal,
    fetchImpl: async () => new Response('x')
  }), /取消/);
  assert.deepEqual(await fs.readdir(subDir), []);
});

test('chunkPdfPages groups paragraphs cleanly and preserves page markers', () => {
  const segs = chunkPdfPages([
    { page: 1, text: 'First paragraph.\n\nSecond paragraph.' },
    { page: 2, text: 'A'.repeat(1200) }
  ], { maxChunkChars: 500 });
  assert.ok(segs.length >= 4);
  assert.match(segs[0].text, /^【第 1 页】First paragraph/);
  assert.match(segs[1].text, /^【第 2 页】/);
  assert.ok(segs.every((s, idx) => s.start === idx && s.end === idx + 1 && s.id));
});

test('extractPdfDocument runs real PyMuPDF (fitz) on generated PDFs and feeds cross-project Q&A', async t => {
  const dir = await tempDir(t);
  const py = resolvePdfPython();
  const hasFitz = spawnSync(py, ['-c', 'import fitz; print("ok")'], { encoding: 'utf8', windowsHide: true });
  assert.equal(hasFitz.status, 0, 'PyMuPDF (fitz) must be available in system Python');

  const normalPdf = path.join(dir, 'paper.pdf');
  const blankPdf = path.join(dir, 'blank.pdf');
  const lockedPdf = path.join(dir, 'locked.pdf');
  const badPdf = path.join(dir, 'corrupt.pdf');

  const gen = spawnSync(py, ['-c', `
import fitz, sys
doc = fitz.open()
doc.set_metadata({'title': 'Bellman Optimality Paper'})
p1 = doc.new_page()
p1.insert_text((72, 72), 'Page 1: Value iteration converges under contraction mapping with discount factor gamma.')
p2 = doc.new_page()
p2.insert_text((72, 72), 'Page 2: Policy iteration alternates between evaluation and improvement.')
doc.save(sys.argv[1])
doc.close()

blank = fitz.open()
blank.new_page()
blank.save(sys.argv[2])
blank.close()

locked = fitz.open()
lp = locked.new_page()
lp.insert_text((72, 72), 'Secret text')
locked.save(sys.argv[3], encryption=fitz.PDF_ENCRYPT_AES_256, owner_pw='owner', user_pw='user123')
locked.close()
`, normalPdf, blankPdf, lockedPdf], { encoding: 'utf8', windowsHide: true });
  assert.equal(gen.status, 0, gen.stderr);
  await fs.writeFile(badPdf, 'not-a-pdf-header');

  const extracted = await extractPdfDocument(normalPdf);
  assert.equal(extracted.title, 'Bellman Optimality Paper');
  assert.equal(extracted.pageCount, 2);
  assert.equal(extracted.segments.length, 2);
  assert.match(extracted.segments[0].text, /【第 1 页】.*Value iteration/);
  assert.match(extracted.segments[1].text, /【第 2 页】.*Policy iteration/);

  // Unified project format works with markdown() and cross-project askCollection()
  const pdfProject = {
    id: 'pdf-1',
    title: extracted.title,
    segments: extracted.segments,
    notes: { text: 'Summary of contraction mapping.', citations: [extracted.segments[0].id] },
    answers: []
  };
  const md = markdown(pdfProject);
  assert.match(md, /# Bellman Optimality Paper/);
  assert.match(md, /Value iteration/);

  const videoProject = {
    id: 'vid-1',
    title: 'RL Lecture',
    segments: [{ id: 'v1', start: 0, end: 5, text: 'Discount factor gamma controls future rewards.' }]
  };
  const qa = await askCollection(
    { projects: [pdfProject, videoProject], question: 'What is gamma?' },
    {
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen-test',
      request: async () => new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: JSON.stringify({ text: 'Gamma is the discount factor.', citations: [1, 3] }) }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
  );
  assert.match(qa.text, /discount factor/);
  assert.equal(qa.citations.length, 2);
  assert.deepEqual(qa.citations.map(c => c.projectId).sort(), ['pdf-1', 'vid-1']);

  // Error cases
  await assert.rejects(extractPdfDocument(blankPdf), /纯扫描图片型 PDF|没有可提取/);
  await assert.rejects(extractPdfDocument(lockedPdf), /密码保护/);
  await assert.rejects(extractPdfDocument(badPdf), /无法打开 PDF/);
  await assert.rejects(extractPdfDocument(path.join(dir, 'missing.pdf')), /找不到有效的 PDF/);
  await assert.rejects(extractPdfDocument(path.join(dir, 'file.txt')), /只支持导入 \.pdf/);

  // Chinese directory + filename on Windows
  const cnDir = path.join(dir, '中文论文目录');
  await fs.mkdir(cnDir);
  const cnPdf = path.join(cnDir, '强化学习笔记.pdf');
  await fs.copyFile(normalPdf, cnPdf);
  const cnExtracted = await extractPdfDocument(cnPdf);
  assert.equal(cnExtracted.title, 'Bellman Optimality Paper');
  assert.equal(cnExtracted.segments.length, 2);
});

test('podcast-import blocks redirect-based SSRF and IPv4-mapped IPv6 addresses before following', async t => {
  for (const bad of ['http://[::ffff:127.0.0.1]/ep', 'http://[0:0:0:0:0:0:0:1]/ep']) {
    assert.throws(() => assertPublicHttpUrl(bad), /内网|本机/);
  }
  const directory = await tempDir(t);
  const requestedUrls = [];
  await assert.rejects(importPodcastEpisode('https://public-podcast.example/ep/1', {
    directory,
    fetchImpl: async target => {
      requestedUrls.push(target);
      return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:7621/secret.mp3' } });
    }
  }), /内网|本机/);
  assert.deepEqual(requestedUrls, ['https://public-podcast.example/ep/1']);
  assert.deepEqual(await fs.readdir(directory), []);
});
