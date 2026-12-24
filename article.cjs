const content = require('./content.cjs');
const { isLocalBaseUrl } = require('./chat-api.cjs');
const structuredSchema = content.jsonObjectSchema({ article: content.jsonObjectSchema({
  title: { type: 'string' }, text: { type: 'string' }, citations: content.citationSchema
}) });

async function generateArticle({ segments, prompt } = {}, modelOptions = {}) {
  if (!Array.isArray(segments) || !segments.length) throw new Error('请先导入字幕，模型将根据字幕生成结果。');
  if (segments.some(segment => !segment || typeof segment.id !== 'string' || !segment.id.trim() ||
      typeof segment.text !== 'string' || !segment.text.trim()) || new Set(segments.map(segment => segment.id)).size !== segments.length) {
    throw new Error('字幕数据不完整或编号重复，请重新导入字幕。');
  }
  if (prompt !== undefined && typeof prompt !== 'string') throw new Error('文章要求格式有误。');
  const instructions = '根据完整字幕和用户要求撰写有标题、连贯正文的文章，以字幕为依据，不要编造。' +
    '首次实质使用专业术语前先介绍该术语知识点，并提供速查表，包含通俗含义、例子、首次出现位置和用户自评列。' +
    '返回 JSON 对象，如 {"article":{"title":"标题","text":"正文","citations":[1]}}。' +
    'citations 使用至少一个实际支持正文的字幕编号，示例编号仅用于说明格式。' +
    (prompt?.trim() ? '\n用户要求：' + prompt.trim() : '');
  const localCompat = modelOptions?.provider === 'compat' && isLocalBaseUrl(modelOptions?.baseUrl);
  const maxAttempts = localCompat ? 2 : 1;
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const attemptPrompt = attempt === 0
        ? instructions
        : instructions + '\n注意：必须返回完整合法的 JSON，顶层包含 article 对象，含非空 title、text 与至少一个 1 到 ' + segments.length + ' 之间的整数数组 citations。';
      const { text, subtitleRows } = await content.generate({
        segments, prompt: attemptPrompt, question: '根据字幕生成文章', structured: true, structuredKey: 'article', structuredSchema
      }, modelOptions);
      const parsed = content.parseModelJson(text, ['article']);
      if (!parsed || !Object.hasOwn(parsed, 'article')) {
        throw new Error('文章格式有误，缺少 article 字段。请简化文章要求后重试。');
      }
      const { article } = parsed;
      if (typeof article?.title !== 'string' || !article.title.trim() || typeof article.text !== 'string' || !article.text.trim()) {
        throw new Error('文章缺少标题或正文。请缩短文章要求后重试。');
      }
      const citations = content.structuredCitationIds(article.citations, subtitleRows, '文章');
      return { article: { title: article.title.trim(), text: article.text.trim(), citations } };
    } catch (error) {
      lastError = error;
      const retryable = localCompat && attempt + 1 < maxAttempts && (
        error?.code === 'INVALID_SUBTITLE_CITATIONS' ||
        /格式有误|缺少标题或正文|未返回完整/.test(String(error?.message || ''))
      );
      if (!retryable) throw error;
    }
  }
  throw lastError;
}

module.exports = { generateArticle };
