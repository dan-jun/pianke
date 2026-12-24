const content = require('./content.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ffmpeg } = require('./media-tools.cjs');
const { synthesizeWindowsVoice, throwIfVoiceCancelled } = require('./local-voice.cjs');

function normalizeSpeechVoice(voice = '') {
  if (!['', 'deepseek', 'windows'].includes(voice)) throw new Error('不支持这个配音选项。');
  return voice || 'deepseek';
}

function validateTurns(turns) {
  if (!Array.isArray(turns) || !turns.length || turns.length > 100 || turns.some(t => !t || !['A', 'B'].includes(t.speaker) || typeof t.text !== 'string' || !t.text.trim())) throw new Error('对话内容格式有误。');
  return turns.map(t => ({ speaker: t.speaker, text: t.text.trim() }));
}

const podcastSchema = content.jsonObjectSchema({
  podcast: content.jsonObjectSchema({
    turns: {
      type: 'array',
      items: content.jsonObjectSchema({
        speaker: { type: 'string', enum: ['A', 'B'] },
        text: { type: 'string' }
      })
    }
  })
});

function parsePodcastPayload(raw) {
  let parsed = content.parseModelJson(raw, ['podcast']) ||
    content.parseModelJson(raw, ['turns']) ||
    content.parseModelJson(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      Object.hasOwn(parsed, 'text') && !Object.hasOwn(parsed, 'podcast') && !Object.hasOwn(parsed, 'turns')) {
    if (typeof parsed.text === 'string') {
      parsed = content.parseModelJson(parsed.text, ['podcast']) ||
        content.parseModelJson(parsed.text, ['turns']) ||
        content.parseModelJson(parsed.text);
    } else if (parsed.text && typeof parsed.text === 'object') {
      parsed = parsed.text;
    }
  }
  return parsed;
}

async function generatePodcast({ segments } = {}, modelOptions = {}) {
  if (!Array.isArray(segments) || !segments.length || segments.some(s => !s || typeof s.text !== 'string' || !s.text.trim())) throw new Error('请先导入有效字幕。');
  const prompt = '仅依据字幕生成自然的双人讲解对话，不要编造字幕之外的事实，字幕不足时明确说明。首次实质使用专业术语前先介绍该术语知识点；对话中提供术语速查表，包含通俗含义、例子、首次出现位置和用户自评。直接返回 JSON 对象 {"podcast":{"turns":[{"speaker":"A","text":"内容"},{"speaker":"B","text":"内容"}]}}。';
  // 模型偶尔不给 JSON（写成散文或加了大段说明），把首次尝试放进 try/catch 以便失败时真正重试一次。
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const attemptResult = await content.generate({
        segments,
        prompt,
        question: '根据字幕生成双人讲解对话',
        structured: true,
        structuredKey: 'podcast',
        structuredSchema: podcastSchema
      }, modelOptions);
      const lastRaw = String(attemptResult?.text ?? '');
      // 兼容三种模型输出：{text:'{podcast:...}'} 信封、直接 {podcast:{turns}}、直接 turns 数组。
      const parsed = parsePodcastPayload(lastRaw);
      if (!parsed) throw new Error('对话结果格式有误（模型连续两次没给 JSON）。');
      const turns = validateTurns(parsed?.podcast?.turns ?? parsed?.turns ?? (Array.isArray(parsed) ? parsed : undefined));
      if (!turns.some(t => t.speaker === 'A') || !turns.some(t => t.speaker === 'B')) throw new Error('对话需要两位讲解者。');
      return { podcast: { turns } };
    } catch (error) {
      lastError = error;
      const retryable = /格式有误|没给 JSON|没有给 JSON|两位|未返回完整|未返回可用/.test(String(error?.message || ''));
      if (!retryable || attempt === 1) throw error;
    }
  }
  throw lastError;
}

function audioForTurn(turn, { key, signal, socketFactory }) {
  const billed = [...turn.text].reduce((n, c) => n + (/\p{Script=Han}/u.test(c) ? 2 : 1), 0);
  if (billed > 10000 || Buffer.byteLength(JSON.stringify({ event: 'text', text: turn.text })) > 65536) throw new Error('单段文字超过语音服务限制。');
  return new Promise((resolve, reject) => {
    let socket, done = false, chunks = [], bytes = 0;
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      try { socket?.close(); } catch {}
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new Error('语音合成已取消。'));
    const timer = setTimeout(() => finish(new Error('语音合成超时。')), 30 * 60 * 1000);
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      socket = socketFactory(`wss://api.deepseek.com/v1/tools/tts?voice_id=${turn.speaker === 'A' ? 'stella' : 'tide'}&format=pcm`, ['tts', `bearer.${key}`]);
      socket.binaryType = 'arraybuffer';
      socket.addEventListener('open', () => {
        try { socket.send(JSON.stringify({ event: 'text', text: turn.text })); socket.send(JSON.stringify({ event: 'finish_text' })); }
        catch { finish(new Error('语音服务连接失败。')); }
      });
      socket.addEventListener('message', event => {
        if (typeof event.data === 'string') {
          let message; try { message = JSON.parse(event.data); } catch { return finish(new Error('语音服务响应无效。')); }
          if (message.event !== 'finish' || message.code !== 'success' || !bytes || bytes % 2) return finish(new Error('语音合成未完整完成。'));
          return finish(null, Buffer.concat(chunks, bytes));
        }
        if (!(event.data instanceof ArrayBuffer)) return finish(new Error('语音数据格式无效。'));
        const chunk = Buffer.from(event.data); bytes += chunk.length;
        if (bytes > 30 * 60 * 24000 * 2) return finish(new Error('语音数据超过服务限制。'));
        chunks.push(chunk);
      });
      socket.addEventListener('error', () => finish(new Error('语音服务连接失败。')));
      socket.addEventListener('close', () => finish(new Error('语音合成中途断开。')));
    } catch { finish(new Error('无法连接语音服务。')); }
  });
}

function mergeAudio(files, output, signal, format) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('语音合成已取消。'));
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    for (const file of files) {
      if (format === 'pcm') args.push('-f', 's16le', '-ar', '24000', '-ac', '1');
      args.push('-i', file);
    }
    args.push('-filter_complex', files.map((_, i) => `[${i}:a]`).join('') + `concat=n=${files.length}:v=0:a=1[out]`,
      '-map', '[out]', '-ar', '24000', '-ac', '1', '-c:a', 'pcm_s16le', '-f', 'wav', '-y', output);
    const child = spawn(ffmpeg(), args, { windowsHide: true, stdio: 'ignore' });
    let aborted = false;
    const abort = () => { aborted = true; child.kill(); };
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', () => { signal?.removeEventListener('abort', abort); reject(new Error('无法启动 ffmpeg。')); });
    child.once('close', code => { signal?.removeEventListener('abort', abort); code === 0 && !aborted ? resolve() : reject(new Error(aborted ? '语音合成已取消。' : '音频合并失败。')); });
  });
}

async function synthesizePodcast({ turns, destination, voice } = {}, {
  provider = 'deepseek', key, signal, socketFactory = (url, protocols) => new WebSocket(url, protocols),
  windowsOptions
} = {}) {
  turns = validateTurns(turns);
  const local = normalizeSpeechVoice(voice) === 'windows';
  if (!local && (provider !== 'deepseek' || !key || typeof key !== 'string')) throw new Error('请配置 DeepSeek 密钥。');
  if (typeof destination !== 'string' || !destination.trim() || path.extname(destination).toLowerCase() !== '.wav') throw new Error('请选择 WAV 输出路径。');
  throwIfVoiceCancelled(signal);
  const target = path.resolve(destination);
  const dir = await fs.mkdtemp(path.join(path.dirname(target), '.podcast-'));
  try {
    let files = [];
    let details = {};
    if (local) {
      const result = await synthesizeWindowsVoice(turns, dir, { ...windowsOptions, signal });
      files = result.files;
      details = { sharedVoice: result.sharedVoice, turnDurations: result.turnDurations };
    } else {
      for (const [index, turn] of turns.entries()) {
        const audio = await audioForTurn(turn, { key, signal, socketFactory });
        const file = path.join(dir, index + '.pcm');
        await fs.writeFile(file, audio);
        files.push(file);
      }
    }
    const output = path.join(dir, 'output.wav');
    await mergeAudio(files, output, signal, local ? 'wav' : 'pcm');
    throwIfVoiceCancelled(signal);
    await fs.rename(output, target);
    return { path: target, ...details };
  } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
module.exports = { generatePodcast, synthesizePodcast, normalizeSpeechVoice };
