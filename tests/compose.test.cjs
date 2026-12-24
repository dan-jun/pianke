'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { composeDocument, blockOptions, BLOCKS, DEFAULT_BLOCKS } = require('../compose.cjs');

// 全关的基础选择：需要只开某几块时用它打底。
const none = Object.fromEntries(Object.keys(BLOCKS).map(key => [key, false]));

function sample() {
  return {
    title: '测试项目',
    segments: [
      { id: 's1', start: 0, end: 5, text: '第一句', marked: true },
      { id: 's2', start: 65, end: 70, text: '第二句', marked: false }
    ],
    notes: { text: '总结正文 [00:05] 带时间戳', citations: ['s2'] },
    answers: [{ question: '为什么', text: '因为', citations: ['s1'] }],
    annotations: [{ id: 'a1', time: 30, text: '随手记' }],
    learning: {
      chapters: [{ title: '第一章', summary: '章节摘要' }],
      flashcards: [{ question: '问', answer: '答', difficulty: '困难' }],
      mindMap: { title: '根', children: [{ title: '子', children: [] }] },
      visual: { text: '画面要点', citations: ['s1'] },
      article: { title: '标题', text: '文章正文', citations: [] },
      deepNote: { sections: [{ title: '节', text: '节正文', citations: ['s2'] }] }
    },
    podcast: { turns: [{ speaker: 'A', text: '甲方', }, { speaker: 'B', text: '乙方' }] }
  };
}

test('composeDocument defaults to the常见 blocks and skips empty ones', () => {
  const { markdown, sections } = composeDocument(sample());
  assert.deepEqual(sections, ['总结', '章节', '问答', '高光笔记', '时间笔记', '学习卡']);
  assert.match(markdown, /^# 测试项目\n/);
  assert.match(markdown, /## 总结/);
  assert.match(markdown, /- \[01:05\] 第二句/);
  assert.match(markdown, /## 高光笔记/);
  assert.match(markdown, /- \[00:00\] 第一句/);
  assert.match(markdown, /1\. \*\*问\*\* — 答（困难）/);
});

test('composeDocument honours an explicit block selection', () => {
  const { sections } = composeDocument(sample(), { blocks: { ...none, highlights: true } });
  assert.deepEqual(sections, ['高光笔记']);
});

test('composeDocument can strip bracketed timestamps from the summary', () => {
  const keep = composeDocument(sample()).markdown;
  assert.match(keep, /\[00:05\]/);
  const stripped = composeDocument(sample(), { stripTimestamps: true }).markdown;
  assert.doesNotMatch(stripped, /\[00:05\]/);
  assert.match(stripped, /总结正文\s+带时间戳/);
});

test('composeDocument includes optional extra blocks when asked', () => {
  const { sections, markdown } = composeDocument(sample(), {
    blocks: { ...none, mindMap: true, visual: true, article: true, deepNote: true, podcast: true, transcript: true }
  });
  assert.deepEqual(sections, ['画面摘要', '文章：标题', '深度笔记', '思维导图', '双人讲解稿', '字幕列表']);
  assert.match(markdown, /## 文章：标题/);
  assert.match(markdown, /  - 子/);
  assert.match(markdown, /\*\*讲解者 B\*\*：乙方/);
  assert.match(markdown, /\[00:01:05\] 第二句/);
});

test('composeDocument可以在字幕列表里不带时间戳', () => {
  const { markdown } = composeDocument(sample(), {
    blocks: { ...none, transcript: true },
    transcriptTimestamps: false
  });
  assert.match(markdown, /第一句\n第二句/);
  assert.doesNotMatch(markdown, /\[00:00:00\]/);
});

test('composeDocument returns an empty document when nothing is selected', () => {
  const empty = composeDocument({ title: '空项目', segments: [] }, { blocks: none });
  assert.deepEqual(empty, { markdown: '', plain: '', sections: [] });
});

test('截图块按时间笔记的顺序出图，链接可由调用方决定', () => {
  const project = {
    ...sample(),
    annotations: [
      { id: 'a1', time: 30, text: '这里讲得很好', frameId: 'frame-1' },
      { id: 'a2', time: 90, text: '', frameId: 'frame-2' },
      { id: 'a3', time: 120, text: '没有截图的笔记' }
    ]
  };
  const { sections, markdown } = composeDocument(project, { blocks: { ...none, frames: true } });
  assert.deepEqual(sections, ['截图']);
  assert.match(markdown, /!\[00:30 这里讲得很好\]\(frames\/frame-1\.jpg\)/);
  assert.match(markdown, /!\[01:30 截图\]\(frames\/frame-2\.jpg\)/);
  assert.doesNotMatch(markdown, /没有截图的笔记/, '没截图的笔记不进截图块');
  const absolute = composeDocument(project, { blocks: { ...none, frames: true }, frameLink: id => 'file:///C:/f/' + id + '.jpg' });
  assert.match(absolute.markdown, /\(file:\/\/\/C:\/f\/frame-1\.jpg\)/);
});

test('思考过程默认不导出，勾了才进，且用代码块包住', () => {
  const project = { ...sample(), notes: { ...sample().notes, reasoning: '先看字幕，再总结。' } };
  const off = composeDocument(project);
  assert.ok(!off.sections.includes('思考过程'), '默认不导出思考过程');
  const on = composeDocument(project, { blocks: { ...none, reasoning: true } });
  assert.deepEqual(on.sections, ['思考过程']);
  assert.match(on.markdown, /```text/);
  assert.match(on.markdown, /先看字幕，再总结。/);
});

test('composeDocument makes a readable plain text version', () => {
  const { plain } = composeDocument(sample());
  assert.match(plain, /^测试项目\n/);
  assert.doesNotMatch(plain, /^#{1,6} /m);
  assert.doesNotMatch(plain, /\*\*/);
  assert.match(plain, /· \[00:00\] 第一句/);
});

test('composeDocument rejects a missing project', () => {
  assert.throws(() => composeDocument(null), /没有可导出的项目/);
});

test('blockOptions fills defaults and rejects garbage', () => {
  assert.deepEqual(blockOptions(undefined), DEFAULT_BLOCKS);
  assert.deepEqual(blockOptions({ summary: false }), { ...DEFAULT_BLOCKS, summary: false });
  assert.throws(() => blockOptions('nope'), /导出内容的选择无效/);
  assert.ok(Object.keys(BLOCKS).every(key => typeof BLOCKS[key].label === 'string'));
});

test('composeDocument 重写总结里的 frames 链接并支持在截图块包含 notes.frames', () => {
  const frameId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const project = {
    ...sample(),
    notes: {
      text: `正文\n\n![关键画面 00:12](frames/${frameId}.jpg)`,
      citations: [],
      frames: [{ id: frameId, time: 12, caption: '关键画面 00:12' }]
    }
  };
  const preview = composeDocument(project, {
    blocks: { ...none, summary: true },
    frameLink: id => 'file:///C:/frames/' + id + '.jpg'
  });
  assert.match(preview.markdown, /file:\/\/\/C:\/frames\/aaaaaaaa-1111-4111-8111-111111111111\.jpg/);
  assert.doesNotMatch(preview.markdown, /\(frames\/aaaaaaaa/);

  const onlyFrames = composeDocument(project, {
    blocks: { ...none, frames: true },
    frameLink: id => 'custom/' + id + '.jpg'
  });
  assert.deepEqual(onlyFrames.sections, ['截图']);
  assert.match(onlyFrames.markdown, /!\[关键画面 00:12\]\(custom\/aaaaaaaa-1111-4111-8111-111111111111\.jpg\)/);
});

test('content.markdown 直接将 notes.frames 引用替换为 _files 目标路径', () => {
  const { markdown } = require('../content.cjs');
  const frameId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const out = markdown({
    title: '测试',
    segments: [],
    answers: [],
    notes: {
      text: `要点\n\n![关键画面 00:20](frames/${frameId}.jpg)`,
      citations: [],
      frames: [{ id: frameId, time: 20, caption: '关键画面 00:20' }]
    }
  }, { [frameId]: `测试_files/${frameId}.jpg` });
  assert.match(out, new RegExp(`测试_files/${frameId}\\.jpg`));
  assert.doesNotMatch(out, new RegExp(`\\(frames/${frameId}\\.jpg\\)`));
});
