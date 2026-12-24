'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createWebServer } = require('../web.cjs');
const webPolicy = require('../web-policy.cjs');
const { parseConnection, createLocalClient } = require('../cli/pianke-client.cjs');
const { runCli } = require('../cli/pianke-cli.cjs');
const { createMcpDispatcher } = require('../cli/pianke-mcp.cjs');
const { askCollection, retrieveCollectionContext } = require('../collection.cjs');
const { fetchLocalEmbedding } = require('../search.cjs');
const { describeKeyFrames } = require('../video-vision.cjs');
const { insertFrameFigures } = require('../frame-picker.cjs');
const { renderComposedHtml } = require('../compose.cjs');
const versionHistory = require('../version-history.cjs');
const studio = require('../studio.cjs');
const { translateSubtitles } = require('../translation.cjs');

const root = path.join(__dirname, '..');
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

test('P1-1 CLI and MCP client enforce loopback-only by default and work end-to-end against web.cjs', async t => {
  assert.throws(() => parseConnection({ url: 'http://192.168.1.99:7621/?t=abc' }), /回环地址/);
  const lanOk = parseConnection({ url: 'http://192.168.1.99:7621/?t=abc', allowLan: true });
  assert.equal(lanOk.baseUrl, 'http://192.168.1.99:7621');
  assert.equal(lanOk.token, 'abc');

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pianke-cli-test-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const sampleTxt = path.join(tmpDir, 'notes.txt');
  await fsp.writeFile(sampleTxt, '第一段关于反向传播。\n\n第二段关于梯度裁剪。', 'utf8');
  const exportOut = path.join(tmpDir, 'out.md');

  const handlers = new Map([
    ['modelStatus', async () => ({ configured: true, provider: 'deepseek', model: 'deepseek-chat' })],
    ['envStatus', async () => ({ items: [{ key: 'ffmpeg', ok: true }] })],
    ['list', async () => ({
      projects: [{ id: 'p1', title: '深度学习第1讲', segments: [{ id: 's1', start: 0, end: 5, text: '梯度下降' }], notes: { text: '核心总结' } }]
    })],
    ['importOnline', async input => ({ id: 'p2', title: 'B站课程', url: input.url, segments: [{ id: 's1', start: 0, end: 3, text: '你好' }] })],
    ['importTextProject', async input => ({ id: 'p3', title: input.title, segments: [{ id: 's1', start: 0, end: 1, text: input.text }] })],
    ['generate', async (id, opts) => opts?.question
      ? { id, answers: [{ question: opts.question, text: '答案 [00:00]', citations: ['s1'] }] }
      : { id, title: '深度学习第1讲', notes: { text: '# 总结\n要点一' } }],
    ['searchLibrary', async (query, _pid, opts) => ({
      cues: 10,
      results: [{ id: 's1', projectId: 'p1', projectTitle: '深度学习第1讲', start: 12, text: '梯度下降', snippet: '梯度下降', score: 0.91, mode: opts?.mode }]
    })],
    ['askProjects', async (_anchor, input) => ({
      collectionAnswers: [{ question: input.question, text: '跨项目综合结论', citations: [{ projectId: 'p1', segmentId: 's1', time: 12 }] }]
    })],
    ['composeProject', async () => ({ markdown: '# 深度学习第1讲\n\n## 总结\n\n核心总结\n', sections: ['总结'] })]
  ]);

  const server = createWebServer({
    root,
    handlers,
    serveMedia: async () => new Response(null, { status: 404 }),
    isAllowed: webPolicy.isAllowed,
    denyReason: webPolicy.denyReason,
    port: 0
  });
  const started = await server.start();
  t.after(() => server.close());
  const connUrl = `http://127.0.0.1:${started.port}/?t=${started.token}`;

  const capture = async argv => {
    let out = '';
    let err = '';
    const code = await runCli([...argv, '--url', connUrl], {
      stdout: { write: s => { out += s; } },
      stderr: { write: s => { err += s; } }
    });
    return { code, out, err };
  };

  assert.equal((await capture(['status'])).code, 0);
  const listed = await capture(['list', '--json']);
  assert.equal(listed.code, 0);
  assert.equal(JSON.parse(listed.out)[0].id, 'p1');

  const imported = await capture(['import', 'https://www.bilibili.com/video/BV1xx411c7mD', '--subs-only']);
  assert.equal(imported.code, 0);
  assert.match(imported.out, /p2/);

  const importedFile = await capture(['import-file', sampleTxt]);
  assert.equal(importedFile.code, 0);
  assert.match(importedFile.out, /p3/);

  const summarized = await capture(['summarize', 'p1']);
  assert.equal(summarized.code, 0);
  assert.match(summarized.out, /要点一/);

  const searched = await capture(['search', '梯度下降', '--mode', 'hybrid']);
  assert.equal(searched.code, 0);
  assert.match(searched.out, /深度学习第1讲/);

  const exported = await capture(['export', 'p1', '--out', exportOut]);
  assert.equal(exported.code, 0);
  assert.match(await fsp.readFile(exportOut, 'utf8'), /核心总结/);

  // MCP stdio dispatcher checks
  const mcp = createMcpDispatcher(createLocalClient({ url: connUrl }));
  const initReply = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initReply.result.serverInfo.name, 'pianke-local-mcp');

  const toolsReply = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(toolsReply.result.tools.length, 7);

  const searchTool = await mcp.handleRequest({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'pianke_search_library', arguments: { query: '梯度下降', mode: 'hybrid' } }
  });
  assert.equal(searchTool.result.isError, undefined);
  assert.match(searchTool.result.content[0].text, /深度学习第1讲/);

  const ragTool = await mcp.handleRequest({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'pianke_ask_library', arguments: { projectIds: ['p1'], question: '总结梯度下降' } }
  });
  assert.match(ragTool.result.content[0].text, /跨项目综合结论/);

  assert.ok(fs.existsSync(path.join(root, 'docs', 'agent-skill', 'SKILL.md')));
});

test('P1-2 cross-project RAG retrieves relevant context with source timestamps and local embedding degrades cleanly', async () => {
  const makeLargeProject = (id, title, topicWord, specialIdx) => ({
    id,
    title,
    segments: Array.from({ length: 70 }, (_, i) => ({
      id: `${id}-s${i}`,
      start: i * 10,
      end: i * 10 + 8,
      text: i === specialIdx ? `关键推导：${topicWord} 与缩放点积注意力公式` : `常规过渡句编号 ${i}`
    }))
  });
  const projects = [
    makeLargeProject('projA', '课程A', 'Transformer', 35),
    makeLargeProject('projB', '课程B', 'Transformer', 50)
  ];

  const retrieved = retrieveCollectionContext({ projects, question: 'Transformer 缩放点积注意力', topK: 20 });
  assert.ok(retrieved.length > 0 && retrieved.length <= 22);
  assert.ok(retrieved.some(r => r.project.id === 'projA' && r.segment.id === 'projA-s35'));
  assert.ok(retrieved.some(r => r.project.id === 'projB' && r.segment.id === 'projB-s50'));

  let sentSegmentCount = 0;
  const ragRes = await askCollection(
    { projects, question: '对比课程A与课程B对 Transformer 的推导' },
    {
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen4',
      key: '',
      request: async (_url, init) => {
        const parsedBody = JSON.parse(init.body);
        const userPayload = JSON.parse(parsedBody.messages[1].content);
        sentSegmentCount = userPayload.subtitles.length;
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '两门课均讲解了 Transformer [05:50]', citations: [1, Math.min(2, sentSegmentCount)] }) } }]
        }), { status: 200 });
      }
    }
  );
  assert.equal(ragRes.ragUsed, true);
  assert.ok(sentSegmentCount < 140, 'RAG 应筛选高相关片段而非塞入全部 140 句');
  assert.ok(ragRes.citations.length >= 1);
  assert.equal(typeof ragRes.citations[0].time, 'number');

  // Optional local embedding helper
  const vec = await fetchLocalEmbedding('测试句子', {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'nomic-embed-text',
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] }] }), { status: 200 })
  });
  assert.equal(vec.length, 8);
  const fallbackNull = await fetchLocalEmbedding('测试句子', {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'nomic-embed-text',
    fetchImpl: async () => { throw new Error('offline'); }
  });
  assert.equal(fallbackNull, null);
});

test('P1-3 VLM illustrated notes interleave images + visual callouts and render safe HTML with relative paths', async t => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pianke-vlm-'));
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
  const frameFile = path.join(tmpDir, 'f1.jpg');
  await fsp.writeFile(frameFile, PNG_1X1);

  const captions = await describeKeyFrames(
    {
      frames: [{ id: 'f1', time: 45, path: frameFile }],
      segments: [{ id: 's1', start: 40, end: 50, text: '这里展示注意力矩阵计算图' }]
    },
    {
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'qwen-vl',
      key: '',
      request: async () => new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: JSON.stringify({ captions: [{ index: 1, title: '注意力矩阵图', detail: '幻灯片展示 QK^T / sqrt(d_k) 缩放公式。' }] }) }
        }]
      }), { status: 200 })
    }
  );
  assert.equal(captions.length, 1);
  assert.equal(captions[0].title, '注意力矩阵图');

  // Graceful degradation when unconfigured
  const degraded = await describeKeyFrames({ frames: [{ id: 'f1', time: 45, path: frameFile }] }, { provider: 'deepseek', key: '' });
  assert.deepEqual(degraded, []);

  // Interleave into Markdown under matching heading
  const md = insertFrameFigures(
    '## 注意力机制\n\n这里是字幕总结正文。',
    [{ id: 'f1', time: 45, blockIndex: 0, caption: '注意力矩阵图 (00:45)', visualText: '幻灯片展示 QK^T / sqrt(d_k) 缩放公式。' }],
    [{ title: '注意力机制' }]
  );
  assert.match(md, /!\[注意力矩阵图 \(00:45\)\]\(frames\/f1\.jpg\)/);
  assert.match(md, /> \*\*画面要点（00:45）\*\*：幻灯片展示 QK\^T \/ sqrt\(d_k\) 缩放公式。/);

  // HTML note preserves relative frames/f1.jpg and escapes XSS
  const rendered = renderComposedHtml({
    title: '<script>alert(1)</script>课程笔记',
    notes: { text: md, citations: [] }
  });
  assert.match(rendered.html, /<img src="frames\/f1\.jpg"/);
  assert.doesNotMatch(rendered.html, /<script>alert/);
});

test('P1-4 note and flashcard version history snapshots, diffs, and restores non-destructively', () => {
  const legacyProject = {
    id: 'legacy-1',
    title: '旧项目',
    prompt: '初版提示词',
    notes: { text: '第一版结论\n第二行不变', citations: ['s1'], model: 'deepseek-chat' },
    learning: { flashcards: [{ id: 'c1', question: '旧题', answer: '旧答', difficulty: 'medium' }] }
  };
  assert.deepEqual(versionHistory.listVersions(legacyProject), []);

  // Snapshot v1 before updating to v2
  let project = versionHistory.snapshotVersion(legacyProject, 'notes', { model: 'deepseek-chat' });
  project = { ...project, notes: { text: '第二版结论\n第二行不变\n新增第三行', citations: ['s1'], model: 'deepseek-reasoner' } };

  const list = versionHistory.listVersions(project, 'notes');
  assert.equal(list.length, 1);
  assert.equal(list[0].model, 'deepseek-chat');

  const diff = versionHistory.diffVersionWithCurrent(project, list[0].id);
  assert.equal(diff.removed, 1);
  assert.equal(diff.added, 2);
  assert.equal(diff.unchanged, 1);

  // Restore v1 -> automatically snapshots v2 so nothing is lost
  const restored = versionHistory.restoreVersion(project, list[0].id);
  assert.equal(restored.notes.text, '第一版结论\n第二行不变');
  assert.equal(versionHistory.listVersions(restored, 'notes').length, 2);

  // Flashcards snapshot + restore + delete
  let withCards = versionHistory.snapshotVersion(restored, 'flashcards');
  withCards = { ...withCards, learning: { flashcards: [{ id: 'c2', question: '新题', answer: '新答', difficulty: 'easy' }] } };
  const cardVersions = versionHistory.listVersions(withCards, 'flashcards');
  assert.equal(cardVersions.length, 1);
  const restoredCards = versionHistory.restoreVersion(withCards, cardVersions[0].id);
  assert.equal(restoredCards.learning.flashcards[0].question, '旧题');

  const afterDelete = versionHistory.deleteVersion(restoredCards, cardVersions[0].id);
  assert.equal(versionHistory.listVersions(afterDelete, 'flashcards').length, 1);
});

test('P1-5 subtitle QC linter and glossary-aware resumable translation work accurately', async () => {
  const segs = [
    { id: 's1', start: 0, end: 5, text: 'Backpropagation computes gradients efficiently.' },
    { id: 's2', start: 4.2, end: 4.4, text: '这是一条非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常长而且重叠又过短的字幕' },
    { id: 's3', start: 6, end: 22, text: 'Attention mechanism scales dot products.' }
  ];
  const translation = {
    s1: '后向传播计算梯度。',
    s3: ''
  };
  const qc = studio.lintSubtitles(segs, {
    translation,
    glossary: 'Backpropagation => 反向传播\nAttention => 注意力机制'
  });
  assert.equal(qc.counts.overlap, 1);
  assert.equal(qc.counts.duration, 2); // s2 too short + s3 too long
  assert.equal(qc.counts.length, 1);   // s2 too long
  assert.equal(qc.counts.missingTranslation, 2); // s2 missing + s3 empty
  assert.equal(qc.counts.glossary, 1); // s1 used 后向传播 instead of 反向传播

  // Translation with glossary + pause + resume
  const manySegs = Array.from({ length: 45 }, (_, i) => ({
    id: `m-${i}`,
    start: i * 2,
    end: i * 2 + 1.5,
    text: i === 0 ? 'Backpropagation rule' : `Sentence ${i}`
  }));
  const seenPrompts = [];
  const abortController = new AbortController();
  const pausedRes = await translateSubtitles(
    {
      segments: manySegs,
      targetLanguage: '中文',
      glossary: [{ source: 'Backpropagation', target: '反向传播' }],
      signal: abortController.signal,
      onBatchComplete: (_partial, done) => {
        if (done === 1) abortController.abort();
      }
    },
    {
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen4',
      key: '',
      request: async (_url, init) => {
        const body = JSON.parse(init.body);
        seenPrompts.push(body.messages[1].content);
        const batchLen = JSON.parse(body.messages[1].content).subtitles.length;
        const translations = Array.from({ length: batchLen }, (_, idx) => ({ number: idx + 1, text: `译文${idx + 1}` }));
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ translations }), citations: [] }) } }]
        }), { status: 200 });
      }
    }
  );
  assert.match(seenPrompts[0], /Backpropagation => 反向传播/);
  assert.equal(pausedRes.paused, true);
  assert.equal(pausedRes.completedCount, 40);

  // Resume from paused partial translations -> only translates the remaining 5 cues
  let resumedCalls = 0;
  const resumedRes = await translateSubtitles(
    {
      segments: manySegs,
      targetLanguage: '中文',
      existingTranslations: pausedRes.translations
    },
    {
      provider: 'compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen4',
      key: '',
      request: async (_url, init) => {
        resumedCalls += 1;
        const batchLen = JSON.parse(JSON.parse(init.body).messages[1].content).subtitles.length;
        assert.equal(batchLen, 5, '续译时只应翻译剩余 5 句');
        const translations = Array.from({ length: batchLen }, (_, idx) => ({ number: idx + 1, text: `续译${idx + 1}` }));
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: JSON.stringify({ translations }), citations: [] }) } }]
        }), { status: 200 });
      }
    }
  );
  assert.equal(resumedCalls, 1);
  assert.equal(resumedRes.resumed, true);
  assert.equal(resumedRes.paused, false);
  assert.equal(resumedRes.completedCount, 45);
});
