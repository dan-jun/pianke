'use strict';

const { ChildProcess } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const retryable = new Set(['EBUSY', 'EACCES', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

function limit(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('cleanup-timeout'), { code: 'ETIMEDOUT' })), ms);
  })]).finally(() => clearTimeout(timer));
}

async function cleanupStep(target, action, ms = 5000) {
  try {
    await limit(Promise.resolve().then(action), ms);
    return { target, status: 'ok' };
  } catch (error) {
    const reason = retryable.has(error?.code) || ['ETIMEDOUT', 'cleanup-scope', 'directory-remains'].includes(error?.code)
      ? error.code : 'operation-failed';
    return { target, status: 'failed', reason };
  }
}

async function launchOwned(children, launch, signal) {
  // Keep the actual child handle even if Playwright rejects before returning an application or browser.
  const marker = '--pianke-test-run=' + randomUUID();
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (!options.args?.includes(marker)) return spawn.call(this, options);
    signal?.throwIfAborted();
    const result = spawn.call(this, options);
    if (this.pid) children.add(this);
    return result;
  };
  try {
    const instance = await launch(marker);
    const child = instance.process?.();
    if (child?.pid) children.add(child);
    return instance;
  } finally {
    ChildProcess.prototype.spawn = spawn;
  }
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function closeProcess(target, child, close, launchFailed) {
  const outcome = (status, reason, closeError) => ({
    target, status, reason, exited: hasExited(child), exitCode: child.exitCode, signal: child.signalCode,
    ...(closeError && { closeError })
  });
  if (hasExited(child)) {
    return launchFailed ? outcome('ok', 'failed-launch-reaped') : outcome('failed', 'exited-before-close');
  }

  let onExit;
  const exited = new Promise(resolve => { onExit = resolve; child.once('exit', onExit); });
  let reason = 'launch-did-not-close';
  try {
    if (close) {
      let request = 'pending';
      const closed = close().then(() => { request = 'completed'; }, () => { request = 'rejected'; });
      await limit(Promise.all([closed, exited]), 8000).catch(() => {});
      if (request === 'completed' && child.exitCode === 0 && child.signalCode === null) {
        return outcome('ok', 'graceful-exit');
      }
      if (request === 'rejected') reason = 'close-rejected';
      else if (request === 'pending') reason = 'close-timeout';
      else reason = hasExited(child) ? 'abnormal-exit' : 'exit-timeout';
    }
    if (hasExited(child)) return outcome('failed', reason);

    // Node signals the process represented by this handle. Never target a name or a PID from a process list.
    let signalled = false;
    try { signalled = child.kill('SIGKILL'); } catch { /* Check the exit independently. */ }
    await limit(exited, 5000).catch(() => {});
    if (!hasExited(child)) return outcome('failed', signalled ? 'exit-unconfirmed' : 'kill-failed', reason);
    return outcome(signalled ? 'forced' : 'failed', reason);
  } finally {
    child.off('exit', onExit);
  }
}

async function closeOwnedProcesses(target, children, close) {
  if (close && !children.size) {
    const attempt = await cleanupStep(target, close);
    return [{ target, status: 'failed', reason: 'child-handle-unavailable', exited: false,
      ...(attempt.reason && { closeError: attempt.reason }) }];
  }
  let closePromise;
  const request = close && (() => closePromise ??= Promise.resolve().then(close));
  return Promise.all([...children].map(child => closeProcess(target, child, request, !close)));
}

async function createRunDirectory(prefix) {
  const temp = os.tmpdir();
  if (!path.isAbsolute(temp) || /^[/\\]{2}/.test(temp)) throw new Error('temporary directory must be local');
  const parent = await fs.realpath(temp);
  if (/^[/\\]{2}/.test(parent)) throw new Error('temporary directory must be local');
  const directory = await fs.mkdtemp(path.join(parent, prefix));
  const { dev, ino } = await fs.lstat(directory, { bigint: true });
  return { directory, parent, prefix, dev, ino };
}

async function lstatIfPresent(directory) {
  try { return await fs.lstat(directory, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function removeRunDirectory(run, processResults) {
  const target = 'temporary-directories';
  if (processResults.some(result => result.exited === false)) {
    return { target, status: 'failed', reason: 'process-exit-unconfirmed' };
  }
  const { directory, parent, prefix, dev, ino } = run;
  return cleanupStep(target, async () => {
    // Allow time for Windows to release file and directory handles after the child exit event.
    const delays = [0, 150, 350, 700, 1200, 2000, 3000, 4000, 5000];
    for (const [index, backoff] of delays.entries()) {
      if (backoff) await delay(backoff);
      const stat = await lstatIfPresent(directory);
      if (!stat) return;
      const resolved = stat.isDirectory() && await fs.realpath(directory);
      if (!resolved || path.relative(directory, resolved) || path.relative(parent, path.dirname(resolved)) ||
          !path.basename(resolved).startsWith(prefix) || stat.dev !== dev || stat.ino !== ino) {
        throw Object.assign(new Error('cleanup-scope'), { code: 'cleanup-scope' });
      }
      try {
        await fs.rm(resolved, { recursive: true, force: true });
      } catch (error) {
        if (index + 1 < delays.length && retryable.has(error.code)) continue;
        throw error;
      }
      if (await lstatIfPresent(directory)) {
        throw Object.assign(new Error('directory-remains'), { code: 'directory-remains' });
      }
      return;
    }
  }, 30000);
}

async function releasePageMedia(target, page) {
  return cleanupStep(target, async () => {
    if (page.isClosed()) return;
    const released = await page.evaluate(() => {
      window.__piankeRealMediaProbe?.stop?.();
      const players = [...document.querySelectorAll('video, audio')];
      for (const media of players) {
        media.pause();
        media.srcObject = null;
        media.removeAttribute('src');
        for (const source of media.querySelectorAll('source[src]')) source.removeAttribute('src');
        media.load();
      }
      return players.every(media => media.paused && !media.srcObject && !media.hasAttribute('src'));
    });
    if (!released) throw new Error('media-still-attached');
  });
}

function exitIfCleanupKeepsRunnerAlive() {
  setTimeout(() => {
    const outcome = { event: 'cleanup', target: 'test-runner', status: 'failed', reason: 'handles-still-open' };
    process.stderr.write(JSON.stringify(outcome) + '\n', () => process.exit(1));
  }, 5000).unref();
}

module.exports = {
  cleanupStep, closeOwnedProcesses, createRunDirectory, exitIfCleanupKeepsRunnerAlive, launchOwned,
  releasePageMedia, removeRunDirectory
};
