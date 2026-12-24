'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildPptx, pptxStatus } = require('../pptx.cjs');
const { ffmpeg } = require('../media-tools.cjs');

const state = pptxStatus();

test('reports whether the pptx environment is available', () => {
  assert.equal(typeof state.ready, 'boolean');
  assert.equal(typeof state.python, 'string');
  assert.equal(typeof state.detail, 'string');
});

test('pptxStatus probes import pptx and rejects python without python-pptx', () => {
  const previous = process.env.PIANKE_PPTX_PYTHON;
  try {
    process.env.PIANKE_PPTX_PYTHON = process.execPath; // exists on disk, but cannot `import pptx`
    const invalid = pptxStatus({ force: true });
    assert.equal(invalid.ready, false);
    assert.equal(invalid.python, process.execPath);
    assert.match(invalid.detail, /python-pptx/);
  } finally {
    if (previous === undefined) delete process.env.PIANKE_PPTX_PYTHON;
    else process.env.PIANKE_PPTX_PYTHON = previous;
  }
});

test('rejects invalid input before touching python', async () => {
  await assert.rejects(buildPptx({ slides: [], filePath: 'x.pptx' }), /没有可写入的页面/);
  await assert.rejects(buildPptx({ slides: [{ title: 'a' }], filePath: 'x.txt' }), /\.pptx/);
  await assert.rejects(buildPptx({ slides: [{ title: 'a' }], filePath: '' }), /\.pptx/);
});

test('builds a real deck with one slide per page and speaker notes', async t => {
  if (!state.ready) {
    t.skip('python-pptx 未安装');
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pptx-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const image = path.join(dir, 'slide.png');
  const made = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=#224433:s=320x180',
    '-frames:v', '1', '-y', image], { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);
  const out = path.join(dir, '演示 课件.pptx');
  const result = await buildPptx({
    title: '测试课件',
    slides: [
      { title: '第一页', image, notes: '这一页的讲稿' },
      { title: '第二页', image: '', notes: '' }
    ],
    filePath: out
  });
  assert.equal(result.slides, 2);
  const bytes = await fs.readFile(out);
  assert.equal(bytes.subarray(0, 2).toString('ascii'), 'PK');
  const text = bytes.toString('latin1');
  assert.match(text, /ppt\/slides\/slide1\.xml/);
  assert.match(text, /ppt\/slides\/slide2\.xml/);
  assert.match(text, /ppt\/notesSlides\/notesSlide1\.xml/);
  assert.ok(bytes.length > 20000);
});
