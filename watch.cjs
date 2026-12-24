'use strict';

const fs = require('node:fs');
const path = require('node:path');

const mediaExtensions = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.mp3', '.m4a', '.wav', '.ogg']);

const isMediaFile = file => mediaExtensions.has(path.extname(file).toLowerCase());

// Only the direct children are watched, matching how the folder is scanned when
// it is added. A file counts as ready once its size stops changing.
function createFolderWatcher(directory, options = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new TypeError('监控目录必须是绝对路径');
  const onFile = options.onFile;
  if (typeof onFile !== 'function') throw new TypeError('onFile 必须是函数');
  const settleMs = options.settleMs ?? 1200;
  const pollMs = options.pollMs ?? 300;
  const onError = options.onError;
  const pending = new Map();
  let closed = false;
  let timer;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { watcher.close(); } catch { /* Already closed. */ }
  };
  const watcher = fs.watch(directory, (event, filename) => {
    if (!filename) return;
    const file = path.resolve(directory, filename.toString());
    if (!isMediaFile(file)) return;
    if (!pending.has(file)) pending.set(file, { size: -1, stableAt: 0 });
  });
  // A removed folder, a dropped network share or an exhausted handle emits
  // 'error'; without a listener that would crash the main process.
  watcher.on('error', error => {
    close();
    try { onError?.(error); } catch { /* Reporting must not throw here. */ }
  });
  timer = setInterval(() => {
    if (closed) return;
    const now = Date.now();
    for (const [file, entry] of pending) {
      let size;
      try { size = fs.statSync(file).size; } catch { pending.delete(file); continue; }
      if (size !== entry.size) { entry.size = size; entry.stableAt = 0; continue; }
      if (!entry.stableAt) { entry.stableAt = now; continue; }
      if (now - entry.stableAt < settleMs) continue;
      pending.delete(file);
      if (size > 0) onFile(file);
    }
  }, pollMs);
  return {
    directory,
    close,
    pending: () => pending.size
  };
}

module.exports = { createFolderWatcher, isMediaFile, mediaExtensions };
