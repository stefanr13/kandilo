// Verify the generated assets in the Chrome installed on the CI runner.
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const heading = process.argv[2];
if (!heading) throw new Error('Supply the expected startup heading.');
const server = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
let browser;
try {
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.getByRole('heading', { name: heading, exact: true }).waitFor({ timeout: 15000 });
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(`Verified startup screen: ${heading}`);
} finally {
  await browser?.close();
  await server.close();
}
