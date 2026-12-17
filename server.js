'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const puppeteer = require('puppeteer');

// Hostinger / Passenger / Node.js app hosting normally supplies PORT.
const PORT = Number(process.env.PORT || process.env.APP_PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const CHROME_PATH = process.env.CHROME_PATH || '';
const HEADLESS = process.env.HEADLESS !== 'false';
const LOG_PATH = path.join(__dirname, 'chrome-test.log');
const NAVIGATION_TIMEOUT = Number(process.env.NAVIGATION_TIMEOUT || 90000);
const QR_WAIT_SECONDS = Number(process.env.QR_WAIT_SECONDS || 120);
const SYSTEM_CACHE_MS = Number(process.env.SYSTEM_CACHE_MS || 30000);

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

let cachedSystemInfo = null;
let cachedSystemAt = 0;
let systemRefreshPromise = null;

const logs = [];

function log(level, message) {
  const entry = { time: new Date().toISOString(), level, message: String(message) };
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  const line = `[${entry.time}] [${level}] ${entry.message}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch (_) {}
}

function execFileAsync(command, args, timeoutMs = 10000) {
  return new Promise(resolve => {
    try {
      execFile(
        command,
        args,
        { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const detail = (stderr || err.message || err).toString().trim();
            return resolve(`ERROR: ${detail}`);
          }
          resolve(String(stdout || '').trim());
        }
      );
    } catch (e) {
      resolve(`ERROR: ${(e && e.message) || String(e)}`);
    }
  });
}

function chromeExecutable() {
  const fallback = path.join(
    __dirname,
    '.cache/puppeteer/chrome/linux-158.0.8127.88/chrome-linux64/chrome'
  );
  if (CHROME_PATH) return CHROME_PATH;
  if (fs.existsSync(fallback)) return fallback;
  try {
    return puppeteer.executablePath();
  } catch (_) {
    return fallback;
  }
}

function parseMissingSoFromLdd(lddOutput) {
  const missingLines = String(lddOutput || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes('not found'));

  const missingSoSet = new Set();
  for (const line of missingLines) {
    // Typical ldd format: "libatk-bridge-2.0.so.0 => not found"
    const beforeArrow = line.split('=>')[0].trim();
    const token = beforeArrow.split(/\s+/).pop() || line;
    if (token) {
      missingSoSet.add(token);
    }
  }

  const missingSoFiles = Array.from(missingSoSet);
  return {
    missingSoFiles,
    missingLines,
    summary: missingSoFiles.length
      ? missingSoFiles.join(', ')
      : 'No missing libraries reported by ldd'
  };
}

function baseSystemInfo(exe, exists) {
  return {
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    cpuCores: os.cpus().length,
    totalRamMB: Math.round(os.totalmem() / 1048576),
    freeRamMB: Math.round(os.freemem() / 1048576),
    home: process.env.HOME || '',
    workingDirectory: process.cwd(),
    chromePath: exe,
    chromeExists: exists,
    chromeVersion: exists
      ? (cachedSystemInfo && cachedSystemInfo.chromePath === exe && cachedSystemInfo.chromeVersion) || 'Checking...'
      : 'Not available',
    missingSoFiles:
      exists && cachedSystemInfo && cachedSystemInfo.chromePath === exe
        ? cachedSystemInfo.missingSoFiles
        : [],
    missingLibraries: exists
      ? (cachedSystemInfo && cachedSystemInfo.chromePath === exe && cachedSystemInfo.missingLibraries) || 'Checking...'
      : 'Not checked'
  };
}

async function refreshSystemInfoNow() {
  const exe = chromeExecutable();
  const exists = Boolean(exe) && fs.existsSync(exe);
  let missingSoFiles = [];
  let missingLibraries = 'Not checked';
  let chromeVersion = 'Not available';

  if (exists) {
    chromeVersion = await execFileAsync(exe, ['--version'], 10000);
    if (process.platform === 'linux') {
      const lddOut = await execFileAsync('ldd', [exe], 15000);
      if (lddOut.startsWith('ERROR:')) {
        missingLibraries = lddOut;
      } else {
        const parsed = parseMissingSoFromLdd(lddOut);
        missingSoFiles = parsed.missingSoFiles;
        missingLibraries = parsed.summary;
      }
    }
  }

  cachedSystemInfo = {
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    node: process.version,
    cpuCores: os.cpus().length,
    totalRamMB: Math.round(os.totalmem() / 1048576),
    freeRamMB: Math.round(os.freemem() / 1048576),
    home: process.env.HOME || '',
    workingDirectory: process.cwd(),
    chromePath: exe,
    chromeExists: exists,
    chromeVersion,
    missingSoFiles,
    missingLibraries
  };
  cachedSystemAt = Date.now();
  return cachedSystemInfo;
}

function getSystemInfoSnapshot() {
  const exe = chromeExecutable();
  const exists = Boolean(exe) && fs.existsSync(exe);
  const now = Date.now();

  if (
    !cachedSystemInfo ||
    cachedSystemInfo.chromePath !== exe ||
    now - cachedSystemAt > SYSTEM_CACHE_MS
  ) {
    if (!systemRefreshPromise) {
      systemRefreshPromise = refreshSystemInfoNow().finally(() => {
        systemRefreshPromise = null;
      });
    }
  }

  if (!cachedSystemInfo || cachedSystemInfo.chromePath !== exe) {
    return baseSystemInfo(exe, exists);
  }

  return {
    ...cachedSystemInfo,
    chromeExists: exists,
    freeRamMB: Math.round(os.freemem() / 1048576),
    totalRamMB: Math.round(os.totalmem() / 1048576)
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
    system: getSystemInfoSnapshot(),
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
      log('WARN', `QR selector not detected within ${QR_WAIT_SECONDS}s: ${msg}`);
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
        const sys = await refreshSystemInfoNow();
        if (sys.missingSoFiles.length) {
          const numbered = sys.missingSoFiles.map((f, idx) => `${idx + 1}. ${f}`).join('\n');
          throw new Error(
            `Chrome has ${sys.missingSoFiles.length} missing shared library file(s):\n${numbered}\nHostinger support or the server administrator must provide these OS libraries.`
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
        if (sessionId === activeSessionId) log('PAGE', err && err.message ?
