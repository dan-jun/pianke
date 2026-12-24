const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function createRecorder(directory, options = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new TypeError('Recording directory must be an absolute path');
  }
  const maxChunkBytes = options.maxChunkBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < 1) {
    throw new RangeError('maxChunkBytes must be a positive safe integer');
  }
  let state = 'idle';
  let handle;
  let filePath;
  let queue = Promise.resolve();
  let stopPromise;
  let failure;

  async function cleanup() {
    if (handle) {
      const current = handle;
      handle = undefined;
      await current.close().catch(() => {});
    }
    if (filePath) await fs.unlink(filePath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async function start() {
    if (state !== 'idle') throw new Error('Recorder has already been started');
    state = 'starting';
    try {
      await fs.mkdir(directory, { recursive: true });
      // Exclusive creation ensures that cleanup can only remove our own file.
      for (;;) {
        const candidate = path.join(directory, `${randomUUID()}.webm`);
        try {
          handle = await fs.open(candidate, 'wx');
          filePath = candidate;
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
      }
      state = 'recording';
      return filePath;
    } catch (error) {
      state = 'failed';
      failure = error;
      await cleanup();
      throw error;
    }
  }

  function append(chunk) {
    if (state !== 'recording') return Promise.reject(new Error('Recorder is not recording'));
    if (!(chunk instanceof Uint8Array)) return Promise.reject(new TypeError('Recording chunk must be a Uint8Array'));
    if (chunk.byteLength > maxChunkBytes) return Promise.reject(new RangeError('Recording chunk exceeds maximum size'));
    const copy = Buffer.from(chunk);
    const operation = queue.then(async () => {
      if (failure) throw failure;
      try {
        await handle.writeFile(copy);
      } catch (error) {
        failure = error;
        state = 'failed';
        await cleanup();
        throw error;
      }
    });
    queue = operation.catch(() => {});
    return operation;
  }

  function finish() {
    if (state === 'cancelled') return Promise.reject(new Error('Recorder has been cancelled'));
    if (stopPromise) return stopPromise;
    if (state !== 'recording') return Promise.reject(failure || new Error('Recorder is not recording'));
    state = 'finishing';
    stopPromise = (async () => {
      await queue;
      if (failure) throw failure;
      try {
        await handle.close();
        handle = undefined;
        state = 'finished';
        return filePath;
      } catch (error) {
        failure = error;
        state = 'failed';
        await cleanup();
        throw error;
      }
    })();
    return stopPromise;
  }

  function cancel() {
    if (state === 'cancelled') return stopPromise || Promise.resolve();
    if (state === 'finishing' || state === 'finished') return Promise.reject(new Error('Recorder has already been finished'));
    if (state === 'starting') return Promise.reject(new Error('Recorder is starting'));
    state = 'cancelled';
    stopPromise = (async () => {
      await queue;
      await cleanup();
    })();
    return stopPromise;
  }

  return { start, append, finish, cancel };
}

module.exports = { createRecorder };

