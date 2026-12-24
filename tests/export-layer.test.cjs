'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const studio = require('../studio.cjs');
const { migrateProjectTranslations, normalizeLangCode, resolveTranslationItems } = require('../tracks.cjs');

const source = require('node:fs').readFileSync(path.join(__dirname, '..', 'main.cjs'), 'utf8');
const computation = source.slice(source.indexOf('function draftSegments('), source.indexOf('async function proofreadProject('));
const fileExports = source.slice(source.indexOf('async function exportFile('), source.indexOf('async function serveMedia('));
const cue = { id: 'cue', start: 1, end: 2, text: '原文' };
const srt = text => '1\n00:00:01,000 --> 00:00:02,000\n' + text + '\n';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-export-layer-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const original = { title: '原文项目', segments: [cue] };
  const projects = {
    original,
    stale: { ...original, title: '译文已经失效的项目', translation: { language: 'English', items: { old: 'stale translation' } } },
    translated: migrateProjectTranslations({
      title: '已翻译项目', segments: [cue], activeTranslationLang: 'en',
      translations: {
        en: { items: { cue: 'English translation' } },
        ja: { items: { cue: '日本語訳' } }
      }
    })
  };
  let dialogs = 0;
  const ctx = vm.createContext({
    fs: { promises: fs }, path, studio, migrateProjectTranslations, normalizeLangCode, resolveTranslationItems,
    win: {}, findProject: id => projects[id], safeFileName: title => title,
    dialog: { showOpenDialog: async () => {
      dialogs += 1;
      return { canceled: false, filePaths: [directory] };
    } },
    resolveSaveTarget: async (_win, { defaultPath }) => {
      dialogs += 1;
      return { filePath: path.join(directory, defaultPath) };
    },
    protectMediaFiles: async () => {}, recordExport: () => {},
    writeExportFile: ({ filePath }, content) => fs.writeFile(filePath, content, 'utf8')
  });
  vm.runInContext(computation + fileExports, ctx);
  return { ctx, directory, dialogs: () => dialogs };
}

test('single SRT saves the requested language layer and preserves legacy alias priority', async t => {
  const { ctx } = await fixture(t);
  for (const [format, options, expected, suffix] of [
    ['srt', undefined, '原文', ''],
    ['srt', { layer: 'bilingual' }, '原文\nEnglish translation', '-双语'],
    ['srt', { layer: 'translated', trackLang: '日语' }, '日本語訳', '-译文'],
    ['translated-srt', { layer: 'bilingual' }, 'English translation', '-译文'],
    ['bilingual-srt', { layer: 'plain' }, '原文\nEnglish translation', '-双语']
  ]) {
    const result = await ctx.exportFile('translated', format, options);
    assert.equal(result.ok, true);
    assert.equal(path.basename(result.path), '已翻译项目' + suffix + '.srt');
    assert.equal(await fs.readFile(result.path, 'utf8'), srt(expected));
  }
});

test('SRT batch keeps the chosen track and reports projects without a usable translation', async t => {
  const { ctx } = await fixture(t);
  const result = await ctx.exportSubtitlesBatch({
    ids: ['translated', 'original', 'stale'], format: 'srt', layer: 'bilingual', trackLang: 'ja'
  });
  assert.equal(result.files.length, 1);
  assert.equal(path.basename(result.files[0]), '已翻译项目-双语.srt');
  assert.equal(await fs.readFile(result.files[0], 'utf8'), srt('原文\n日本語訳'));
  assert.deepEqual(Array.from(result.skipped, entry => [entry.title, entry.reason]), [
    ['原文项目', '请先翻译字幕。'], ['译文已经失效的项目', '请先翻译字幕。']
  ]);
});

test('all subtitle formats carry the selected bilingual track', async t => {
  const { ctx } = await fixture(t);
  const { files } = await ctx.exportAllSubtitles('translated', { layer: 'bilingual', trackLang: 'ja' });
  assert.equal(files.length, 5);
  const outputs = new Map();
  for (const file of files) outputs.set(path.extname(file), await fs.readFile(file, 'utf8'));
  assert.equal(outputs.get('.srt'), srt('原文\n日本語訳'));
  assert.match(outputs.get('.vtt'), /\n原文\n日本語訳\n/);
  assert.match(outputs.get('.txt'), /原文 \/ 日本語訳/);
  assert.match(outputs.get('.lrc'), /原文 \/ 日本語訳/);
  const [segment] = JSON.parse(outputs.get('.json')).segments;
  assert.equal(segment.text, '原文');
  assert.equal(segment.translation, '日本語訳');
});

test('invalid formats and untranslated selections fail before opening a save dialog', async t => {
  const { ctx, directory, dialogs } = await fixture(t);
  for (const format of ['unknown', 'constructor', '__proto__', '']) {
    await assert.rejects(ctx.exportFile('translated', format), /格式/);
    await assert.rejects(ctx.exportSubtitlesBatch({ ids: ['translated'], format }), /格式/);
    assert.throws(() => ctx.studioCompute('export', { segments: [cue], format }), /格式/);
  }
  await assert.rejects(ctx.exportFile('translated', 'srt', { layer: 'unknown' }), /语言/);
  for (const layer of ['translated', 'bilingual']) {
    await assert.rejects(ctx.exportFile('original', 'srt', { layer }), /请先翻译/);
    await assert.rejects(ctx.exportFile('stale', 'srt', { layer }), /请先翻译/);
    await assert.rejects(ctx.exportAllSubtitles('original', { layer }), /请先翻译/);
    await assert.rejects(ctx.exportFile('translated', 'srt', { layer, trackLang: 'fr' }), /请先翻译/);
    assert.throws(() => ctx.studioCompute('export', { segments: [cue], layer, translation: {} }), /请先翻译/);
  }
  assert.equal(dialogs(), 0);
  assert.deepEqual(await fs.readdir(directory), []);
});
