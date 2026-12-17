'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');

// Hostinger / Passenger / Node.js app hosting normally supplies PORT.
const PORT = Number(process.env.PORT || process.env.APP_PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const CHROME_PATH = process.env.CHROME_PATH || '';
const HEADLESS = process.env.HEADLESS !== 'false';
const LOG_PATH = path.join(__dirname, 'chrome-test.log');
const NAVIGATION_TIMEOUT = Number(process.env.NAVIGATION_TIMEOUT || 90000);
const QR_WAIT_SECONDS = Number(process.env.QR_WAIT_SECONDS || 120);

let browser = null;
let page = null;
let state = 'stopped';
let lastError = '';
let startedAt = null;
let lastTitle = '';
let qrDetected = false;
let sessionCounter = 0;
let activeSessionId = 0;

let startPromise = null;
let stopPromise = null;
let screenshotInFlight = false;
let shuttingDown = false;

const logs = [];

function log(level, message) {
  const entry = { time: new Date().toISOString(), level, message: String(message) };
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  const line = `[${entry.time}] [${level}]${entry.message}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch (_) {}
}

function commandOutput(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
  } catch (e) {
    const details = (e && (e.stderr || e.message)) || e;
    return `ERROR: ${String(details).trim()}`; } }  function chromeExecutable() { const fallback = path.join( __dirname, '.cache/puppeteer/chrome/linux-158.0.8127.88/chrome-linux64/chrome' ); if (CHROME_PATH) return CHROME_PATH; if (fs.existsSync(fallback)) return fallback; return puppeteer.executablePath(); }  function inspectMissingSharedLibraries(exe) { if (!exe \vert{}\vert{} !fs.existsSync(exe) \vert{}\vert{} process.platform !== 'linux') { return { checked: false, missingSoFiles: [], missingLines: [], summary: 'Not checked' }; }  const lddOutput = commandOutput('ldd', [exe]); const missingLines = lddOutput .split('\n') .map(line => line.trim()) .filter(line => line.includes('not found'));  const missingSoSet = new Set(); for (const line of missingLines) { // Typical ldd format: "libatk-bridge-2.0.so.0 => not found" const beforeArrow = line.split('=>')[0].trim(); const token = beforeArrow.split(/\s+/).pop() \vert{}\vert{} line; if (token) { missingSoSet.add(token); } }  const missingSoFiles = Array.from(missingSoSet); return { checked: true, missingSoFiles, missingLines, summary: missingSoFiles.length ? missingSoFiles.join(', ') : 'No missing libraries reported by ldd' }; }  function systemInfo() { const exe = chromeExecutable(); const exists = Boolean(exe) && fs.existsSync(exe); const libCheck = inspectMissingSharedLibraries(exe); let chromeVersion = 'Not available';  if (exists) { chromeVersion = commandOutput(exe, ['--version']); }  return { platform: `${os.type()} ${os.release()}${os.arch()}`,
    node: process.version,
    cpuCores: os.cpus().length,
    totalRamMB: Math.round(os.totalmem() / 1048576),
    freeRamMB: Math.round(os.freemem() / 1048576),
    home: process.env.HOME || '',
    workingDirectory: process.cwd(),
    chromePath: exe,
    chromeExists: exists,
    chromeVersion,
    missingSoFiles: libCheck.missingSoFiles,
    missingLibraries: libCheck.summary
  };
}

function publicStatus() {
  return {
    state,
    lastError,
    startedAt,
    lastTitle,
    qrDetected,
    browserConnected: Boolean(browser && browser.connected),
    system: systemInfo(),
    recentLogs: logs.slice(-80)
  };
}

async function closeBrowserInstance(instance) {
  if (!instance) return;
  try {
    await instance.close();
  } catch (e) {
    log('WARN', `Error while closing Chrome: ${e && e.message ? e.message : e}`);
  }
}

function watchForQr(targetPage, sessionId) {
  if (!targetPage || targetPage.isClosed()) return;
  const timeoutMs = Math.max(1, QR_WAIT_SECONDS) * 1000;

  targetPage
    .waitForSelector('canvas, [data-ref]', { timeout: timeoutMs })
    .then(() => {
      if (sessionId !== activeSessionId || targetPage.isClosed()) return;
      qrDetected = true;
      log('OK', 'A possible QR element appeared. Inspect the screenshot to confirm it is the login QR.');
    })
    .catch(e => {
      if (sessionId !== activeSessionId || targetPage.isClosed() || state === 'stopping' || state === 'stopped') {
        return;
      }
      const msg = e && e.message ? e.message : String(e);
      log('WARN', `QR selector not detected within ${QR_WAIT_SECONDS}s:${msg}`);
    });
}

async function startBrowser() {
  if (shuttingDown) {
    throw new Error('Server is shutting down.');
  }

  if (stopPromise) {
    await stopPromise;
  }

  if (state === 'running' && browser && browser.connected && page && !page.isClosed()) {
    return;
  }

  if (startPromise) {
    return startPromise;
  }

  const sessionId = ++sessionCounter;
  activeSessionId = sessionId;

  startPromise = (async () => {
    let launchedBrowser = null;
    try {
      lastError = '';
      qrDetected = false;
      lastTitle = '';
      startedAt = null;
      state = 'starting';

      log('INFO', 'Starting Chrome diagnostic session.');
      const exe = chromeExecutable();
      log('INFO', `Chrome executable: ${exe}`);

      if (!exe || !fs.existsSync(exe)) {
        throw new Error(
          `Chrome executable not found: ${exe}. Run npm install and confirm Puppeteer's browser download completed, or set CHROME_PATH.`
        );
      }

      if (process.platform === 'linux') {
        const libCheck = inspectMissingSharedLibraries(exe);
        if (libCheck.missingSoFiles.length) {
          const numbered = libCheck.missingSoFiles.map((f, idx) => `${idx + 1}.${f}`).join('\n');
          throw new Error(
            `Chrome has ${libCheck.missingSoFiles.length} missing shared library file(s):\n${numbered}\nHostinger support or the server administrator must provide these OS libraries.`
          );
        }
        log('OK', 'Linux shared-library check passed (ldd reported no missing libraries).');
      }

      launchedBrowser = await puppeteer.launch({
        headless: HEADLESS,
        executablePath: exe,
        timeout: 60000,
        protocolTimeout: 120000,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-zygote',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-features=Translate,BackForwardCache',
          '--window-size=1280,900'
        ]
      });

      if (sessionId !== activeSessionId || shuttingDown) {
        await closeBrowserInstance(launchedBrowser);
        throw new Error('Chrome startup cancelled because session changed or server is shutting down.');
      }

      browser = launchedBrowser;

      browser.on('disconnected', () => {
        if (sessionId !== activeSessionId) return;
        log('WARN', 'Chrome disconnected or exited.');
        browser = null;
        page = null;
        if (!shuttingDown && state !== 'stopping' && state !== 'error') {
          state = 'stopped';
        }
      });

      const createdPage = await browser.newPage();
      if (sessionId !== activeSessionId || shuttingDown) {
        await closeBrowserInstance(launchedBrowser);
        throw new Error('Chrome startup cancelled during page initialization.');
      }

      page = createdPage;
      await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);

      page.on('pageerror', err => {
        if (sessionId === activeSessionId) log('PAGE', err && err.message ? err.message : String(err));
      });
      page.on('error', err => {
        if (sessionId === activeSessionId) {
          log('ERROR', `Page crashed: ${err && err.message ? err.message : String(err)}`);
        }
      });
      page.on('requestfailed', req => {
        if (sessionId === activeSessionId) {
          const failureText = req.failure() && req.failure().errorText ? req.failure().errorText : 'unknown';
          log('WARN', `Request failed: ${req.url().slice(0, 180)} (${failureText})`);
        }
      });
      page.on('console', msg => {
        if (sessionId === activeSessionId && msg.type() === 'error') {
          log('BROWSER', msg.text().slice(0, 300));
        }
      });

      const versionText = await browser.version();
      log('OK', `Chrome launched. Browser version: ${versionText}`);

      state = 'loading';
      log('INFO', 'Opening https://web.whatsapp.com ...');

      try {
        const response = await page.goto('https://web.whatsapp.com', {
          waitUntil: 'domcontentloaded',
          timeout: NAVIGATION_TIMEOUT
        });
        log('OK', `WhatsApp Web navigation returned HTTP ${response ? response.status() : 'unknown'}.`);
      } catch (e) {
        log('WARN', `Navigation did not finish normally: ${e && e.message ? e.message : String(e)}`);
      }

      if (sessionId !== activeSessionId || !page || page.isClosed()) {
        throw new Error('Browser page closed before WhatsApp Web session finished initializing.');
      }

      startedAt = new Date().toISOString();
      try {
        lastTitle = await page.title();
      } catch (_) {
        lastTitle = '';
      }

      state = 'running';
      log('INFO', `WhatsApp page title: ${lastTitle || '(empty)'}`);

      watchForQr(page, sessionId);

      log('OK', 'Browser session is persistent. Use the dashboard Stop button to close Chrome.');
    } catch (e) {
      const message = (e && e.message) || String(e);
      if (sessionId === activeSessionId) {
        lastError = message;
        state = shuttingDown ? 'stopped' : 'error';
        log('FAIL', lastError);
        browser = null;
        page = null;
      }
      if (launchedBrowser) {
        await closeBrowserInstance(launchedBrowser);
      }
      throw e;
    }
  })();

  try {
    await startPromise;
  } finally {
    if (startPromise) {
      startPromise = null;
    }
  }
}

async function stopBrowser() {
  if (stopPromise) {
    return stopPromise;
  }

  stopPromise = (async () => {
    activeSessionId = ++sessionCounter;

    if (startPromise) {
      try {
        await startPromise;
      } catch (_) {}
    }

    const currentBrowser = browser;
    browser = null;
    page = null;

    if (!currentBrowser && state === 'stopped') {
      qrDetected = false;
      startedAt = null;
      return;
    }

    state = 'stopping';
    log('INFO', 'Stopping Chrome session...');

    await closeBrowserInstance(currentBrowser);

    qrDetected = false;
    startedAt = null;
    state = 'stopped';
    log('OK', 'Chrome session stopped.');
  })();

  try {
    await stopPromise;
  } finally {
    stopPromise = null;
  }
}

const DASHBOARD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hostinger Chrome / WhatsApp Test</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#172033;font:15px/1.5 system-ui,Arial,sans-serif}.wrap{max-width:1100px;margin:28px auto;padding:0 16px}.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.muted{color:#687386}.panel{background:#fff;border:1px solid #e1e6ee;border-radius:12px;padding:18px;margin:16px 0;box-shadow:0 2px 8px #15223808}.actions{display:flex;gap:10px;flex-wrap:wrap}button{border:0;border-radius:8px;padding:11px 18px;font-weight:650;cursor:pointer}button:disabled{opacity:.5;cursor:not-allowed}.start{background:#147d4b;color:#fff}.stop{background:#b42318;color:#fff}.refresh{background:#e8edf4;color:#172033}.status{display:inline-block;padding:5px 10px;border-radius:30px;background:#e8edf4;font-weight:700;text-transform:uppercase;font-size:12px}.status.running{background:#d9f7e7;color:#12643b}.status.error{background:#fee4e2;color:#a52218}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.qr{min-height:320px;background:#fafbfc;border:1px dashed #c8d0dc;border-radius:10px;display:flex;align-items:center;justify-content:center;padding:12px}.qr img{max-width:100%;max-height:600px;object-fit:contain}.placeholder{text-align:center;color:#778195}.kv{display:grid;grid-template-columns:170px 1fr;gap:7px 12px;overflow-wrap:anywhere}.kv b{color:#536074}.so-list{margin:4px 0 0;padding-left:18px;font:12px/1.5 ui-monospace,monospace}.so-list li{margin:2px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#101827;color:#dce5f3;padding:12px;border-radius:8px;max-height:320px;overflow
