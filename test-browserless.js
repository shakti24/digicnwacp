const puppeteer = require('puppeteer-core');

async function test() {
  const token = process.env.BROWSERLESS_TOKEN;
  const host = process.env.BROWSERLESS_HOST || 'production-sfo.browserless.io';

  if (!token) throw new Error('BROWSERLESS_TOKEN missing');

  const browser = await puppeteer.connect({
    browserWSEndpoint: `wss://${host}?token=${encodeURIComponent(token)}`
  });

  console.log('CONNECTED:', await browser.version());

  await browser.disconnect();
}

test().catch(err => {
  console.error('BROWSERLESS TEST FAILED:', err);
  process.exitCode = 1;
});