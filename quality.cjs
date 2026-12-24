'use strict';

const TAIL_SECONDS = 60;
const COVERAGE_FLOOR = 0.7;

// Subtitles that stop early or cover little of the timeline make a summary that
// looks complete but silently misses the end of the video.
function subtitleCoverage(segments, duration) {
  if (!Array.isArray(segments) || !segments.length) {
    return { ok: false, warning: '', coverage: null, missingTail: null, reason: '没有字幕' };
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    return { ok: true, warning: '', coverage: null, missingTail: null, reason: '未知时长' };
  }
  let covered = 0;
  let end = 0;
  for (const segment of segments) {
    if (!segment || !Number.isFinite(segment.start) || !Number.isFinite(segment.end)) continue;
    const from = Math.max(0, segment.start);
    const until = Math.min(duration, segment.end);
    if (until > from) covered += until - from;
    if (segment.end > end) end = segment.end;
  }
  const coverage = Math.min(1, covered / duration);
  const missingTail = Math.max(0, duration - end);
  const short = missingTail > TAIL_SECONDS;
  const sparse = coverage < COVERAGE_FLOOR;
  const warning = short || sparse
    ? `字幕可能不完整：覆盖 ${Math.round(coverage * 100)}%` + (short ? `，结尾差 ${Math.round(missingTail)} 秒` : '')
    : '';
  return { ok: true, warning, coverage, missingTail, reason: '' };
}

module.exports = { subtitleCoverage, TAIL_SECONDS, COVERAGE_FLOOR };
