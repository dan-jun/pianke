'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');
const { createSystemHandlers } = require('../ipc/system-ipc.cjs');
const { buildRequest, fetchWithDeepSeek } = require('../web-search.cjs');

const searxng = 'https://searx.example.test/private';
const tavily = 'https://tavily-proxy.example.test/tools';
const encrypted = key => Buffer.from('fixture:' + key).toString('base64');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function fixture(t, search) {
  let workspace = { search, delivery: { obsidianVault: 'Fixture Vault' } };
  const requests = [];
  const decryptions = [];
  const project = { id: 'fixture', title: '测试笔记', notes: { text: '正文'.repeat(15000), citations: [] } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init });
    return { ok: true, json: async () => ({ content: '测试页面', results: [{ url: 'https://result.example.test/' }] }) };
  });
  const handlers = createSystemHandlers({
    getWorkspace: () => workspace,
    saveWorkspace: next => { workspace = next; },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: key => Buffer.from(encrypted(key), 'base64'),
      decryptString: buffer => {
        const decoded = buffer.toString();
        decryptions.push(decoded);
        if (!decoded.startsWith('fixture:')) throw new Error('bad ciphertext');
        return decoded.slice('fixture:'.length);
      }
    },
    currentModelSettings: provider => {
      assert.equal(provider, 'deepseek');
      return { key: 'fake-deepseek', baseUrl: searxng };
    },
    findProject: id => {
      assert.equal(id, project.id);
      return project;
    }
  });
  return { handlers, requests, decryptions, getWorkspace: () => workspace, project };
}

test('provider switches retain separated settings and never use another search credential', async t => {
  const legacy = { provider: 'searxng', endpoint: searxng, keyEnc: encrypted('fake-unassigned') };
  const { handlers, requests, decryptions, getWorkspace } = fixture(t, legacy);
  assert.equal(handlers.searchStatus().endpoint, searxng);
  assert.equal(handlers.searchStatus().hasKey, false);
  assert.equal(getWorkspace().search, legacy);
  await handlers.webSearch('query');
  assert.match(requests[0].url, /^https:\/\/searx\.example\.test\/private\/search\?/);
  assert.equal(requests[0].init.headers.authorization, undefined);

  handlers.saveSearchSettings({ provider: 'deepseek', endpoint: searxng, key: 'fake-wrong' });
  assert.equal(handlers.searchStatus().endpoint, '');
  assert.equal(handlers.searchStatus().hasKey, true);
  await handlers.webSearch('query');
  assert.equal(requests[1].url, 'https://api.deepseek.com/v1/tools/search');
  assert.equal(requests[1].init.headers.authorization, 'Bearer fake-deepseek');
  assert.equal(requests[1].init.redirect, 'error');

  handlers.saveSearchSettings({ provider: 'tavily' });
  assert.equal(handlers.searchStatus().hasKey, false);
  assert.equal(handlers.searchStatus().endpoint, '');
  await assert.rejects(handlers.webSearch('query'), /Tavily 密钥/);
  assert.equal(requests.length, 2);
  assert.deepEqual(decryptions, []);
  assert.equal(getWorkspace().search.legacyUnassigned.keyEnc, legacy.keyEnc);

  handlers.saveSearchSettings({ provider: 'tavily', endpoint: tavily, key: 'fake-tavily' });
  handlers.saveSearchSettings({ provider: 'none', endpoint: tavily, key: 'fake-wrong', clearKey: true });
  await assert.rejects(handlers.webSearch('query'), /还没选择/);
  handlers.saveSearchSettings({ provider: 'searxng', key: 'fake-ignored', clearKey: true });
  handlers.saveSearchSettings({ provider: 'tavily', key: '' });
  assert.equal(handlers.searchStatus('searxng').endpoint, searxng);
  assert.equal(handlers.searchStatus().endpoint, tavily);
  await handlers.webSearch('query');
  assert.equal(requests[2].url, tavily + '/search');
  assert.equal(requests[2].init.headers.authorization, 'Bearer fake-tavily');
  assert.throws(() => handlers.saveSearchSettings({ provider: 'tavily', endpoint: searxng }), /重新填写 Tavily 密钥/);
  assert.equal(handlers.searchStatus().endpoint, tavily);
  handlers.saveSearchSettings({ provider: 'tavily', clearKey: true });
  assert.equal(handlers.searchStatus().hasKey, false);
  assert.equal(handlers.searchStatus('searxng').endpoint, searxng);
});

test('legacy Tavily settings on the official site continue to work', async t => {
  const { handlers, requests } = fixture(t, { provider: 'tavily', endpoint: '', keyEnc: encrypted('fake-legacy-tavily') });
  assert.equal(handlers.searchStatus().hasKey, true);
  handlers.saveSearchSettings({ provider: 'none' });
  handlers.saveSearchSettings({ provider: 'tavily' });
  await handlers.webSearch('query');
  assert.equal(requests[0].url, 'https://api.tavily.com/search');
  assert.equal(requests[0].init.headers.authorization, 'Bearer fake-legacy-tavily');
});

test('a legacy Tavily custom endpoint is preserved but not trusted with the old key', async t => {
  const legacyKey = encrypted('fake-ambiguous');
  const { handlers, requests, decryptions, getWorkspace } = fixture(t, { provider: 'tavily', endpoint: searxng, keyEnc: legacyKey });
  handlers.saveSearchSettings({ provider: 'deepseek' });
  handlers.saveSearchSettings({ provider: 'tavily', endpoint: searxng, key: '' });
  const status = handlers.searchStatus();
  assert.equal(status.endpoint, searxng);
  assert.equal(status.hasKey, false);
  assert.equal(status.requiresKeyReentry, true);
  assert.ok(!JSON.stringify(status).includes(legacyKey));
  assert.equal(getWorkspace().search.providers.tavily.keyEnc, legacyKey);
  await assert.rejects(handlers.webSearch('query'), /密钥归属无法确认/);
  assert.deepEqual(requests, []);
  assert.deepEqual(decryptions, []);

  handlers.saveSearchSettings({ provider: 'tavily', endpoint: tavily, key: 'fake-confirmed' });
  await handlers.webSearch('query');
  assert.equal(requests[0].url, tavily + '/search');
  assert.equal(requests[0].init.headers.authorization, 'Bearer fake-confirmed');
});

test('stale addresses never reach DeepSeek search or fetch, including legacy workspaces', async t => {
  const legacy = { provider: 'deepseek', endpoint: searxng, keyEnc: encrypted('fake-unassigned') };
  const { handlers, requests, getWorkspace } = fixture(t, legacy);
  assert.equal(handlers.searchStatus().endpoint, '');
  assert.equal(buildRequest('deepseek', { query: 'query', endpoint: searxng, key: 'fake-deepseek' }).url,
    'https://api.deepseek.com/v1/tools/search');
  await handlers.webSearch('query');
  await fetchWithDeepSeek('https://article.example.test/', { endpoint: searxng, key: 'fake-deepseek' });
  assert.deepEqual(requests.map(item => [item.url, item.init.redirect, item.init.headers.authorization]), [
    ['https://api.deepseek.com/v1/tools/search', 'error', 'Bearer fake-deepseek'],
    ['https://api.deepseek.com/v1/tools/fetch', 'error', 'Bearer fake-deepseek']
  ]);
  assert.equal(getWorkspace().search, legacy);
  handlers.saveSearchSettings({ provider: 'searxng' });
  assert.equal(handlers.searchStatus().endpoint, '');
  assert.equal(getWorkspace().search.legacyUnassigned.endpoint, searxng);
  await assert.rejects(handlers.webSearch('query'), /SearXNG 地址/);
  assert.equal(requests.length, 2);
});

test('unreadable keys and invalid legacy addresses are not reported as usable', async t => {
  const { handlers, requests } = fixture(t, { provider: 'searxng', endpoint: 'https://searx.example.test/?token=fake-url-token' });
  assert.equal(handlers.searchStatus().invalidEndpoint, true);
  assert.equal(handlers.searchStatus().endpoint, '');
  await assert.rejects(handlers.webSearch('query'), /检索地址无效/);
  handlers.saveSearchSettings({ provider: 'tavily', key: 'fake-key' });
  assert.throws(() => handlers.saveSearchSettings({ provider: 'tavily', endpoint: 'file:///other', key: 'fake-key' }), /地址无效/);
  assert.equal(requests.length, 0);
});

test('an unreadable Tavily key requires re-entry', async t => {
  const { handlers, requests } = fixture(t, { provider: 'tavily', endpoint: '', keyEnc: 'bad' });
  assert.equal(handlers.searchStatus().hasKey, false);
  assert.equal(handlers.searchStatus().keyUnavailable, true);
  await assert.rejects(handlers.webSearch('query'), /无法解密/);
  assert.equal(requests.length, 0);
});

const renderer = read('renderer.js');
const rendererSection = (start, end) => renderer.slice(renderer.indexOf(start), renderer.indexOf(end));
const tick = () => new Promise(resolve => setImmediate(resolve));

function setupUI(t, { backend, project, clipboard } = {}) {
  const dom = new JSDOM(read('index.html'), { runScripts: 'outside-only', url: 'http://localhost/' });
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = id => window.document.getElementById(id);
  const toasts = [];
  Object.assign(window, {
    $, backend, selected: () => project, composeSelection: () => ({ blocks: { summary: true } }),
    toast: (text, error = false) => toasts.push({ text, error }), errorText: (error, fallback) => error?.message || fallback
  });
  Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
  window.eval(rendererSection('let obsidianRequest = 0;', '// 批量总结的逐项结果'));
  window.eval(rendererSection('let searchSettingsRead = 0;', 'async function loadSettingsPage()'));
  return {
    window, $, toasts,
    select(provider) {
      $('search-provider').value = provider;
      $('search-provider').dispatchEvent(new window.Event('change'));
    }
  };
}

test('changing the search selection clears another provider’s inputs and ignores late responses', async t => {
  const { handlers } = fixture(t, { provider: 'searxng', endpoint: searxng });
  const submitted = [];
  let finishTavilyRead;
  const { $, select } = setupUI(t, { backend: {
    searchStatus: provider => provider === 'tavily' ? new Promise(resolve => { finishTavilyRead = resolve; }) : handlers.searchStatus(provider),
    saveSearchSettings: input => { submitted.push({ ...input }); return handlers.saveSearchSettings(input); }
  } });
  select('searxng');
  await tick();
  assert.equal($('search-endpoint').value, searxng);
  $('search-endpoint').value = 'https://unsaved.example.test';

  select('tavily');
  assert.equal($('search-endpoint').value, '');
  assert.equal($('search-save').disabled, true);
  select('deepseek');
  await tick();
  finishTavilyRead(handlers.searchStatus('tavily'));
  await tick();
  assert.equal($('search-provider').value, 'deepseek');
  assert.equal($('search-endpoint').disabled, true);
  assert.equal($('search-key').disabled, true);
  $('search-save').click();
  await tick();
  assert.deepEqual(submitted, [{ provider: 'deepseek' }]);

  select('tavily');
  finishTavilyRead(handlers.searchStatus('tavily'));
  await tick();
  assert.match($('search-status').textContent, /尚未填写/);
  $('search-key').value = 'fake-unsaved-tavily';
  select('searxng');
  await tick();
  assert.equal($('search-endpoint').value, searxng);
  assert.equal($('search-key').value, '');
});

test('Obsidian URI is available even when clipboard fails; copy and truncation are reported separately', async t => {
  const { handlers, project, requests } = fixture(t);
  const written = [];
  let clipboardBlocked = true;
  const { $, window, toasts } = setupUI(t, { backend: handlers, project, clipboard: {
    writeText: async value => {
      if (clipboardBlocked) throw new Error('clipboard blocked');
      written.push(value);
    }
  } });
  $('compose-dialog').open = true;
  $('compose-deliver-obsidian').click();
  await tick();
  const field = $('compose-obsidian-uri');
  const uri = new URL(field.value);
  assert.equal(uri.protocol, 'obsidian:');
  assert.equal(uri.searchParams.get('vault'), 'Fixture Vault');
  assert.match(uri.searchParams.get('content'), /内容过长已截断/);
  assert.equal(field.readOnly, true);
  assert.equal($('compose-obsidian-link').hidden, false);
  assert.match($('compose-obsidian-status').textContent, /正文已截断.*不会启动 Obsidian 或写入笔记/);
  assert.deepEqual(toasts, []);

  $('compose-obsidian-copy').click();
  await tick();
  assert.equal(field.selectionStart, 0);
  assert.equal(field.selectionEnd, field.value.length);
  assert.deepEqual(toasts.pop(), { text: '无法自动复制，链接已选中，请手动复制。', error: true });
  assert.deepEqual(written, []);

  clipboardBlocked = false;
  $('compose-obsidian-copy').click();
  await tick();
  assert.deepEqual(written, [field.value]);
  assert.deepEqual(toasts.pop(), { text: 'Obsidian 链接已复制。', error: false });
  assert.equal(window.location.href, 'http://localhost/');
  assert.deepEqual(requests, []);
  $('compose-dialog').dispatchEvent(new window.Event('close'));
  assert.equal($('compose-obsidian-link').hidden, true);
  assert.equal(field.value, '');
});

test('missing Obsidian URI is a failure, not Webhook success', async t => {
  const { $, toasts } = setupUI(t, { backend: { deliverNote: async () => ({}) }, project: { id: 'fixture' } });
  $('compose-dialog').open = true;
  $('compose-deliver-obsidian').click();
  await tick();
  assert.equal($('compose-obsidian-link').hidden, true);
  assert.deepEqual(toasts, [{ text: '未能生成 Obsidian 链接。', error: true }]);
});
