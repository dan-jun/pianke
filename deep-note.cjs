const content = require('./content.cjs');
const structuredSchema = content.jsonObjectSchema({ deepNote: content.jsonObjectSchema({
  sections: { type: 'array', items: content.jsonObjectSchema({
    title: { type: 'string' }, text: { type: 'string' }, citations: content.citationSchema
  }) }
}) });

async function generateDeepNote({ segments }, modelOptions = {}) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('请先导入字幕，模型将根据字幕生成结果。');
  if (segments.some(segment => !segment || typeof segment.id !== 'string' || !segment.id)) throw new Error('字幕数据不完整，请重新导入字幕。');

  const prompt = '根据完整字幕生成深度知识笔记，围绕中心问题、机制、概念解释、易错点和练习组织分节。' +
    '以字幕为依据，不要编造；字幕未涉及的内容明确说明。首次实质使用专业术语前先介绍该术语知识点，并提供速查表，包含通俗含义、例子、首次出现位置和用户自评列。' +
    '返回 JSON 对象，如 {"deepNote":{"sections":[{"title":"标题","text":"正文","citations":[1]}]}}。' +
    '每节的 citations 使用至少一个实际支持正文的字幕编号，示例编号仅用于说明格式。';
  const { text, subtitleRows } = await content.generate({
    segments, prompt, question: '生成深度知识笔记', structured: true, structuredKey: 'deepNote', structuredSchema
  }, modelOptions);
  const parsed = content.parseModelJson(text, ['deepNote']);
  if (!parsed || !Object.hasOwn(parsed, 'deepNote')) {
    throw new Error('深度笔记格式有误，缺少 deepNote 字段。请缩短字幕后重试。');
  }
  const sections = parsed?.deepNote?.sections;
  if (!Array.isArray(sections) || !sections.length) {
    throw new Error('深度笔记为空或结构有误，sections 至少需要一个小节。请缩短字幕后重试。');
  }
  return { deepNote: { sections: sections.map(section => {
    if (typeof section?.title !== 'string' || !section.title.trim() || typeof section.text !== 'string' || !section.text.trim()) {
      throw new Error('深度笔记缺少小节标题或正文。请缩短字幕后重试。');
    }
    const citations = content.structuredCitationIds(section.citations, subtitleRows, '深度笔记');
    return { title: section.title.trim(), text: section.text.trim(), citations };
  }) } };
}

module.exports = { generateDeepNote };
