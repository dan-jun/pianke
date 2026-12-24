const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
  os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
));

const root = path.join(__dirname, '..');

function launch(profile) {
  const args = [`--user-data-dir=${profile}`];
  const packaged = process.env.PIANKE_TEST_EXE;
  if (!packaged) args.push(root);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ELECTRON_.*|NODE_OPTIONS|NODE_PATH|(?:OPENAI|DEEPSEEK)_(?:API_KEY|MODEL)|PIANKE_NO_WEB)$/i.test(key)));
  return electron.launch({
    executablePath: packaged || process.env.PIANKE_ELECTRON_EXE || require('electron'),
    args, cwd: root, env: { ...inherited, PIANKE_NO_WEB: '1' }, timeout: 25000
  });
}

async function recordingFiles(profile) {
  try { return (await fs.readdir(path.join(profile, 'recordings'))).filter(name => name.endsWith('.webm')); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function exercise() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pianke-record-'));
  const profile = path.join(temp, 'profile');
  let instance;
  try {
    // The IPC path is what the UI drives, so it can be exercised without a device.
    instance = await launch(profile);
    assert.equal(await instance.evaluate(({ app }) => app.getPath('userData')), profile);
    let page = await instance.firstWindow();
    await page.locator('#segments').getByText(/第一点/).waitFor();
    assert.equal((await page.evaluate(() => window.desk.lanStatus())).enabled, false);
    await assert.rejects(page.evaluate(() => window.desk.appendRecording(new Uint8Array([1]))), /尚未开始/);
    await page.evaluate(() => window.desk.beginRecording('audio'));
    await assert.rejects(page.evaluate(() => window.desk.beginRecording('audio')), /已有录制/);
    await page.evaluate(async () => {
      await window.desk.appendRecording(new Uint8Array([1, 2, 3, 4]));
      await window.desk.appendRecording(new Uint8Array([5, 6]));
    });
    const saved = await page.evaluate(() => window.desk.finishRecording(false));
    assert.equal(saved.title, '录音');
    const library = JSON.parse(await fs.readFile(path.join(profile, 'library.json'), 'utf8'));
    const recording = library.find(project => project.id === saved.id);
    assert.ok(recording, 'Expected the recording to be stored as a project');
    assert.equal(path.dirname(recording.mediaPath), path.join(profile, 'recordings'));
    assert.deepEqual([...(await fs.readFile(recording.mediaPath))], [1, 2, 3, 4, 5, 6]);

    // No chunks at all: the save has to fail and must not leave a stray file.
    await page.evaluate(() => window.desk.beginRecording('audio'));
    await assert.rejects(page.evaluate(() => window.desk.finishRecording(false)), /空/);
    assert.deepEqual(await recordingFiles(profile), [path.basename(recording.mediaPath)]);

    await page.evaluate(async () => {
      await window.desk.beginRecording('audio');
      await window.desk.appendRecording(new Uint8Array([8]));
    });
    assert.equal(await page.evaluate(() => window.desk.finishRecording(true)), null);
    assert.deepEqual(await recordingFiles(profile), [path.basename(recording.mediaPath)]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(profile, 'library.json'), 'utf8')), library);

    // An interrupted session (window gone mid-recording) must not lock the next one.
    await page.evaluate(async () => {
      await window.desk.beginRecording('audio');
      await window.desk.appendRecording(new Uint8Array([9]));
    });
    await instance.close();
    instance = null;

    instance = await launch(profile);
    assert.equal(await instance.evaluate(({ app }) => app.getPath('userData')), profile);
    page = await instance.firstWindow();
    await page.locator('#segments').getByText(/第一点/).waitFor();
    assert.deepEqual(await recordingFiles(profile), [path.basename(recording.mediaPath)]);
    await page.evaluate(() => window.desk.beginRecording('audio'));
    await page.evaluate(async () => { await window.desk.appendRecording(new Uint8Array([7])); });
    const second = await page.evaluate(() => window.desk.finishRecording(false));
    assert.equal(second.title, '录音');
    const after = JSON.parse(await fs.readFile(path.join(profile, 'library.json'), 'utf8'));
    assert.equal(after.filter(project => project.title === '录音').length, 2);

    // Capture real frames from a dedicated window containing only the fixture.
    const fixture = path.join(temp, 'screen-source.html');
    const fixtureBackground = [32, 82, 160];
    await fs.writeFile(fixture, `<!doctype html>
      <title>Pianke recording fixture</title>
      <style>
        body { background: rgb(${fixtureBackground.join(', ')}); color: white; font: 32px sans-serif; }
        p { animation: slide 1s infinite alternate; }
        @keyframes slide { to { transform: translateX(48px); } }
      </style>
      <p>Pianke recording fixture</p>`);
    const sourceId = await instance.evaluate(async ({ BrowserWindow }, filename) => {
      const source = new BrowserWindow({
        title: 'Pianke recording fixture', width: 420, height: 240, x: 0, y: 0, alwaysOnTop: true, show: false
      });
      globalThis.__recordingFixtureWindow = source;
      await source.loadFile(filename);
      source.showInactive();
      return source.getMediaSourceId();
    }, fixture);
    await page.evaluate(() => {
      const devices = navigator.mediaDevices;
      const capture = devices.getDisplayMedia.bind(devices);
      devices.getDisplayMedia = options => capture({ ...options, audio: false });
    });
    await page.evaluate(() => window.PiankeRouter.navigate('record'));
    await page.locator('#record-kind').selectOption('screen');
    await page.locator('#record-screen-source').selectOption(sourceId);
    const sources = await page.evaluate(() => window.desk.displaySources());
    assert.ok(sources.some(source => source.id === sourceId && !source.screen), 'Expected the test window in the source list');
    await instance.evaluate(async ({ desktopCapturer }, fixtureId) => {
      const getSources = desktopCapturer.getSources.bind(desktopCapturer);
      desktopCapturer.getSources = async options => {
        const sources = await getSources({ ...options, types: ['window'] });
        const fixture = sources.find(source => source.id === fixtureId);
        if (!fixture) throw new Error('The recording fixture window is unavailable');
        return [fixture];
      };
      await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    }, sourceId);
    await page.locator('#record-start').click();
    await page.waitForFunction(() => /正在录制/.test(document.querySelector('#record-status').textContent), null, { timeout: 30000 });
    const tracks = await page.locator('#record-preview').evaluate(video => ({
      video: video.srcObject.getVideoTracks().length,
      audio: video.srcObject.getAudioTracks().length
    }));
    assert.deepEqual(tracks, { video: 1, audio: 0 });
    await page.waitForFunction(function previewShowsFixtureBackground(expected) {
      const video = document.querySelector('#record-preview');
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false;

      const canvas = document.createElement('canvas');
      canvas.width = 40;
      canvas.height = 24;
      const context = canvas.getContext('2d');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let matchingPixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (expected.every((channel, offset) => Math.abs(data[i + offset] - channel) <= 24)) {
          matchingPixels++;
        }
      }
      return matchingPixels >= canvas.width * canvas.height * 0.6;
    }, fixtureBackground, { polling: 100, timeout: 10000 });
    await page.waitForTimeout(1200);
    await page.locator('#record-stop').click();
    await page.waitForFunction(() => /已保存/.test(document.querySelector('#record-status').textContent), null, { timeout: 30000 });
    const libraryLater = JSON.parse(await fs.readFile(path.join(profile, 'library.json'), 'utf8'));
    const screen = libraryLater.find(project => project.title === '屏幕录制');
    assert.ok(screen, 'Expected the screen recording project');
    assert.equal(path.dirname(screen.mediaPath), path.join(profile, 'recordings'));
    assert.ok((await fs.stat(screen.mediaPath)).size > 500, 'Expected real screen frames');
    console.log('PASS: recording IPC, empty-save and cancellation cleanup, restart after interruption, window capture');
  } finally {
    try {
      if (instance) await instance.close();
    } finally {
      await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

exercise().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
