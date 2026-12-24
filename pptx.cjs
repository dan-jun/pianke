'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// python-pptx lives in its own isolated environment so the manim env is untouched.
function findPython() {
  const candidates = [
    process.env.PIANKE_PPTX_PYTHON,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Pianke', 'pptx-python', 'Scripts', 'python.exe') : '',
    process.env.PIANKE_PYTHON
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return '';
}

const probeCache = new Map();
const probePending = new Map();

function pptxStatus(options = {}) {
  const python = findPython();
  if (!python) {
    return { ready: false, python: '', detail: '未找到 PPTX Python 环境' };
  }
  if (!options.force && probeCache.has(python)) {
    return probeCache.get(python);
  }
  const probe = spawnSync(python, ['-c', 'import pptx; print("ok")'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  const ready = probe.status === 0;
  const result = {
    ready,
    python,
    detail: ready ? '已安装' : 'Python 缺少 python-pptx'
  };
  probeCache.set(python, result);
  return result;
}

async function pptxStatusAsync(options = {}) {
  const python = findPython();
  if (!python) {
    return { ready: false, python: '', detail: '未找到 PPTX Python 环境' };
  }
  if (!options.force && probeCache.has(python)) {
    return probeCache.get(python);
  }
  if (!options.force && probePending.has(python)) {
    return probePending.get(python);
  }
  const task = new Promise((resolve) => {
    let settled = false;
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      const result = { ready, python, detail: ready ? '已安装' : 'Python 缺少 python-pptx' };
      probeCache.set(python, result);
      probePending.delete(python);
      resolve(result);
    };
    let child;
    try {
      child = spawn(python, ['-c', 'import pptx; print("ok")'], { windowsHide: true });
    } catch {
      finish(false);
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false); }, 5000);
    child.on('error', () => { clearTimeout(timer); finish(false); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0); });
  });
  probePending.set(python, task);
  return task;
}

function run(command, args, { timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('生成 PPTX 超时。')); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-8000); });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => { clearTimeout(timer); reject(new Error('无法启动 Python：' + error.message)); });
    child.on('close', code => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop()); } catch { parsed = null; }
      if (code !== 0 || !parsed?.ok) {
        reject(new Error('生成 PPTX 失败：' + (parsed?.error || stderr.trim().split(/\r?\n/).pop() || `退出代码 ${code}`)));
        return;
      }
      resolve(parsed);
    });
  });
}

async function buildPptx({ title, slides, filePath } = {}) {
  if (!Array.isArray(slides) || !slides.length) throw new Error('没有可写入的页面。');
  if (typeof filePath !== 'string' || !filePath.trim() || path.extname(filePath).toLowerCase() !== '.pptx') {
    throw new Error('请选择 .pptx 保存路径。');
  }
  const python = findPython();
  if (!python) throw new Error('还没有 PPTX 环境。运行 pip install python-pptx 后再试。');
  const spec = {
    title: String(title || '课件').slice(0, 200),
    slides: slides.slice(0, 120).map(slide => ({
      title: String(slide.title || '').slice(0, 200),
      image: typeof slide.image === 'string' ? slide.image : '',
      notes: String(slide.notes || '').slice(0, 4000)
    }))
  };
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pianke-pptx-'));
  const specPath = path.join(workDir, 'deck.json');
  const target = path.resolve(filePath);
  const temporary = path.join(path.dirname(target), `.pianke-pptx-${randomUUID()}.pptx`);
  try {
    await fs.promises.writeFile(specPath, JSON.stringify(spec), 'utf8');
    const worker = path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), 'pptx_worker.py');
    const result = await run(python, ['-X', 'utf8', worker, specPath, temporary]);
    const stat = await fs.promises.stat(temporary).catch(() => null);
    if (!stat || !stat.size) throw new Error('生成 PPTX 失败：没有写出版面文件。');
    await fs.promises.rename(temporary, target);
    return { file: target, slides: result.slides };
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
    await fs.promises.unlink(temporary).catch(() => {});
  }
}

module.exports = { buildPptx, pptxStatus, pptxStatusAsync, findPython };
