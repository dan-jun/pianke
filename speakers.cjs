'use strict';

// 说话人：字幕里如果自带「A: / 主持人：」这类标记，就按说话人分组显示。
// 我们的转写不做说话人分离，所以这里只认「字幕里本来就有的标记」，认不出来就如实说没有。
const LABEL = /^\s*(?:\[([^\]\n]{1,10})\]\s*[:：]?|([A-Za-z]{1,3}|[\u4e00-\u9fa5]{1,6})\s*[:：])\s*/;

function parseSpeaker(text) {
  const value = String(text || '');
  const matched = LABEL.exec(value);
  if (!matched) return { speaker: '', text: value.trim() };
  const speaker = (matched[1] || matched[2] || '').trim();
  // 「http://」这类不算说话人
  if (!speaker || /^(https?|ftp|mailto)$/i.test(speaker)) return { speaker: '', text: value.trim() };
  return { speaker, text: value.slice(matched[0].length).trim() };
}

// 相邻同一说话人合并成一「轮」；没有标记的句子挂在前一轮后面（或独立成段）。
function groupBySpeaker(segments) {
  const turns = [];
  let labelled = 0;
  for (const segment of segments || []) {
    const { speaker, text } = parseSpeaker(segment.text);
    if (speaker) labelled += 1;
    const last = turns[turns.length - 1];
    if (speaker && last && last.speaker === speaker) {
      last.cues.push({ ...segment, text });
      last.end = segment.end;
      continue;
    }
    // 没有标记的句子当作上一轮的延续（说话人不变）。
    if (!speaker && last) {
      last.cues.push({ ...segment, text });
      last.end = segment.end;
      continue;
    }
    turns.push({
      speaker: speaker || '',
      start: segment.start,
      end: segment.end,
      cues: [{ ...segment, text }]
    });
  }
  return { hasLabels: labelled > 0, labelled, turns };
}

module.exports = { parseSpeaker, groupBySpeaker };
