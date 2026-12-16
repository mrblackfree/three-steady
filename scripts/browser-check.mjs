// Runs examples/demo/selftest.html in a headless Chrome (or Edge) and fails if any self-test fails.
// Uses the browser installed on this machine (playwright-core downloads none). Usage: npm run check:browser
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../examples/demo/', import.meta.url));
// THREE_PACKAGE=three186 runs the self-tests against the three.js r186 copy in devDependencies
const pkg = process.env.THREE_PACKAGE;
const alias = pkg
  ? [
      { find: /^three$/, replacement: fileURLToPath(new URL(`../node_modules/${pkg}/build/three.module.js`, import.meta.url)) },
      // its add-ons too (three/examples/jsm/...)
      { find: /^three\/examples\/jsm\/(.*)$/, replacement: fileURLToPath(new URL(`../node_modules/${pkg}/examples/jsm/`, import.meta.url)) + '$1' },
    ]
  : [];
const server = await createServer({ root, configFile: false, logLevel: 'error', resolve: { alias }, server: { port: 0, host: '127.0.0.1' } });
await server.listen();
const url = `${server.resolvedUrls.local[0]}selftest.html`;

let browser;
for (const channel of [process.env.STEADY_BROWSER, 'chrome', 'msedge', 'chromium'].filter(Boolean)) {
  try {
    browser = await chromium.launch({ channel, headless: true, args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
    break;
  } catch {
    /* try the next one */
  }
}
if (!browser) {
  console.error('No Chrome, Edge or Chromium found. Install one, or set STEADY_BROWSER to a Playwright channel.');
  await server.close();
  process.exit(2);
}

let code = 1;
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  // the self-tests run while the page loads: wait for their result, not for the load event
  await page.goto(url, { waitUntil: 'commit', timeout: 120_000 });
  await page.waitForFunction(() => window.__steady?.done, null, { timeout: 120_000 });
  const r = await page.evaluate(() => window.__steady);
  console.log(`${browser.version()} · three r${r.three}`);
  for (const t of r.results) console.log(`${t.ok ? 'PASS' : 'FAIL'}  ${t.name}\n      ${t.detail}`);
  // WebGL warnings about the deliberately lost contexts are expected; anything else is reported
  const unexpected = errors.filter((e) => !/context lost|CONTEXT_LOST|WebGL: INVALID_OPERATION|shaderSource|THREE\.WebGLRenderer: Context Lost/i.test(e));
  if (unexpected.length) console.log(`\nPage errors:\n  ${unexpected.join('\n  ')}`);
  console.log(`\n${r.passed} passed, ${r.failed} failed`);
  code = r.failed === 0 && r.passed > 0 ? 0 : 1;
} catch (e) {
  console.error(e);
} finally {
  await browser.close();
  await server.close();
}
process.exit(code);
