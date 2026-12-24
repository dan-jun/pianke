const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProduction } = require('../production.cjs');

test('real service creates, saves and queries a grounded draft and job', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pianke-production-'));
  const client = createProduction(dir);
  t.after(() => { client.close(); });
  const modes = await client.modes();
  assert.ok(modes.modes.length);
  const draft = await client.create({ mode: modes.modes[0].id, title: '课程', segments: [{ id: 'source-1', text: '课程中的真实内容' }] });
  assert.deepEqual(draft.spec.pages[0].citations, ['source-1']);
  assert.equal(draft.spec.pages[0].narration, '课程中的真实内容');
  assert.equal((await client.list()).length, 1);
  draft.spec.pages[0].narration = '编辑后的内容';
  await client.save(draft.id, draft.spec);
  assert.equal((await client.read(draft.id)).spec.pages[0].narration, '编辑后的内容');
  await assert.rejects(client.read('../escape'), /invalid project id/);
  await assert.rejects(client.create({ mode: modes.modes[0].id, title: '空', segments: [] }), /字幕/);
  await assert.rejects(client.start(draft.id, 'invalid'), /不支持/);
  if (!modes.dependencies.ready) await assert.rejects(client.start(draft.id, 'render'), /dependencies are missing/);
  const job = await client.start(draft.id, 'generate');
  let result = await client.job(job.id);
  for (let i = 0; i < 100 && result.status === 'running'; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    result = await client.job(job.id);
  }
  assert.equal(result.status, 'done', result.logs.join('\n'));
  assert.ok(fs.existsSync(path.join(dir, 'production', 'projects', draft.id, 'storyboard.json')));
  await assert.rejects(client.start(draft.id, 'generate'), /避免覆盖/);
});
