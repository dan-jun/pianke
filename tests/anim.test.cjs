'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { renderMiniAnimation, srtFrom } = require('../anim.cjs');
const { ffmpeg, ffprobe } = require('../media-tools.cjs');

async function still(dir, name, color) {
  const file = path.join(dir, name);
  const made = spawnSync(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180`,
    '-frames:v', '1', '-y', file], { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);
  return file;
}

test('srt builder numbers cues and formats timestamps', () => {
  const srt = srtFrom([{ start: 0, end: 1.5, text: '第一句' }, { start: 1.5, end: 3, text: '第二句\n换行' }]);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:01,500\n第一句/);
  assert.match(srt, /2\n00:00:01,500 --> 00:00:03,000\n第二句 换行/);
});

test('rejects invalid input before running ffmpeg', async () => {
  await assert.rejects(renderMiniAnimation({ slides: [], output: 'x.mp4' }), /没有可用的页面/);
  await assert.rejects(renderMiniAnimation({ slides: [{ image: 'a.png' }], output: 'x.webm' }), /MP4/);
  await assert.rejects(renderMiniAnimation({ slides: [{ image: '' }], output: 'x.mp4' }), /缺少图片/);
});

test('renders a real mp4 from stills with burned subtitles', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anim-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = await still(dir, 'a.png', '#224433');
  const second = await still(dir, 'b.png', '#442244');
  const output = path.join(dir, '小动画.mp4');
  const result = await renderMiniAnimation({
    slides: [{ image: first, duration: 1 }, { image: second, duration: 1 }],
    subtitles: srtFrom([{ start: 0, end: 1, text: '第一页' }, { start: 1, end: 2, text: '第二页' }]),
    output
  });
  assert.ok(result.seconds >= 1 && result.seconds <= 3, 'duration ' + result.seconds);
  const info = spawnSync(ffprobe(), ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output], { encoding: 'utf8' });
  assert.match(info.stdout, /video/);
  assert.ok((await fs.stat(output)).size > 5000);
});
