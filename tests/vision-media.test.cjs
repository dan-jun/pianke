'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createAiHandlers, useMediaFile } = require('../ipc/ai-ipc.cjs');

const demo = path.join(__dirname, '..', 'demo', 'demo.mp4');

test('vision translation stages bundled media and cleans up on success and failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-vision-media-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const scratch = path.join(root, 'scratch');
  const mediaPath = path.join(root, 'app.asar', 'demo', 'demo.mp4');
  await fs.mkdir(path.dirname(mediaPath), { recursive: true });
  await fs.mkdir(scratch);
  const project = { id: 'bundled', mediaPath };
  const app = { getPath: () => scratch };
  const input = { interval: 5, duration: 4 };

  for (const scenario of ['success', 'recognition failure', 'sampling failure', 'missing media']) {
    await t.test(scenario, async () => {
      if (scenario === 'sampling failure') await fs.writeFile(mediaPath, 'invalid video');
      else if (scenario === 'missing media') await fs.unlink(mediaPath);
      else await fs.copyFile(demo, mediaPath);

      const jobs = new Set();
      const saved = [];
      let stagedPath;
      let stageCalls = 0;
      let modelCalls = 0;
      const { translateVision } = createAiHandlers({
        jobs, app, findProject: () => project, put: update => saved.push(update),
        withUsableMedia(current, action) {
          stageCalls++;
          return useMediaFile(current, async source => {
            stagedPath = source;
            assert.notEqual(source, current.mediaPath);
            assert.match(path.basename(path.dirname(source)), /^pianke-frame-/);
            assert.ok((await fs.stat(source)).isFile());
            return action(source);
          }, app);
        },
        visionModelSettings: () => ({
          key: 'test', request: async () => {
            modelCalls++;
            await assert.rejects(fs.stat(stagedPath), { code: 'ENOENT' });
            const dirs = await fs.readdir(scratch);
            assert.equal(dirs.length, 1);
            assert.match(dirs[0], /^pianke-vt-/);
            assert.ok((await fs.readdir(path.join(scratch, dirs[0]))).some(name => name.endsWith('.png')));
            if (scenario === 'recognition failure') return new Response('', { status: 401 });
            return Response.json({
              choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text: '示例译文' }) } }]
            });
          }
        })
      });

      if (scenario === 'success') {
        const result = await translateVision(project.id, input);
        assert.equal(result.frames, 1);
        assert.equal(result.failedFrames, 0);
        assert.equal(result.segments[0].text, '示例译文');
        assert.deepEqual(saved[0].visionSubs, result.segments);
        assert.equal(modelCalls, 1);
      } else {
        const error = {
          'recognition failure': /全部.*识别失败.*密钥/,
          'sampling failure': /抽样画面失败/,
          'missing media': { code: 'ENOENT' }
        }[scenario];
        await assert.rejects(translateVision(project.id, input), error);
        assert.equal(saved.length, 0);
        assert.equal(modelCalls, scenario === 'recognition failure' ? 1 : 0);
      }
      assert.equal(stageCalls, 1);
      assert.equal(jobs.size, 0);
      assert.deepEqual(await fs.readdir(scratch), []);
      if (scenario !== 'missing media') assert.ok((await fs.stat(mediaPath)).isFile());
    });
  }
});
