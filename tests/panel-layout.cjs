const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const preview = path.join(root, 'runs', 'full-ux-20261212', 'preview.png');

async function measure(page) {
  return page.evaluate(() => {
    const toolbar = document.querySelector('.panel-toolbar');
    const summary = document.querySelector('.summary-status');
    const scroller = toolbar.closest('.assistant-content');
    const panel = toolbar.closest('.assistant-panel');
    const size = element => {
      const { width, height } = element.getBoundingClientRect();
      const { overflowX, overflowY } = getComputedStyle(element);
      return {
        width, height, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
        overflowPx: element.scrollWidth - element.clientWidth, overflowX, overflowY
      };
    };
    const within = (element, ...rects) => {
      const { left } = element.getBoundingClientRect();
      const start = left + element.clientLeft;
      return rects.every(rect => rect.left >= start - 1 && rect.right <= start + element.clientWidth + 1);
    };
    const label = (element, bounds = element) => {
      const nodes = Array.from(element.childNodes).filter(child => child.nodeType === Node.TEXT_NODE && child.textContent.trim());
      const text = nodes.map(node => node.textContent).join('').replace(/\s+/g, ' ').trim();
      const rects = nodes.flatMap(node => {
        const range = document.createRange();
        const content = node.textContent;
        range.setStart(node, content.search(/\S/));
        range.setEnd(node, content.search(/\s*$/));
        return Array.from(range.getClientRects());
      });
      return {
        ...size(bounds), text, lines: new Set(rects.map(rect => rect.top)).size,
        writingMode: getComputedStyle(element).writingMode,
        textFits: rects.length > 0 && within(bounds, ...rects) && within(scroller, ...rects)
      };
    };
    const row = element => ({ ...size(element), fitsScroller: within(scroller, element.getBoundingClientRect()) });
    return {
      viewport: [innerWidth, innerHeight], panel: size(panel), scroller: size(scroller),
      toolbar: row(toolbar), summary: row(summary),
      status: label(document.querySelector('#status-text'), summary.querySelector('.status-state')),
      chapter: label(document.querySelector('#chapter-toggle'))
    };
  });
}

async function exercise() {
  const executable = process.env.PIANKE_TEST_EXE;
  assert.ok(executable, 'Set PIANKE_TEST_EXE to the packaged desktop executable');
  const { _electron: electron } = require(process.env.PIANKE_PLAYWRIGHT || path.join(
    os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'
  ));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:ELECTRON_.*|NODE_OPTIONS|NODE_PATH|(?:OPENAI|DEEPSEEK)_(?:API_KEY|MODEL)|PIANKE_NO_WEB)$/i.test(key)));
  const tempRoot = await fs.realpath(os.tmpdir());
  const profile = await fs.mkdtemp(path.join(tempRoot, 'pianke-panel-layout-'));
  let app;
  try {
    app = await electron.launch({
      executablePath: path.resolve(executable), args: [`--user-data-dir=${profile}`],
      cwd: root, env: { ...env, PIANKE_NO_WEB: '1' }, timeout: 15000
    });
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile);
    const page = await app.firstWindow({ timeout: 15000 });
    await page.locator('#segments').getByText(/第一点/).waitFor({ timeout: 15000 });
    await page.locator('.summary-status.ready .status-state').waitFor({ timeout: 15000 });
    assert.equal(await page.evaluate(() => window.desk.modelStatus().then(status => status.configured)), false);

    const results = [];
    for (const width of [1389, 1536]) {
      const window = await app.evaluate(({ BrowserWindow }, width) => {
        const main = BrowserWindow.getAllWindows()[0];
        main.setSize(width, 920);
        return { size: main.getSize(), contentSize: main.getContentSize() };
      }, width);
      assert.ok(window.size.every((value, index) => Math.abs(value - [width, 920][index]) <= 2),
        `Window size ${window.size} differs from ${width},920 by more than 2px`);
      await page.waitForFunction(([w, h]) => Math.abs(innerWidth - w) <= 2 && Math.abs(innerHeight - h) <= 2,
        window.contentSize, { timeout: 5000 });
      await page.evaluate(() => {
        window.scrollTo(0, 0);
        document.querySelector('.panel-toolbar').closest('.assistant-content').scrollTo(0, 0);
      });
      const layout = await measure(page);
      console.log(JSON.stringify({ window: window.size, ...layout }, null, 2));
      results.push([width, layout]);
      if (width === 1389) {
        await fs.mkdir(path.dirname(preview), { recursive: true });
        await page.screenshot({ path: preview, timeout: 10000 });
      }
      const buttons = page.locator('#chapter-toggle, .panel-toolbar button, .summary-status button');
      for (let index = 0; index < await buttons.count(); index++) {
        const button = buttons.nth(index);
        if (await button.isVisible() && await button.isEnabled()) {
          const label = (await button.innerText()).trim() || await button.getAttribute('aria-label') || `button ${index + 1}`;
          try {
            await button.click({ trial: true, timeout: 5000 });
          } catch (error) {
            throw new Error(`${width}px ${label} cannot receive pointer events: ${error.message}`, { cause: error });
          }
        }
      }
    }

    for (const [width, { status, chapter, toolbar, summary, panel, scroller }] of results) {
      for (const [name, element] of [['panel', panel], ['scroller', scroller]]) {
        assert.ok(element.overflowPx <= 0, `${width}px ${name} overflows horizontally by ${element.overflowPx}px`);
      }
      for (const [control, expected] of [[status, '总结完成'], [chapter, '目录 · 章节']]) {
        assert.equal(control.text, expected, `${width}px label`);
        assert.equal(control.writingMode, 'horizontal-tb', `${width}px ${expected} writing mode`);
        assert.equal(control.lines, 1, `${width}px ${expected} must occupy one line`);
        assert.ok(control.textFits && control.overflowPx <= 0, `${width}px ${expected} is clipped`);
      }
      for (const [selector, row] of [['.panel-toolbar', toolbar], ['.summary-status', summary]]) {
        assert.ok(row.width > 0 && row.height > 0 && row.overflowPx <= 0 && row.fitsScroller,
          `${width}px ${selector} is hidden or overflows horizontally`);
      }
    }
  } finally {
    try {
      if (app) {
        let timer;
        try {
          await Promise.race([app.close(), new Promise(resolve => {
            timer = setTimeout(() => { app.process().kill(); resolve(); }, 5000);
          })]);
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      assert.equal(path.dirname(await fs.realpath(profile)), tempRoot);
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

exercise().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
