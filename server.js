'use strict';

/**
 * server.js - Remote browser helper using puppeteer-core + Browserless
 * Replaces local browser / `puppeteer` dependencies with `puppeteer-core`
 * connected to Browserless via WebSocket.
 */

const puppeteer = require('puppeteer-core');

function getBrowserlessWSEndpoint() {
  const token = (process.env.BROWSERLESS_TOKEN || '').trim();
  if (!token) {
    throw new Error('BROWSERLESS_TOKEN is missing from environment variables');
  }
  const host = (process.env.BROWSERLESS_HOST || 'production-sfo.browserless.io').trim();
  return `wss://${host}?token=${encodeURIComponent(token)}`;
}

async function connectBrowser(log = console.log, step = async (_name, fn) => fn()) {
  const browserWSEndpoint = getBrowserlessWSEndpoint();
  let browser;

  await step('Connect to Browserless via puppeteer-core', async () => {
    browser = await puppeteer.connect({
      browserWSEndpoint,
      defaultViewport: {
        width: 1280,
        height: 800,
      },
    });

    log('info', `Connected to remote browser: ${await browser.version()}`);

    browser.on('disconnected', () => {
      log('warn', 'Remote browser disconnected');
    });
  });

  return browser;
}

module.exports = {
  getBrowserlessWSEndpoint,
  connectBrowser,
};
