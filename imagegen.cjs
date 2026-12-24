'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_PROMPT = 2000;
const MAX_COUNT = 4;
const MAX_BYTES = 20 * 1024 * 1024;

const sizePattern = /^\d{2,5}x\d{2,5}$/;

// The endpoint is whatever the user configured; only the well-known suffix is
// appended when they pasted a base URL.
function generationsUrl(endpoint) {
  let address;
  try { address = new URL(String(endpoint ?? '').trim()); } catch { throw new Error('请输入有效的接口地址。'); }
  if (address.protocol !== 'http:' && address.protocol !== 'https:') throw new Error('接口地址必须是 http 或 https。');
  if (address.username || address.password) throw new Error('接口地址不能包含用户名或密码。');
  const href = address.href.replace(/\/+$/, '');
  return /\/images\/generations$/i.test(href) ? href : href + '/images/generations';
}

function sniff(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function stamp(date = new Date()) {
  const pair = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pair(date.getMonth() + 1)}${pair(date.getDate())}-${pair(date.getHours())}${pair(date.getMinutes())}${pair(date.getSeconds())}`;
}

async function generateImages({ prompt, count = 1, size = '1024x1024', directory } = {},
  { endpoint, key, model, request = fetch, timeoutMs = 180000, now = () => new Date() } = {}) {
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (!text) throw new Error('请填写画面要求。');
  if (text.length > MAX_PROMPT) throw new Error(`画面要求不能超过 ${MAX_PROMPT} 字。`);
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) throw new Error(`张数必须是 1 到 ${MAX_COUNT} 之间的整数。`);
  if (typeof size !== 'string' || !sizePattern.test(size.trim())) throw new Error('画幅格式应类似 1024x1024。');
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('请选择保存位置。');
  if (typeof key !== 'string' || !key.trim()) throw new Error('请先填写图片接口的 API 密钥。');
  if (typeof model !== 'string' || !model.trim()) throw new Error('请先填写图片模型名。');
  const url = generationsUrl(endpoint);
  let response;
  try {
    response = await request(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model: model.trim(), prompt: text, n: count, size: size.trim() })
    });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? '图片接口超时，请稍后再试。' : '图片接口连接失败，请检查地址和网络。');
  }
  if (!response.ok) {
    const messages = { 401: '图片接口密钥未通过验证。', 403: '当前密钥没有调用图片模型的权限。', 429: '图片接口请求受限，请检查用量。' };
    throw new Error(messages[response.status] || `图片接口请求失败（${response.status}）。`);
  }
  let result;
  try { result = await response.json(); } catch { throw new Error('图片接口返回的结果格式有误。'); }
  if (!Array.isArray(result?.data) || !result.data.length) throw new Error('图片接口没有返回图片。');
  const written = [];
  const output = path.resolve(directory);
  await fs.mkdir(output, { recursive: true });
  try {
    for (const [index, item] of result.data.slice(0, count).entries()) {
      let bytes;
      if (typeof item?.b64_json === 'string' && item.b64_json.trim()) {
        bytes = Buffer.from(item.b64_json, 'base64');
      } else if (typeof item?.url === 'string' && /^https?:/i.test(item.url)) {
        let image;
        try {
          image = await request(item.url, { signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
          throw new Error(error.name === 'TimeoutError' ? '下载生成的图片超时。' : '无法下载生成的图片。');
        }
        if (!image.ok) throw new Error(`下载生成的图片失败（${image.status}）。`);
        bytes = Buffer.from(await image.arrayBuffer());
      } else {
        throw new Error('图片接口返回的条目既没有图片数据也没有地址。');
      }
      if (bytes.length > MAX_BYTES) throw new Error('生成的图片超过 20 MB，已停止保存。');
      const extension = sniff(bytes);
      if (!extension) throw new Error('接口返回的不是 PNG、JPEG 或 WebP 图片。');
      const file = path.join(output, `配图-${stamp(now())}-${written.length + 1}.${extension}`);
      await fs.writeFile(file, bytes);
      written.push(file);
    }
  } catch (error) {
    // A half-finished batch is worse than none: clear what this call wrote.
    for (const file of written) await fs.unlink(file).catch(() => {});
    throw error;
  }
  if (!written.length) throw new Error('图片接口没有返回可保存的图片。');
  return { files: written };
}

module.exports = { generateImages, generationsUrl, sniff, MAX_COUNT };
