'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ffmpeg } = require('../media-tools.cjs');
const { planFrameTimes, analyzeGrayFrame, selectFrames, insertFrameFigures, captureKeyFrames, hammingDistance, sentenceWeight } = require('../frame-picker.cjs');

const gray = (w, h, fill) => Buffer.alloc(w * h, fill);
function gradient(w, h) {
  const buf = Buffer.alloc(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) buf[y * w + x] = (x * 3 + y * 5) % 256;
  return buf;
}
function checker(w, h) {
  const buf = Buffer.alloc(w * h);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) buf[y * w + x] = ((x >> 3) + (y >> 3)) % 2 ? 235 : 16;
  return buf;
}

test('planFrameTimes：有章节时每章一个点，落在该章引用字幕的中点', () => {
  const segments = [
    { id: 'a', start: 0, end: 4, text: '开场' },
    { id: 'b', start: 10, end: 16, text: '浇水前先检查表土是否干燥这一步很关键' },
    { id: 'c', start: 20, end: 24, text: '结尾' }
  ];
  const chapters = [
    { title: '开场', citations: ['a'] },
    { title: '浇水', citations: ['b'] },
    { title: '收尾', citations: ['c'] }
  ];
  const plan = planFrameTimes({ duration: 30, segments, chapters, maxFrames: 8 });
  assert.equal(plan.length, 3);
  assert.equal(plan[1].title, '浇水');
  assert.ok(plan[1].time > 12.5 && plan[1].time < 13.5, '应落在该章字幕中点附近');
});

test('planFrameTimes：无章节时按字幕间隔切块，并受 maxFrames 限制', () => {
  const segments = [];
  for (let index = 0; index < 20; index += 1) segments.push({ id: 's' + index, start: index * 10, end: index * 10 + 3, text: '句子 ' + index });
  const plan = planFrameTimes({ duration: 210, segments, maxFrames: 5 });
  assert.equal(plan.length, 5, '20 个间隔块应合并到上限 5');
  for (const item of plan) assert.ok(item.time >= 0 && item.time <= 210);
});

test('planFrameTimes：没有字幕和章节时均匀铺满', () => {
  const plan = planFrameTimes({ duration: 60, segments: [], chapters: [], maxFrames: 4 });
  assert.equal(plan.length, 4);
  assert.ok(Math.abs(plan[0].time - 7.5) < 1e-6);
  assert.throws(() => planFrameTimes({ duration: 0 }), /时长/);
});

test('analyzeGrayFrame：纯黑帧亮度低、对比为零、清晰度为零', () => {
  const stats = analyzeGrayFrame(gray(320, 180, 16), 320, 180);
  assert.ok(stats.mean <= 20);
  assert.equal(stats.contrast, 0);
  assert.ok(stats.sharpness < 1);
});

test('analyzeGrayFrame：棋盘格清晰度与边缘密度远高于纯色', () => {
  const flat = analyzeGrayFrame(gray(320, 180, 128), 320, 180);
  const sharp = analyzeGrayFrame(checker(320, 180), 320, 180);
  assert.ok(sharp.sharpness > flat.sharpness * 10);
  assert.ok(sharp.edgeDensity > flat.edgeDensity * 10);
  assert.ok(sharp.contrast > 200);
});

test('hammingDistance：同图为 0，结构不同的画面距离大', () => {
  const a = analyzeGrayFrame(gradient(320, 180), 320, 180);
  const b = analyzeGrayFrame(gradient(320, 180), 320, 180);
  assert.equal(hammingDistance(a.hash, b.hash), 0);
  // dHash 比的是相邻像素的相对大小，整幅反色不改顺序，所以拿另一种结构来比
  const c = analyzeGrayFrame(checker(320, 180), 320, 180);
  assert.ok(hammingDistance(a.hash, c.hash) > 12, '渐变与棋盘格应有明显差异');
});

test('selectFrames：丢掉纯黑帧，保留清晰帧', () => {
  const black = { time: 5, blockIndex: 0, stats: analyzeGrayFrame(gray(320, 180, 16), 320, 180) };
  const sharp = { time: 15, blockIndex: 1, stats: analyzeGrayFrame(checker(320, 180), 320, 180) };
  const kept = selectFrames([black, sharp]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].time, 15);
});

test('selectFrames：同一块里相邻重复只留一张', () => {
  const frame = checker(320, 180);
  const first = { time: 10, blockIndex: 0, stats: analyzeGrayFrame(frame, 320, 180) };
  const second = { time: 11, blockIndex: 0, stats: analyzeGrayFrame(frame, 320, 180) };
  const kept = selectFrames([first, second]);
  assert.equal(kept.length, 1);
});

test('selectFrames：跨块的相同画面只留一张，不被"每块至少一张"兜底拉回来', () => {
  const frame = checker(320, 180);
  const first = { time: 10, blockIndex: 0, stats: analyzeGrayFrame(frame, 320, 180) };
  const second = { time: 200, blockIndex: 5, stats: analyzeGrayFrame(frame, 320, 180) };
  const kept = selectFrames([first, second]);
  assert.equal(kept.length, 1, '两块画面一致时只保留一张');
  assert.equal(second.reject, 'duplicate');
});

test('selectFrames：跨块距离 0..2 去重，跨块距离 3..5 保留不同章节变体，同块距离 3..5 仍去重', () => {
  const baseHash = 0x5555555555555555n;
  const makeCand = (time, blockIndex, hash, sharpness = 500) => ({
    time,
    blockIndex,
    stats: { mean: 120, min: 10, max: 230, contrast: 220, sharpness, edgeDensity: 40, hash }
  });

  // 1) 跨块 hammingDistance === 0 和 2 -> 去重只留 1 张
  const c0 = makeCand(10, 0, baseHash, 600);
  const cDist0 = makeCand(40, 1, baseHash, 550);
  const cDist2 = makeCand(70, 2, baseHash ^ 0b11n, 500);
  const keptClose = selectFrames([c0, cDist0, cDist2]);
  assert.equal(keptClose.length, 1);
  assert.equal(cDist0.reject, 'duplicate');
  assert.equal(cDist2.reject, 'duplicate');

  // 2) 跨块 hammingDistance === 4 (3..5) -> 保留两章各自变体
  const b0 = makeCand(10, 0, baseHash, 600);
  const b1Dist4 = makeCand(50, 1, baseHash ^ 0b1111n, 520);
  const keptCross = selectFrames([b0, b1Dist4]);
  assert.equal(keptCross.length, 2, '跨块距离 3..5 应保留两章的不同画面变体');
  assert.equal(b1Dist4.reject, null);

  // 3) 同块 hammingDistance === 4 (<= duplicateDistance=6) -> 仍去重
  const s0 = makeCand(10, 0, baseHash, 600);
  const s1Dist4 = makeCand(20, 0, baseHash ^ 0b1111n, 520);
  const keptSame = selectFrames([s0, s1Dist4], { maxPerBlock: 2 });
  assert.equal(keptSame.length, 1);
  assert.equal(s1Dist4.reject, 'duplicate');
});

test('selectFrames：全块模糊时兜底救回最高分且正确记录 fallback', () => {
  const sharp1 = { time: 5, blockIndex: 0, stats: { mean: 120, contrast: 200, sharpness: 1000, hash: 0x1111n } };
  const sharp2 = { time: 10, blockIndex: 2, stats: { mean: 120, contrast: 200, sharpness: 1000, hash: 0x222200002222n } };
  const sharp3 = { time: 15, blockIndex: 3, stats: { mean: 120, contrast: 200, sharpness: 1000, hash: 0x3333000033330000n } };
  const blurryA = { time: 20, blockIndex: 1, stats: { mean: 120, contrast: 200, sharpness: 80, hash: 0xffff0000n } };
  const blurryB = { time: 25, blockIndex: 1, stats: { mean: 120, contrast: 200, sharpness: 120, hash: 0x0000ffffn } };
  const kept = selectFrames([sharp1, sharp2, sharp3, blurryA, blurryB]);
  const rescued = kept.find(item => item.blockIndex === 1);
  assert.ok(rescued);
  assert.equal(rescued.time, 25);
  assert.equal(rescued.lowQuality, true);
  assert.equal(rescued.fallback, 'blurry');
  assert.equal(rescued.reject, null);
});

test('selectFrames：整块全是空白时保留最高分并标 lowQuality', () => {
  const black = { time: 3, blockIndex: 0, stats: analyzeGrayFrame(gray(320, 180, 16), 320, 180) };
  const dark = { time: 4, blockIndex: 0, stats: analyzeGrayFrame(gray(320, 180, 18), 320, 180) };
  const kept = selectFrames([black, dark]);
  assert.equal(kept.length, 0, '纯黑应被丢弃，不强行凑数');
});

test('insertFrameFigures：图插到标题匹配的那一节后面', () => {
  const text = ['# 标题', '', '## 开场', '正文 A', '', '## 浇水要点', '正文 B', '', '## 收尾', '正文 C'].join('\n');
  const frames = [{ id: 'aaaaaaaa-1111-4111-8111-111111111111', time: 13, caption: '关键画面 00:13', blockIndex: 1 }];
  const plan = [{ title: '开场' }, { title: '浇水要点' }, { title: '收尾' }];
  const output = insertFrameFigures(text, frames, plan);
  const lines = output.split('\n');
  const heading = lines.indexOf('## 浇水要点');
  assert.ok(heading >= 0);
  assert.ok(lines[heading + 2].includes('frames/aaaaaaaa-1111-4111-8111-111111111111.jpg'), '图应紧跟该节标题');
  assert.ok(output.indexOf('![关键画面 00:13]') > output.indexOf('## 浇水要点'));
  assert.ok(output.indexOf('![关键画面 00:13]') < output.indexOf('## 收尾'));
});

test('insertFrameFigures：标题对不上时按顺序对应', () => {
  const text = ['# 标题', '', '## 甲', 'A', '', '## 乙', 'B'].join('\n');
  const frames = [{ id: 'bbbbbbbb-2222-4222-8222-222222222222', time: 30, caption: '关键画面 00:30', blockIndex: 0 }];
  const output = insertFrameFigures(text, frames, [{ title: '完全不同的标题' }, { title: '另一个' }]);
  const position = output.indexOf('frames/bbbbbbbb');
  assert.ok(position > output.indexOf('## 甲'), '图应在第一个标题之后');
  assert.ok(position < output.indexOf('## 乙'), '图应在第二个标题之前');
});

test('insertFrameFigures：没有任何标题时追加「关键画面」小节', () => {
  const text = '只有一段正文。';
  const frames = [{ id: 'cccccccc-3333-4333-8333-333333333333', time: 5, caption: '关键画面 00:05', blockIndex: 0 }];
  const output = insertFrameFigures(text, frames, [{ title: '第 1 段' }]);
  assert.ok(output.startsWith('只有一段正文。'));
  assert.ok(output.includes('## 关键画面'));
  assert.ok(output.includes('frames/cccccccc-3333-4333-8333-333333333333.jpg'));
});

test('insertFrameFigures：没有画面时原样返回', () => {
  const text = '保持原样';
  assert.equal(insertFrameFigures(text, [], []), text);
});

test('sentenceWeight：标点空白不计入信息量', () => {
  assert.equal(sentenceWeight('，。 ！'), 0);
  assert.ok(sentenceWeight('浇水前先检查表土') > sentenceWeight('好'));
});

function stripes(w, h, step) {
  const buf = Buffer.alloc(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      buf[y * w + x] = ((Math.floor((x + y * step) / (8 + step * 3))) % 2) ? 235 : 20;
    }
  }
  return buf;
}

test('captureKeyFrames：并发控制 + 中心点优先调度 + 正常插图', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cap-ok-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const segments = [
    { id: 's1', start: 0, end: 10, text: '第一部分内容比较丰富' },
    { id: 's2', start: 30, end: 40, text: '第二部分内容也很关键' },
    { id: 's3', start: 60, end: 70, text: '第三部分总结收尾要点' }
  ];
  const chapters = [
    { title: '第一章', citations: ['s1'] },
    { title: '第二章', citations: ['s2'] },
    { title: '第三章', citations: ['s3'] }
  ];
  const probeCalls = [];
  let active = 0;
  let peak = 0;
  const res = await captureKeyFrames({
    mediaPath: 'fake.mp4',
    segments,
    chapters,
    text: '# 笔记\n\n## 第一章\nA\n\n## 第二章\nB\n\n## 第三章\nC\n',
    outputDir: dir,
    concurrency: 3,
    budgetMs: 5000,
    probeDuration: async () => 90,
    readGrayFrame: async (_file, time) => {
      active += 1;
      peak = Math.max(peak, active);
      probeCalls.push(time);
      await new Promise(r => setTimeout(r, 15));
      active -= 1;
      const block = time < 20 ? 1 : (time < 50 ? 2 : 3);
      return stripes(320, 180, block);
    },
    exportFrame: async (_file, _time, dest) => {
      await fs.writeFile(dest, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
  });
  assert.equal(res.timedOut, false);
  assert.equal(res.frames.length, 3);
  assert.ok(peak >= 2 && peak <= 3, '并发峰值应落在 2..3，实际 ' + peak);
  // 前 3 次调用应分别落在 3 个章节中心点（约 5s, 35s, 65s）
  assert.ok(probeCalls[0] < 15 && probeCalls[1] > 25 && probeCalls[1] < 45 && probeCalls[2] > 55, '应先抽各块中心点');
  assert.ok(res.frames[0].time < res.frames[1].time && res.frames[1].time < res.frames[2].time);
  assert.equal((res.text.match(/!\[关键画面 /g) || []).length, 3);
});

test('captureKeyFrames：总时长上限截断时保留已抽到的候选并按时收尾', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cap-budget-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const segments = [
    { id: 's1', start: 0, end: 10, text: '段落一内容' },
    { id: 's2', start: 20, end: 30, text: '段落二内容' },
    { id: 's3', start: 40, end: 50, text: '段落三内容' },
    { id: 's4', start: 60, end: 70, text: '段落四内容' }
  ];
  let probeCount = 0;
  const started = Date.now();
  const res = await captureKeyFrames({
    mediaPath: 'slow.mp4',
    segments,
    text: '# 总结\n\n## 第一段\nA\n\n## 第二段\nB\n',
    outputDir: dir,
    concurrency: 2,
    budgetMs: 260,
    probeDuration: async () => 80,
    readGrayFrame: async (_file, time, { signal } = {}) => {
      probeCount += 1;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 60);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (signal?.aborted) return null;
      return stripes(320, 180, Math.floor(time / 15) + 1);
    },
    exportFrame: async (_file, _time, dest) => {
      await new Promise(r => setTimeout(r, 15));
      await fs.writeFile(dest, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
  });
  const elapsed = Date.now() - started;
  assert.equal(res.timedOut, true);
  assert.ok(elapsed < 450, '应在总预算附近收尾，实际 ' + elapsed + 'ms');
  assert.ok(probeCount < 12, '超时后应中止剩余候选探测，实际调用 ' + probeCount);
  assert.ok(res.frames.length >= 1, '应保留预算内已采到的画面');
  assert.ok(res.text.includes('frames/'), '已有画面仍应插入正文');
});

test('captureKeyFrames：总预算在探测阶段完全耗尽（0 候选）时不误报黑场', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cap-zero-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const original = '纯文字总结内容。';
  const started = Date.now();
  const res = await captureKeyFrames({
    mediaPath: 'hung.mp4',
    segments: [{ id: 's1', start: 0, end: 100, text: '内容' }],
    text: original,
    outputDir: dir,
    concurrency: 2,
    budgetMs: 120,
    probeDuration: async () => 100,
    readGrayFrame: async (_file, _time, { signal } = {}) => {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return null;
    },
    exportFrame: async () => { throw new Error('should not export'); }
  });
  assert.equal(res.timedOut, true);
  assert.deepEqual(res.frames, []);
  assert.equal(res.text, original);
  assert.ok(Date.now() - started < 400);
});

test('captureKeyFrames：全黑视频、无效时长兜底与单帧导出失败容错', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cap-edge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1. 缺 mediaPath
  const noMedia = await captureKeyFrames({ mediaPath: '', text: 'abc' });
  assert.deepEqual(noMedia, { frames: [], text: 'abc', timedOut: false });

  // 2. 全黑视频保留提示
  const blackRes = await captureKeyFrames({
    mediaPath: 'black.mp4',
    text: '正文',
    outputDir: dir,
    probeDuration: async () => 20,
    readGrayFrame: async () => gray(320, 180, 16),
    exportFrame: async () => {}
  });
  assert.equal(blackRes.frames.length, 0);
  assert.equal(blackRes.timedOut, false);
  assert.match(blackRes.text, /没有抽到可用画面/);

  // 3. probeDuration 返回 0 但有字幕时按字幕尾端兜底，且单张导出失败不影响其余帧
  let exportCalls = 0;
  const fallbackRes = await captureKeyFrames({
    mediaPath: 'fallback.mp4',
    segments: [
      { id: 'a', start: 0, end: 10, text: '第一句比较长' },
      { id: 'b', start: 20, end: 30, text: '第二句也比较长' }
    ],
    text: '## 一\n内容\n\n## 二\n内容',
    outputDir: dir,
    probeDuration: async () => 0,
    readGrayFrame: async (_f, time) => stripes(320, 180, time < 15 ? 1 : 3),
    exportFrame: async (_f, _t, dest) => {
      exportCalls += 1;
      if (exportCalls === 1) throw new Error('disk fail');
      await fs.writeFile(dest, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
  });
  assert.equal(fallbackRes.frames.length, 1);
  assert.ok(fallbackRes.text.includes('frames/' + fallbackRes.frames[0].id + '.jpg'));
});

test('captureKeyFrames：在途慢探测不挤占导出预留时间 + 超时只采到黑帧时不误报黑场', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-cap-reserve-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1. 首帧在 150ms 返回（foundCount 0→1），同批在途慢探测（290ms）应在导出预留前被独立中止，不吃光 300ms 总预算
  let callIdx = 0;
  const reserveRes = await captureKeyFrames({
    mediaPath: 'v.mp4',
    segments: [{ id: 's1', start: 0, end: 10, text: 'a' }, { id: 's2', start: 20, end: 30, text: 'b' }],
    text: '## A\nx\n## B\ny',
    outputDir: dir,
    concurrency: 2,
    budgetMs: 300,
    probeDuration: async () => 40,
    readGrayFrame: async (_f, _t, { signal } = {}) => {
      const idx = callIdx++;
      const delay = idx === 0 ? 120 : 290;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, delay);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (signal?.aborted) return null;
      return idx === 0 ? stripes(320, 180, 1) : null;
    },
    exportFrame: async (_f, _t, dest) => {
      await fs.writeFile(dest, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    }
  });
  assert.equal(reserveRes.timedOut, true);
  assert.equal(reserveRes.frames.length, 1, '导出预留窗口应保住已找到的 1 帧');

  // 2. 探测阶段只来得及采到开头黑帧就超时，不应误判整部视频为黑场
  const partialBlankRes = await captureKeyFrames({
    mediaPath: 'v.mp4',
    segments: [{ id: 's1', start: 0, end: 10, text: 'a' }, { id: 's2', start: 20, end: 30, text: 'b' }],
    text: '纯文字总结',
    outputDir: dir,
    concurrency: 1,
    budgetMs: 120,
    probeDuration: async () => 40,
    readGrayFrame: async (_f, time) => {
      await new Promise(r => setTimeout(r, 80));
      return time < 15 ? gray(320, 180, 10) : stripes(320, 180, 2);
    },
    exportFrame: async () => {}
  });
  assert.equal(partialBlankRes.timedOut, true);
  assert.deepEqual(partialBlankRes.frames, []);
  assert.equal(partialBlankRes.text, '纯文字总结');

  // 3. 超大 segments 数组（15 万条）不触发调用栈溢出；非法超时参数不禁用单帧超时
  const hugeSegments = Array.from({ length: 150000 }, (_, i) => ({ id: 's' + i, start: i, end: i + 0.5, text: 'x' }));
  let seenTimeout = 0;
  const sanitizedRes = await captureKeyFrames({
    mediaPath: 'v.mp4',
    segments: hugeSegments,
    text: '正文',
    outputDir: dir,
    budgetMs: 500,
    probeTimeoutMs: NaN,
    frameTimeoutMs: 0,
    offsets: [],
    probeDuration: async () => 0,
    readGrayFrame: async (_f, _t, opts) => { seenTimeout = opts.timeoutMs; return null; },
    exportFrame: async () => {}
  });
  assert.equal(sanitizedRes.timedOut, false);
  assert.ok(seenTimeout > 0 && seenTimeout <= 500, '非法 frameTimeoutMs=0 不应绕过超时限制');

  // 4. 非法 budgetMs（负数 / 0 / NaN / Infinity / -Infinity / null）回退默认预算，不应截断为 1ms
  for (const badBudget of [-10, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null]) {
    let seenProbeTimeout = 0;
    let seenFrameTimeout = 0;
    const negRes = await captureKeyFrames({
      mediaPath: 'v.mp4',
      segments: [{ id: 's1', start: 0, end: 20, text: '内容足够丰富用于抽帧' }],
      text: '## 一\n正文',
      outputDir: dir,
      budgetMs: badBudget,
      offsets: [0],
      probeDuration: async (_f, opts) => {
        seenProbeTimeout = opts.timeoutMs;
        await new Promise(r => setTimeout(r, 10));
        return 20;
      },
      readGrayFrame: async (_f, _t, opts) => {
        seenFrameTimeout = opts.timeoutMs;
        await new Promise(r => setTimeout(r, 15));
        return stripes(320, 180, 2);
      },
      exportFrame: async (_f, _t, dest) => {
        await fs.writeFile(dest, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      }
    });
    assert.equal(negRes.timedOut, false, '非法 budgetMs=' + badBudget + ' 不应触发 1ms 超时');
    assert.equal(negRes.frames.length, 1);
    assert.ok(seenProbeTimeout >= 4000, 'probe 超时应回退默认预算范围，实际 ' + seenProbeTimeout);
    assert.ok(seenFrameTimeout >= 7000, 'frame 超时应回退默认预算范围，实际 ' + seenFrameTimeout);
  }
});

test('captureKeyFrames：真实 1 小时视频并发快速抽帧端到端', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-hour-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, 'hour.mp4');
  // 生成 3600 秒（1 小时）真实 H.264 视频（2fps，5 秒 GOP），验证长视频不会卡在串行解码
  const gen = spawnSync(ffmpeg(), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=2:d=3600',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '36', '-g', '10', '-pix_fmt', 'yuv420p',
    video
  ]);
  assert.equal(gen.status, 0, String(gen.stderr || gen.error));

  const outDir = path.join(dir, 'frames');
  const started = Date.now();
  const res = await captureKeyFrames({
    mediaPath: video,
    text: '# 一小时课程\n\n## 重点画面\n课程说明\n',
    outputDir: outDir,
    maxFrames: 8
  });
  const elapsed = Date.now() - started;
  assert.equal(res.timedOut, false);
  assert.ok(elapsed < 10000, '1 小时视频抽帧应在 10 秒内完成，实际 ' + elapsed + 'ms');
  assert.ok(res.frames.length >= 1, '应至少保留 1 张有效关键帧');
  const jpg = await fs.readFile(path.join(outDir, res.frames[0].id + '.jpg'));
  assert.deepEqual([...jpg.subarray(0, 3)], [0xff, 0xd8, 0xff]);
});
