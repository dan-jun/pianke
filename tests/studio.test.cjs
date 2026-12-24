const assert = require('node:assert/strict');
const test = require('node:test');

const studio = require('../studio.cjs');

function cues(list) {
  return list.map(([start, end, text], index) => ({ id: 's' + (index + 1), start, end, text, marked: false }));
}

test('offset later moves every cue and reports the first one', () => {
  const result = studio.offsetSegments(cues([[10, 12, 'a'], [20, 22, 'b']]), { seconds: 1.5, direction: 'later' });
  assert.deepEqual(result.segments.map(segment => [segment.start, segment.end]), [[11.5, 13.5], [21.5, 23.5]]);
  assert.deepEqual(result.first, { before: 10, after: 11.5 });
  assert.deepEqual(result.clamped, []);
});

test('offset earlier clamps at zero and flags the cue', () => {
  const result = studio.offsetSegments(cues([[0.4, 2.4, 'a'], [9, 11, 'b']]), { seconds: 1, direction: 'earlier' });
  assert.equal(result.segments[0].start, 0);
  assert.deepEqual(result.clamped, [0]);
  assert.equal(result.segments[1].start, 8);
  // 截断后仍要保留一点时长，不能变成零长度。
  assert.ok(result.segments[0].end > result.segments[0].start);
});

test('offset rejects bad input', () => {
  assert.throws(() => studio.offsetSegments(cues([[1, 2, 'a']]), { seconds: 0, direction: 'later' }), /大于 0/);
  assert.throws(() => studio.offsetSegments(cues([[1, 2, 'a']]), { seconds: -3, direction: 'later' }), /大于 0/);
  assert.throws(() => studio.offsetSegments(cues([[1, 2, 'a']]), { seconds: 1, direction: 'sideways' }), /提前还是延后/);
  assert.throws(() => studio.offsetSegments(cues([[1, 2, 'a']]), { seconds: 7200, direction: 'later' }), /最多偏移/);
});

test('findMatches reports sentence index and character offset', () => {
  const segments = cues([[0, 1, '广播机制 broadcast'], [1, 2, '再讲广播机制']]);
  const found = studio.findMatches(segments, { query: '广播机制' });
  assert.equal(found.total, 2);
  assert.deepEqual(found.matches.map(match => [match.index, match.offset, match.text]), [[0, 0, '广播机制'], [1, 2, '广播机制']]);
});

test('findMatches is case-insensitive by default and honours 区分大小写', () => {
  const segments = cues([[0, 1, 'Broadcast and broadcast']]);
  assert.equal(studio.findMatches(segments, { query: 'broadcast' }).total, 2);
  assert.equal(studio.findMatches(segments, { query: 'broadcast', caseSensitive: true }).total, 1);
});

test('findMatches supports regex and explains a bad pattern', () => {
  const segments = cues([[0, 1, '第 3 讲 第 12 讲']]);
  const found = studio.findMatches(segments, { query: '第\\s*\\d+\\s*讲', regex: true });
  assert.equal(found.total, 2);
  assert.throws(() => studio.findMatches(segments, { query: '([', regex: true }), /正则写法有误/);
});

test('findMatches refuses an empty query instead of matching everything', () => {
  assert.throws(() => studio.findMatches(cues([[0, 1, 'a']]), { query: '' }), /先输入/);
});

test('replaceMatches replaces every hit and counts them', () => {
  const segments = cues([[0, 1, '广播机制很好，广播机制真好']]);
  const result = studio.replaceMatches(segments, { query: '广播机制', replacement: '广播机制（broadcast）' });
  assert.equal(result.count, 2);
  assert.equal(result.segments[0].text, '广播机制（broadcast）很好，广播机制（broadcast）真好');
  // 原数组不能被改动
  assert.equal(segments[0].text, '广播机制很好，广播机制真好');
});

test('replaceMatches can replace just the current hit', () => {
  const segments = cues([[0, 1, 'aaa aaa']]);
  const found = studio.findMatches(segments, { query: 'aaa' });
  const result = studio.replaceMatches(segments, { query: 'aaa', replacement: 'b', only: found.matches[1] });
  assert.equal(result.count, 1);
  assert.equal(result.segments[0].text, 'aaa b');
});

test('replaceMatches keeps earlier offsets valid when there are several hits in one cue', () => {
  const segments = cues([[0, 1, 'a a a']]);
  const result = studio.replaceMatches(segments, { query: 'a', replacement: 'aa' });
  assert.equal(result.count, 3);
  assert.equal(result.segments[0].text, 'aa aa aa');
});

test('applyRules fixes several spellings at once', () => {
  const segments = cues([[0, 1, '立清 和 沥清 都写成 力清']]);
  const result = studio.applyRules(segments, [{ find: '立清 沥清 力清', replace: '沥青' }]);
  assert.equal(result.segments[0].text, '沥青 和 沥青 都写成 沥青');
  assert.equal(result.count, 3);
  assert.equal(result.detail[0].hits, 3);
});

test('applyRules walks rules in order', () => {
  const segments = cues([[0, 1, 'abc']]);
  const result = studio.applyRules(segments, [{ find: 'abc', replace: 'abd' }, { find: 'abd', replace: 'xyz' }]);
  assert.equal(result.segments[0].text, 'xyz');
  assert.equal(result.count, 2);
});

test('applyRules rejects an empty rule list', () => {
  assert.throws(() => studio.applyRules(cues([[0, 1, 'a']]), []), /先加一条/);
});

test('splitTextEvenly prefers punctuation boundaries', () => {
  const pieces = studio.splitTextEvenly('第一句话。第二句话。第三句话。', 3);
  assert.deepEqual(pieces, ['第一句话。', '第二句话。', '第三句话。']);
});

test('splitTextEvenly falls back to a hard cut for text without punctuation', () => {
  const pieces = studio.splitTextEvenly('abcdefgh', 2);
  assert.equal(pieces.length, 2);
  assert.equal(pieces.join(''), 'abcdefgh');
});

test('smartSplit splits only the cues that exceed the limits', () => {
  const segments = cues([[0, 4, '短句。'], [4, 24, '长'.repeat(200)]]);
  const result = studio.smartSplit(segments, { maxChars: 70, maxWords: 32, maxDuration: 8 });
  assert.equal(result.before, 2);
  assert.ok(result.after > 2);
  assert.equal(result.segments[0].text, '短句。');
  // 时间要连续、不重叠，且整体仍落在原句范围内。
  for (let index = 1; index < result.segments.length; index += 1) {
    assert.ok(result.segments[index].start >= result.segments[index - 1].end - 0.001);
    assert.ok(result.segments[index].end > result.segments[index].start);
  }
  assert.ok(result.segments[result.segments.length - 1].end <= 24.001);
});

test('smartSplit leaves short cues untouched and keeps the original id', () => {
  const segments = cues([[0, 3, '一句短话']]);
  const result = studio.smartSplit(segments, { maxChars: 70, maxWords: 32, maxDuration: 8 });
  assert.equal(result.after, 1);
  assert.equal(result.segments[0].id, 's1');
  assert.equal(result.changed, false);
});

test('smartSplit clamps silly limits instead of exploding', () => {
  const result = studio.smartSplit(cues([[0, 2, '一句话']]), { maxChars: 0, maxWords: 0, maxDuration: 0 });
  assert.ok(result.limits.maxChars >= 8);
  assert.ok(result.limits.maxWords >= 4);
  assert.ok(result.limits.maxDuration >= 0.5);
});

test('splitSegment cuts text and time proportionally', () => {
  const [first, second] = studio.splitSegment({ id: 's1', start: 10, end: 20, text: '前半句后半句', marked: true }, 3);
  assert.equal(first.text, '前半句');
  assert.equal(second.text, '后半句');
  assert.equal(first.id, 's1');
  assert.notEqual(second.id, 's1');
  assert.ok(first.end > first.start && second.end > second.start);
  assert.equal(first.end, second.start);
});

test('splitSegment refuses offsets at the edges', () => {
  assert.throws(() => studio.splitSegment({ id: 's1', start: 0, end: 1, text: 'abc' }, 0), /光标/);
  assert.throws(() => studio.splitSegment({ id: 's1', start: 0, end: 1, text: 'abc' }, 99), /光标/);
});

test('mergeNeighbours merges up and down with the right timing', () => {
  const segments = cues([[0, 1, '第一句'], [1, 2, '第二句'], [2, 3, 'third']]);
  const up = studio.mergeNeighbours(segments, 1, 'up');
  assert.equal(up.segments.length, 2);
  assert.equal(up.segments[0].text, '第一句第二句');
  assert.equal(up.segments[0].start, 0);
  assert.equal(up.segments[0].end, 2);
  const down = studio.mergeNeighbours(segments, 1, 'down');
  assert.equal(down.segments[1].text, '第二句third');
});

test('mergeNeighbours refuses to run off either end', () => {
  const segments = cues([[0, 1, 'a'], [1, 2, 'b']]);
  assert.throws(() => studio.mergeNeighbours(segments, 0, 'up'), /没有上一句/);
  assert.throws(() => studio.mergeNeighbours(segments, 1, 'down'), /没有下一句/);
});

test('groupSegments merges every N cues and keeps the first id', () => {
  const segments = cues([[0, 1, '第一句'], [1, 2, '第二句'], [2, 3, '第三句'], [3, 4, '第四句'], [4, 5, '第五句']]);
  const result = studio.groupSegments(segments, { mode: 'size', size: 2 });
  assert.equal(result.after, 3);
  assert.deepEqual(result.segments.map(segment => segment.text), ['第一句第二句', '第三句第四句', '第五句']);
  assert.deepEqual(result.segments.map(segment => segment.id), ['s1', 's3', 's5']);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[0].end, 2);
  assert.equal(result.before, 5);
});

test('groupSegments by gap only joins cues that follow each other closely', () => {
  const segments = cues([[0, 1, '紧邻一'], [1.2, 2, '紧邻二'], [6, 7, '隔得远'], [20, 21, '也很远']]);
  const result = studio.groupSegments(segments, { mode: 'gap', gap: 0.5 });
  assert.deepEqual(result.segments.map(segment => segment.text), ['紧邻一紧邻二', '隔得远', '也很远']);
  assert.equal(result.segments[0].end, 2, '合并后的结束时间取最晚的一句');
});

test('groupSegments by chars stops before the limit', () => {
  const segments = cues([[0, 1, '一二三四'], [1, 2, '五六七八'], [2, 3, '九十一二']]);
  const result = studio.groupSegments(segments, { mode: 'chars', maxChars: 8 });
  assert.deepEqual(result.segments.map(segment => segment.text), ['一二三四五六七八', '九十一二']);
});

test('groupSegments keeps the marked flag when any merged cue was a highlight', () => {
  const segments = cues([[0, 1, 'a'], [1, 2, 'b']]);
  segments[1].marked = true;
  const result = studio.groupSegments(segments, { mode: 'size', size: 2 });
  assert.equal(result.segments[0].marked, true);
});

test('groupSegments refuses unknown modes and leaves a single cue alone', () => {
  assert.throws(() => studio.groupSegments(cues([[0, 1, 'a']]), { mode: 'zigzag' }), /分组方式/);
  const single = studio.groupSegments(cues([[0, 1, 'a']]), { mode: 'size', size: 2 });
  assert.equal(single.after, 1);
  assert.equal(single.segments[0].text, 'a');
});

test('groupSegments treats 1 per group as "no grouping" and caps at 20 like BibiGPT', () => {
  const segments = cues([[0, 1, 'a'], [1, 2, 'b'], [2, 3, 'c']]);
  const one = studio.groupSegments(segments, { mode: 'size', size: 1 });
  assert.equal(one.after, 3, '1 条一条等于不合并');
  assert.equal(one.perCue, 1);
  const huge = studio.groupSegments(segments, { mode: 'size', size: 999 });
  assert.equal(huge.perCue, 20, '上限和 BibiGPT 的滑杆一样是 20');
  assert.equal(huge.after, 1);
});

test('alignReport counts how much of the imported subtitles lands on the existing timeline', () => {
  const current = cues([[0, 2, 'a'], [2, 4, 'b'], [4, 6, 'c']]);
  const incoming = cues([[0.3, 2.3, '甲'], [2.2, 4.2, '乙'], [9, 11, '丙']]);
  const report = studio.alignReport(current, incoming);
  assert.equal(report.currentCount, 3);
  assert.equal(report.incomingCount, 3);
  assert.equal(report.overlap, 2, '三条里有两条落在现有时间范围内');
  assert.equal(report.beyond, 1, '第 9 秒那句跑到原片之外');
  assert.equal(report.currentEnd, 6);
  assert.equal(report.incomingEnd, 11);
  assert.ok(Math.abs(report.medianShift - 0.3) < 0.001, '整体偏移取中位数');
});

test('alignReport handles a completely different timeline', () => {
  const current = cues([[0, 1, 'a'], [1, 2, 'b']]);
  const incoming = cues([[100, 101, 'x'], [110, 111, 'y']]);
  const report = studio.alignReport(current, incoming);
  assert.equal(report.overlap, 0);
  assert.equal(report.beyond, 2);
  assert.equal(report.medianShift, 0, '一句都没对上时不瞎报偏移');
});

test('alignReport refuses an empty import', () => {
  assert.throws(() => studio.alignReport(cues([[0, 1, 'a']]), []), /没有句子/);
});

test('mergeSubtitles replaces everything in replace mode', () => {
  const current = cues([[0, 2, 'a'], [2, 4, 'b']]);
  const incoming = cues([[10, 11, 'x']]);
  const result = studio.mergeSubtitles(current, incoming, { mode: 'replace' });
  assert.equal(result.after, 1);
  assert.deepEqual(result.segments.map(segment => segment.text), ['x']);
});

test('mergeSubtitles in fill mode only adds cues that do not overlap', () => {
  const current = cues([[0, 2, 'a'], [2, 4, 'b'], [10, 12, 'c']]);
  const incoming = cues([[1, 3, '撞上了'], [4.5, 6, '空白一'], [11, 13, '又撞上了'], [20, 21, '空白二']]);
  const result = studio.mergeSubtitles(current, incoming, { mode: 'fill' });
  assert.equal(result.added, 2);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.segments.map(segment => segment.text), ['a', 'b', '空白一', 'c', '空白二']);
  // 原句子编号不能变，引用才不会断；合并后编号还得唯一。
  const ids = result.segments.map(segment => segment.id);
  for (const original of ['s1', 's2', 's3']) assert.ok(ids.includes(original), '原有句子 ' + original + ' 要保留');
  assert.equal(new Set(ids).size, ids.length, '合并后编号不能重复');
});

test('mergeSubtitles sorts the merged list by start time', () => {
  const current = cues([[10, 11, '后面的']]);
  const incoming = cues([[0, 1, '前面的']]);
  const result = studio.mergeSubtitles(current, incoming, { mode: 'fill' });
  assert.deepEqual(result.segments.map(segment => segment.text), ['前面的', '后面的']);
});

test('mergeSubtitles reports which imported cues were skipped', () => {
  const current = cues([[0, 2, 'a']]);
  const incoming = cues([[1, 3, '撞上的'], [5, 6, '空档']]);
  const result = studio.mergeSubtitles(current, incoming, { mode: 'fill' });
  assert.equal(result.skippedCues.length, 1);
  assert.equal(result.skippedCues[0].text, '撞上的');
  assert.equal(result.skippedCues[0].start, 1);
  // replace 模式没有跳过这一说
  assert.deepEqual(studio.mergeSubtitles(current, incoming, { mode: 'replace' }).skippedCues, []);
});

test('mergeSubtitles rejects an empty import or unknown mode', () => {
  assert.throws(() => studio.mergeSubtitles(cues([[0, 1, 'a']]), [], { mode: 'fill' }), /没有句子/);
  assert.throws(() => studio.mergeSubtitles(cues([[0, 1, 'a']]), cues([[2, 3, 'b']]), { mode: 'zigzag' }), /导入方式/);
});

test('burnSegments falls back to the original text when a translation is missing', () => {
  const segments = cues([[0, 1, 'hello'], [1, 2, 'world']]);
  const translation = { s2: '世界' };
  const bilingual = studio.burnSegments(segments, { mode: 'bilingual', translation });
  assert.equal(bilingual.fallback, 1);
  assert.equal(bilingual.segments[0].text, 'hello');
  assert.equal(bilingual.segments[1].text, 'world\n世界');
  const translated = studio.burnSegments(segments, { mode: 'translated', translation });
  assert.equal(translated.segments[0].text, 'hello', '缺译文那句退回原文，不能变成 undefined');
  assert.equal(translated.fallback, 1);
  const plain = studio.burnSegments(segments, { mode: 'plain', translation });
  assert.equal(plain.fallback, 0);
  assert.equal(plain.segments[0].text, 'hello');
});

test('burnSegments rejects an unknown layer', () => {
  assert.throws(() => studio.burnSegments(cues([[0, 1, 'a']]), { mode: 'klingon' }), /要烧录的字幕/);
});

test('reviewStats counts ok, fix and todo', () => {
  const segments = cues([[0, 1, 'a'], [1, 2, 'b'], [2, 3, 'c']]);
  const stats = studio.reviewStats(segments, { s1: 'ok', s2: 'fix', ghost: 'ok' });
  assert.deepEqual(stats, { total: 3, ok: 1, fix: 1, todo: 1, done: 2 });
});

test('setReview adds and clears a mark', () => {
  assert.deepEqual(studio.setReview({}, 's1', 'ok'), { s1: 'ok' });
  assert.deepEqual(studio.setReview({ s1: 'ok' }, 's1', 'fix'), { s1: 'fix' });
  assert.deepEqual(studio.setReview({ s1: 'ok' }, 's1', ''), {});
  assert.deepEqual(studio.setReview({ s1: 'ok' }, 's1', 'bogus'), {});
});

test('pruneReview drops marks for cues that no longer exist', () => {
  const segments = cues([[0, 1, 'a']]);
  assert.deepEqual(studio.pruneReview({ s1: 'ok', s9: 'fix' }, segments), { s1: 'ok' });
});

test('subtitleExport writes SRT with millisecond commas', () => {
  const segments = cues([[2, 3.5, '第一句'], [9, 12, '第二句']]);
  const { text, extension } = studio.subtitleExport(segments);
  assert.equal(extension, 'srt');
  assert.equal(text, '1\n00:00:02,000 --> 00:00:03,500\n第一句\n\n2\n00:00:09,000 --> 00:00:12,000\n第二句\n');
});

test('subtitleExport writes VTT with a WEBVTT header and dots', () => {
  const { text, extension } = studio.subtitleExport(cues([[2, 3.5, '第一句']]), { format: 'vtt' });
  assert.equal(extension, 'vtt');
  assert.match(text, /^WEBVTT\n\n/);
  assert.match(text, /00:00:02\.000 --> 00:00:03\.500/);
});

test('subtitleExport writes TXT with bracketed timecodes', () => {
  const { text } = studio.subtitleExport(cues([[65, 70, '这里有句话']]), { format: 'txt' });
  assert.equal(text.trim(), '[00:01:05] 这里有句话');
});

test('subtitleExport writes LRC with centisecond stamps', () => {
  const { text } = studio.subtitleExport(cues([[65.42, 70, '歌词']]), { format: 'lrc', title: '标题' });
  assert.match(text, /^\[ti:标题\]\n/);
  assert.match(text, /\[01:05\.42\]歌词/);
});

test('subtitleExport writes JSON that round-trips through JSON.parse', () => {
  const { text, extension } = studio.subtitleExport(cues([[1, 2, 'a'], [3, 4, 'b']]), { format: 'json', title: 'T' });
  assert.equal(extension, 'json');
  const parsed = JSON.parse(text);
  assert.equal(parsed.title, 'T');
  assert.equal(parsed.segments.length, 2);
  assert.deepEqual(parsed.segments[0], { index: 1, start: 1, end: 2, text: 'a' });
});

test('subtitleExport honours the language layer', () => {
  const segments = cues([[1, 2, 'hello']]);
  const translation = { s1: '你好' };
  assert.equal(studio.subtitleExport(segments, { layer: 'translated', translation }).text, '1\n00:00:01,000 --> 00:00:02,000\n你好\n');
  assert.equal(studio.subtitleExport(segments, { layer: 'bilingual', translation }).text, '1\n00:00:01,000 --> 00:00:02,000\nhello\n你好\n');
  assert.equal(studio.subtitleExport(segments, { layer: 'plain', translation }).text, '1\n00:00:01,000 --> 00:00:02,000\nhello\n');
});

test('subtitleExport refuses a translated layer without a translation', () => {
  assert.throws(() => studio.subtitleExport(cues([[1, 2, 'a']]), { layer: 'translated' }), /还没有译文/);
  assert.throws(() => studio.subtitleExport(cues([[1, 2, 'a']]), { format: 'nope' }), /要导出的字幕格式/);
  assert.throws(() => studio.subtitleExport(cues([[1, 2, 'a']]), { layer: 'klingon' }), /要导出的字幕语言/);
});

test('subtitleExport reports cues whose translation is missing', () => {
  const segments = cues([[1, 2, 'a'], [3, 4, 'b']]);
  const result = studio.subtitleExport(segments, { layer: 'bilingual', translation: { s1: '甲' } });
  assert.equal(result.missing, 1);
  assert.equal(result.count, 2);
});

test('burnPreview orders rows and flags missing translations', () => {
  const segments = cues([[1, 2, 'hello'], [3, 4, 'world']]);
  const preview = studio.burnPreview(segments, { layer: 'bilingual', translation: { s1: '你好' } });
  assert.equal(preview.total, 2);
  assert.deepEqual(preview.missing, [2]);
  assert.equal(preview.rows[0].text, 'hello\n你好');
  assert.equal(preview.rows[1].text, 'world');
});

test('burnPreview wraps long lines and flags ones that will need more than two rows', () => {
  const segments = cues([[1, 5, '一'.repeat(80)]]);
  const preview = studio.burnPreview(segments, { layer: 'plain', maxCharsPerLine: 24 });
  assert.equal(preview.rows[0].lines.length, 4);
  assert.deepEqual(preview.tooLong, [1]);
  assert.equal(preview.rows[0].width, 24);
});

test('burnPreview refuses a translated layer without a translation', () => {
  assert.throws(() => studio.burnPreview(cues([[1, 2, 'a']]), { layer: 'translated' }), /还没有译文/);
});

test('wordCount counts CJK characters and latin words', () => {
  assert.equal(studio.wordCount('你好世界'), 4);
  assert.equal(studio.wordCount('hello world'), 2);
  assert.equal(studio.wordCount('你好 hello'), 3);
});

test('joinText inserts a space only between latin words', () => {
  assert.equal(studio.joinText('你好', '世界'), '你好世界');
  assert.equal(studio.joinText('hello', 'world'), 'hello world');
  assert.equal(studio.joinText('', 'world'), 'world');
});

test('mergeToSentences 把没有句末标点的碎句并回去', () => {
  const input = [
    { id: 'a', start: 0, end: 2, text: 'When faced with a big challenge' },
    { id: 'b', start: 2, end: 4, text: 'where failure seems to lurk,' },
    { id: 'c', start: 4, end: 6, text: 'maybe you heard this before.' },
    { id: 'd', start: 6, end: 8, text: 'Be more confident.' }
  ];
  const result = studio.mergeToSentences(input);
  assert.equal(result.segments.length, 2, '两句句末标点，应该并成 2 段');
  assert.equal(result.merged, 2);
  assert.equal(result.segments[0].start, 0);
  assert.equal(result.segments[0].end, 6);
  assert.match(result.segments[0].text, /^When faced with a big challenge where failure/);
  assert.equal(result.segments[0].id, 'a', '保留第一段的 id');
  assert.equal(result.segments[1].id, 'd');
});

test('mergeToSentences 不越过 maxChars，也不动已完整的句子', () => {
  const long = [
    { id: '1', start: 0, end: 1, text: '第一句挺长的没有句号' },
    { id: '2', start: 1, end: 2, text: '第二句也挺长没有句号' },
    { id: '3', start: 2, end: 3, text: '这句有。' }
  ];
  const result = studio.mergeToSentences(long, { maxChars: 20 });
  assert.ok(result.segments.length >= 2, '超出字数就别硬并');
  assert.ok(result.segments.every(segment => segment.text.length <= 20), '并完每段都不超过 maxChars');

  const clean = studio.mergeToSentences([{ id: 'x', start: 0, end: 1, text: '完整的一句。' }]);
  assert.equal(clean.merged, 0);
  assert.equal(clean.segments.length, 1);
});

