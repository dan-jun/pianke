const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');
const fs = require('node:fs');

function createProduction(dataDir, options = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir) || !fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) {
    throw new Error('数据目录必须是现有绝对路径。');
  }
  const worker = path.join(__dirname.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked'), 'production_worker.py');
  const child = spawn(options.python || process.env.PIANKE_PYTHON || 'python', ['-X', 'utf8', worker, dataDir], {
    windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', ...(options.forgeRoot ? { PIANKE_FORGE_ROOT: options.forgeRoot } : {}) }
  });
  let next = 0, stderr = '', ended = false;
  const pending = new Map();
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  function stop(error) {
    ended = true;
    for (const { reject } of pending.values()) reject(new Error(`无法运行制作服务：${error || stderr.trim() || '工作进程已退出'}`));
    pending.clear();
  }
  child.on('error', error => stop(error.message));
  child.on('close', () => stop(stderr.trim()));
  readline.createInterface({ input: child.stdout }).on('line', line => {
    let row; try { row = JSON.parse(line); } catch { return; }
    const entry = pending.get(row.id); if (!entry) return;
    pending.delete(row.id);
    if (row.error) entry.reject(new Error(row.error)); else entry.resolve(row.result);
  });
  function request(op, args = {}) {
    if (ended) return Promise.reject(new Error('制作服务已关闭。'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      try { child.stdin.write(JSON.stringify({ ...args, id, op }) + '\n', error => { if (error && pending.has(id)) { pending.delete(id); reject(error); } }); }
      catch (error) { pending.delete(id); reject(error); }
    });
  }
  return {
    modes: () => request('modes'), list: () => request('list'),
    create: input => request('create', input), read: projectId => request('read', { projectId }),
    clone: projectId => request('clone', { projectId }),
    save: (projectId, spec) => request('save', { projectId, spec }),
    start: (projectId, action, voice) => request('start', { projectId, action, voice: action === 'render' ? voice : undefined }),
    job: jobId => request('job', { jobId }), cancel: jobId => request('cancel', { jobId }),
    isClosed: () => ended, close: () => child.stdin.end()
  };
}
module.exports = { createProduction };
