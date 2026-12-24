'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { serviceLabel, chatCompletionsUrl, isLocalBaseUrl, authHeaders } = require('./chat-api.cjs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ffmpeg } = require('./media-tools.cjs');
const { mapPool, defaultConcurrency } = require('./async-pool.cjs');
const { buildLocalTemplateKwargs, parseModelJson } = require('./content.cjs');

const MAX_FRAMES = 600;
const MAX_IMAGE = 5 * 1024 * 1024;
const MIN_INTERVAL = 0.5;

// Region is given as fractions of the frame so the caller never needs to know
// the video resolution. The default is the bottom strip subtitles usually sit in.
const DEFAULT_REGION = { x: 0, y: 0.7, width: 1, height: 0.3 };

function normalizeRegion(region) {
  const value = region ?? DEFAULT_REGION;
  const parts = { x: value.x ?? 0, y: value.y ?? 0.7, width: value.width ?? 1, height: value.height ?? 0.3 };
  for (const [name, number] of Object.entries(parts)) {
    if (!Number.isFinite(number) || number < 0 || number > 1) throw new Error(`字幕区域的 ${name} 必须是 0 到 1 之间的比例。`);
  }
  if (parts.width <= 0 || parts.height <= 0) throw new Error('字幕区域的宽和高必须大于 0。');
  if (parts.x + parts.width > 1.0001 || parts.y + parts.height > 1.0001) throw new Error('字幕区域不能超出画面。');
  return parts;
}

const amount = number => Math.round(number * 10000) / 10000;

function cropFilter(region) {
  return `crop=iw*${amount(region.width)}:ih*${amount(region.height)}:iw*${amount(region.x)}:ih*${amount(region.y)}`;
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => reject(new Error(`无法启动 ${command}：${error.message}`)));
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`抽样画面失败：${stderr.trim() || `ffmpeg 退出代码 ${code}`}`)));
  });
}

async function sampleFrames(input, { region, interval, duration, directory } = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请选择视频文件。');
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('缺少存放抽样画面的目录。');
  if (!Number.isFinite(interval) || interval < MIN_INTERVAL || interval > 600) throw new Error('识别间隔需在 0.5 到 600 秒之间。');
  if (!Number.isFinite(duration) || duration <= 0 || duration > 6 * 3600) throw new Error('无法读取视频时长。');
  const area = normalizeRegion(region);
  const count = Math.ceil(duration / interval);
  if (count > MAX_FRAMES) throw new Error(`按当前间隔需要 ${count} 张画面，超过上限 ${MAX_FRAMES}，请调大间隔。`);
  await fs.mkdir(directory, { recursive: true });
  // Round source timestamps up to keep the frame displayed at each target time.
  // The default nearest rounding can select a frame almost half an interval later.
  await run(ffmpeg(), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-t', String(duration), '-i', path.resolve(input),
    '-frames:v', String(count), '-vf', `fps=1/${interval}:start_time=0:round=up:eof_action=pass,${cropFilter(area)}`,
    '-y', path.join(directory, 'f%04d.png')]);
  const names = (await fs.readdir(directory)).filter(name => /^f\d{4,}\.png$/.test(name))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (names.length > count) console.warn(`采样目录中有 ${names.length} 张画面，已截取至上限 ${count} 张。`);
  return names.slice(0, count).map((name, index) => ({
    time: index * interval,
    end: Math.min(duration, (index + 1) * interval),
    path: path.join(directory, name)
  }));
}

// Identical crops only need one recognition call; the plan maps every sample back.
async function dedupeFrames(samples) {
  const hashed = await mapPool(samples, 16, async (sample) => {
    const bytes = await fs.readFile(sample.path);
    const hash = createHash('sha1').update(bytes).digest('hex');
    return { bytes, hash, time: sample.time };
  });
  const seen = new Map();
  const unique = [];
  const plan = [];
  for (const item of hashed) {
    if (seen.has(item.hash)) { plan.push(seen.get(item.hash)); continue; }
    seen.set(item.hash, unique.length);
    plan.push(unique.length);
    unique.push({ bytes: item.bytes, time: item.time });
  }
  return { unique, plan };
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.trim()).filter(Boolean).join('\n');
}

async function recognizeFrame(image, { key, provider = 'deepseek', model = 'deepseek-flash', baseUrl, visionModel, request = fetch, translate = false } = {}) {
  if (!['deepseek', 'compat'].includes(provider)) throw new Error('硬字幕识别目前只支持 DeepSeek 或「兼容接口」的视觉模型。');
  const endpoint = chatCompletionsUrl(provider, baseUrl);
  const chosenModel = visionModel || model;
  const service = serviceLabel(provider);
  const localCompat = provider === 'compat' && isLocalBaseUrl(baseUrl);
  if ((typeof key !== 'string' || !key.trim()) && !localCompat) throw new Error('请在模型设置中配置 API 密钥。');
  if (!Buffer.isBuffer(image) || !image.length || image.length > MAX_IMAGE) throw new Error('画面图片无效或超过 5 MB。');
  const png = image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff;
  if (!png && !jpeg) throw new Error('画面图片必须为 JPEG 或 PNG。');
  const signal = AbortSignal.timeout(localCompat ? 360_000 : 120_000);
  let response;
  try {
    response = await request(endpoint, {
      method: 'POST', headers: authHeaders(key),
      signal,
      ...(localCompat ? { redirect: 'error' } : {}),
      body: JSON.stringify({
        model: chosenModel, max_tokens: 1000, response_format: { type: 'json_object' },
        ...(localCompat ? { chat_template_kwargs: buildLocalTemplateKwargs('off') } : {}),
        messages: [
          { role: 'system', content: translate
            ? '识别当前图片中清晰可见的文字，按原顺序翻译成简体中文。保留原有换行、公式和符号，人名与机构名可保留英文。仅输出译文，没有可辨认的文字时返回 {"text":""}。'
            : '逐字抄录当前图片中清晰可见的文字，保留原有顺序、换行、标点、数字和符号。不要翻译或补全。没有可辨认的文字时返回 {"text":""}。' },
          { role: 'user', content: [
            { type: 'text', text: translate
              ? '识别这张图里的文字并翻译成简体中文。只返回 JSON：{"text":"中文译文"}'
              : '识别这张字幕区域图片里的文字。只返回 JSON：{"text":"识别到的文字"}' },
            { type: 'image_url', image_url: { url: `data:image/${png ? 'png' : 'jpeg'};base64,${image.toString('base64')}` } }
          ] }
        ]
      })
    });
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') throw new Error('模型请求超时，请重试。');
    throw new Error('模型连接失败，请检查网络。');
  }
  if (!response.ok) {
    const messages = { 400: '请求被拒绝：视觉任务需要能读图片的模型，请检查设置里的「视觉模型」。', 401: `${service} 密钥未通过验证。`, 402: `${service} 账户余额不足，请先充值。`, 403: '当前密钥没有调用该模型的权限。', 429: `${service} 请求受限，请检查用量或稍后再试。` };
    throw new Error(messages[response.status] || `${service} 请求失败（${response.status}）。`);
  }
  let result;
  try { result = await response.json(); } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') throw new Error('模型请求超时，请重试。');
    throw new Error('模型返回的结果格式有误。');
  }
  const choice = result?.choices?.[0];
  if (choice?.finish_reason === 'length') throw new Error('模型未返回完整结果（达到输出长度上限）。');
  if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') throw new Error('模型未返回完整结果。');
  const parsed = parseModelJson(choice.message.content, ['text']);
  if (!parsed) throw new Error('硬字幕识别结果格式有误，请重试。');
  if (typeof parsed.text === 'string') return cleanText(parsed.text);
  throw new Error('硬字幕识别结果缺少文字字段，请重试。');
}

// Consecutive samples with the same text become one cue; a blank sample ends it.
function mergeRecognized(samples, texts, interval) {
  if (!Array.isArray(samples) || !Array.isArray(texts) || samples.length !== texts.length) {
    throw new Error('采样画面与识别结果数量不一致。');
  }
  const segments = [];
  let current = null;
  const close = time => {
    if (!current) return;
    current.end = time;
    segments.push(current);
    current = null;
  };
  samples.forEach((sample, index) => {
    const text = cleanText(texts[index]);
    if (!text) { close(sample.time); return; }
    if (current && current.text === text) return;
    close(sample.time);
    current = { start: sample.time, end: 0, text };
  });
  if (current) {
    const last = samples.at(-1);
    close(last.end ?? Math.round((last.time + interval) * 1000) / 1000);
  }
  return segments.filter(segment => segment.end > segment.start);
}

async function recognizeSamples(samples, interval, options = {}) {
  if (!samples.length) throw new Error('这段视频没有采样到画面。');
  const { unique, plan } = await dedupeFrames(samples);
  const recognized = await mapPool(unique, defaultConcurrency(options, options.translate ? 1 : 4), async frame => {
    try {
      return { text: await recognizeFrame(frame.bytes, options) };
    } catch (error) {
      return { error };
    }
  });
  const results = plan.map(index => recognized[index]);
  const failedFrames = results.filter(result => 'error' in result).length;
  if (failedFrames === samples.length) {
    const cause = results[0].error;
    throw new Error(`全部 ${failedFrames} 张画面识别失败：${cause?.message || cause}`, { cause });
  }
  if (failedFrames) {
    const details = [];
    for (const [index, result] of results.entries()) {
      if ('error' in result) details.push(`${samples[index].time} 秒（${result.error.message}）`);
      if (details.length === 5) break;
    }
    const task = options.translate ? '翻译' : '识别';
    console.warn(`画面${task}有 ${failedFrames}/${samples.length} 张失败：${details.join('、')}${failedFrames > details.length ? '等' : ''}`);
  }
  const segments = mergeRecognized(samples, results.map(result => result.text), interval);
  return { segments, frames: samples.length, uniqueFrames: unique.length, failedFrames };
}

async function extractHardSubtitles(input, options = {}) {
  const interval = options.interval ?? 2;
  const region = normalizeRegion(options.region);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-ocr-'));
  try {
    const samples = await sampleFrames(input, { region, interval, duration: options.duration, directory });
    const result = await recognizeSamples(samples, interval, { ...options, translate: false });
    if (!result.segments.length) {
      if (result.failedFrames) throw new Error(`有 ${result.failedFrames} 张画面识别失败，其余画面未识别到文字，请重试。`);
      throw new Error('没有在选定的区域里识别到文字，请调整区域或间隔后重试。');
    }
    return result;
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

module.exports = { extractHardSubtitles, mergeRecognized, normalizeRegion, sampleFrames, dedupeFrames, recognizeFrame, recognizeSamples, DEFAULT_REGION };
