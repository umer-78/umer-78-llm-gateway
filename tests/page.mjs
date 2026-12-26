// Opens the live page in a real browser, at laptop and phone size, in both themes, presses every button in
// the hero and checks for errors, sideways scrolling and accessibility faults. Then once more with no 3D and
// once with its data missing, when it still has to say something useful.
//   npm install --no-save puppeteer-core@24 axe-core@4 && node tests/page.mjs
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const docs = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs'), TYPE = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', json: 'application/json', jpg: 'image/jpeg', wasm: 'application/wasm', gz: 'application/gzip', pdf: 'application/pdf' };
const server = http.createServer((q, r) => {
  const file = path.join(docs, path.normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^\/$/, '/index.html'));
  fs.readFile(file, (err, body) => { r.writeHead(err ? 404 : 200, { 'content-type': TYPE[file.split('.').pop()] || 'application/octet-stream' }); r.end(err ? 'missing' : body); });
}).listen(0);
const url = `http://127.0.0.1:${server.address().port}/`, axe = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.resolve('axe-core'))), 'axe.min.js'), 'utf8');
const chrome = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((f) => fs.existsSync(f)), launch = (args) => puppeteer.launch({ executablePath: chrome, args: ['--no-sandbox', ...args] });
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms)), problems = [];
const check = (ok, said) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${said}`); if (!ok) problems.push(said); };

async function open(browser, { width = 1440, height = 900, theme = 'dark', without } = {}) {
  const page = await browser.newPage(), errors = [];
  await page.setViewport({ width, height });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
  await page.evaluateOnNewDocument((t) => { try { localStorage.setItem('fx-theme', t); } catch { /* private mode */ } }, theme);
  await page.setRequestInterception(true);
  page.on('request', (q) => { if (!q.url().startsWith(url) && q.url().startsWith('http')) q.abort(); else if (without && without.test(q.url())) q.respond({ status: 404, body: '' }); else q.continue(); });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load' });
  await wait(2500);
  return { page, errors };
}

const browser = await launch(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
for (const [width, height] of [[1440, 900], [390, 844]]) {
  for (const theme of ['dark', 'light']) {
    const { page, errors } = await open(browser, { width, height, theme }), at = `${width} ${theme}`;
    const before = await page.$eval('.fx-live', (e) => e.innerText), buttons = await page.$$eval('.fx-live button', (bs) => bs.map((b) => { b.click(); return b.textContent; }));
    await wait(1200);
    check(buttons.length >= 2 && (await page.$eval('.fx-live', (e) => e.innerText)) !== before, `${at}: the hero answers its ${buttons.length} buttons`);
    check(!errors.length, `${at}: no errors ${errors.join(' | ')}`);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${at}: no sideways scrolling`);
    check(!(await page.$eval('main', (e) => /\b(NaN|undefined|\[object)/.test(e.innerText))), `${at}: no broken values`);
    await page.addStyleTag({ content: 'body { background: var(--w-bg, var(--bg)) !important } *, *::before, *::after { background-image: none !important; backdrop-filter: none !important; animation: none !important; transition: none !important }' });
    await page.evaluate(() => { document.querySelectorAll('.fx-reveal, [style*="opacity"]').forEach((e) => { e.style.opacity = 1; }); });
    await page.evaluate(axe);
    const faults = await page.evaluate(async () => (await globalThis.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] })).violations.map((v) => `${v.id}: ${v.nodes[0].target}`));
    check(!faults.length, `${at}: no accessibility faults ${faults.join(' | ')}`);
    await page.close();
  }
}
for (const file of fs.readdirSync(docs).filter((f) => f.endsWith('.html') && f !== 'index.html')) { // extra pages, if there are any
  const page = await browser.newPage(), errors = [];
  await page.setViewport({ width: 390, height: 844 });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url + file, { waitUntil: 'load' });
  await page.evaluate(axe);
  const faults = await page.evaluate(async () => (await globalThis.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] })).violations.map((v) => `${v.id}: ${v.nodes[0].target}`));
  check(!errors.length && !faults.length && (await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)), `${file}: no errors, faults or sideways scrolling ${[...errors, ...faults].join(' | ')}`);
}
const nodata = await open(browser, { without: /\.json(\.gz)?$/ });
check((await nodata.page.$eval('main', (e) => e.innerText)).length > 400 && !nodata.errors.length, 'with its data missing, the page still explains itself');
await browser.close();
const flat = await launch(['--disable-3d-apis', '--disable-gpu']), bare = await open(flat);
check(!bare.errors.length && (await bare.page.$$eval('.fx-live button', (b) => b.length)) >= 2, 'without 3D, the page still works');
await flat.close();
server.close();
if (problems.length) { console.error(`${problems.length} problem(s)`); process.exit(1); }
