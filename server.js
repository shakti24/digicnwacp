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
  const line = `[${entry.time}] [${level}]${entry.message}`;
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
            return resolve(`ERROR: ${detail}`); } resolve(String(stdout \vert{}\vert{} '').trim()); } ); } catch (e) { resolve(`ERROR: ${(e && e.message) || String(e)}`);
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
    platform: `${os.type()}${os.release()} ${os.arch()}`, node: process.version, cpuCores: os.cpus().length, totalRamMB: Math.round(os.totalmem() / 1048576), freeRamMB: Math.round(os.freemem() / 1048576), home: process.env.HOME \vert{}\vert{} '', workingDirectory: process.cwd(), chromePath: exe, chromeExists: exists, chromeVersion: exists ? (cachedSystemInfo && cachedSystemInfo.chromePath === exe && cachedSystemInfo.chromeVersion) \vert{}\vert{} 'Checking...' : 'Not available', missingSoFiles: exists && cachedSystemInfo && cachedSystemInfo.chromePath === exe ? cachedSystemInfo.missingSoFiles : [], missingLibraries: exists ? (cachedSystemInfo && cachedSystemInfo.chromePath === exe && cachedSystemInfo.missingLibraries) \vert{}\vert{} 'Checking...' : 'Not checked' }; }  async function refreshSystemInfoNow() { const exe = chromeExecutable(); const exists = Boolean(exe) && fs.existsSync(exe); let missingSoFiles = []; let missingLibraries = 'Not checked'; let chromeVersion = 'Not available';  if (exists) { chromeVersion = await execFileAsync(exe, ['--version'], 10000); if (process.platform === 'linux') { const lddOut = await execFileAsync('ldd', [exe], 15000); if (lddOut.startsWith('ERROR:')) { missingLibraries = lddOut; } else { const parsed = parseMissingSoFromLdd(lddOut); missingSoFiles = parsed.missingSoFiles; missingLibraries = parsed.summary; } } }  cachedSystemInfo = { platform: `${os.type()} ${os.release()}${os.arch()}`,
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
        const sys = await refreshSystemInfoNow();
        if (sys.missingSoFiles.length) {
          const numbered = sys.missingSoFiles.map((f, idx) => `${idx + 1}.${f}`).join('\n');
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
*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#172033;font:15px/1.5 system-ui,Arial,sans-serif}.wrap{max-width:1100px;margin:28px auto;padding:0 16px}.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.muted{color:#687386}.panel{background:#fff;border:1px solid #e1e6ee;border-radius:12px;padding:18px;margin:16px 0;box-shadow:0 2px 8px #15223808}.actions{display:flex;gap:10px;flex-wrap:wrap}button{border:0;border-radius:8px;padding:11px 18px;font-weight:650;cursor:pointer}button:disabled{opacity:.5;cursor:not-allowed}.start{background:#147d4b;color:#fff}.stop{background:#b42318;color:#fff}.refresh{background:#e8edf4;color:#172033}.status{display:inline-block;padding:5px 10px;border-radius:30px;background:#e8edf4;font-weight:700;text-transform:uppercase;font-size:12px}.status.running{background:#d9f7e7;color:#12643b}.status.error{background:#fee4e2;color:#a52218}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.qr{min-height:320px;background:#fafbfc;border:1px dashed #c8d0dc;border-radius:10px;display:flex;align-items:center;justify-content:center;padding:12px}.qr img{max-width:100%;max-height:600px;object-fit:contain}.placeholder{text-align:center;color:#778195}.kv{display:grid;grid-template-columns:170px 1fr;gap:7px 12px;overflow-wrap:anywhere}.kv b{color:#536074}.so-list{margin:4px 0 0;padding-left:18px;font:12px/1.5 ui-monospace,monospace}.so-list li{margin:2px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#101827;color:#dce5f3;padding:12px;border-radius:8px;max-height:320px;overflow:auto;font:12px/1.5 ui-monospace,monospace}.error{color:#b42318;white-space:pre-wrap}@media(max-width:720px){.grid{grid-template-columns:1fr}.kv{grid-template-columns:1fr;gap:2px}.kv b{margin-top:8px}}
</style></head><body><main class="wrap">
<div class="top"><div><h1 style="margin:0">Chrome / WhatsApp Web Test</h1><div class="muted">Hostinger Linux • Puppeteer • Persistent browser test</div></div><span id="state" class="status">stopped</span></div>
<section class="panel"><div class="actions"><button id="start" type="button" class="start">Start Chrome + WhatsApp</button><button id="stop" type="button" class="stop">Stop Chrome</button><button id="refresh" type="button" class="refresh">Refresh status</button></div><p id="message" class="muted">Start the test to launch Chrome on the server and open WhatsApp Web.</p><div id="error" class="error"></div></section>
<div class="grid"><section class="panel"><h2 style="margin-top:0">Browser screenshot</h2><div class="qr" id="shot"><div class="placeholder">No screenshot yet.<br>Click Start Chrome + WhatsApp.</div></div><p class="muted">Screenshot refreshes every 3 seconds. It is a view of the server-side browser, not a local browser window.</p></section>
<section class="panel"><h2 style="margin-top:0">Host diagnostics</h2><div id="system" class="kv">Loading...</div><h3>QR status</h3><p id="qrstatus" class="muted">Not checked</p><h3>Recent logs</h3><pre id="logs">Waiting for logs...</pre></section></div>
<section class="panel"><h2 style="margin-top:0">What this test proves</h2><ul><li>Whether the Chrome binary exists and can execute.</li><li>Whether Linux shared libraries are available (using <code>ldd</code>) and lists each missing <code>.so</code> file.</li><li>Whether Puppeteer can launch and keep Chrome running.</li><li>Whether Chrome can reach and load WhatsApp Web.</li><li>Whether a QR-like page element appears.</li></ul><p class="muted">A detected canvas is not definitive proof of a login QR. Confirm visually in the screenshot.</p></section>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var busy = false;

  async function api(url, method) {
    var r = await fetch(url, { method: method || 'GET' });
    var d = await r.json().catch(function () { return { error: 'Invalid server response' }; });
    if (!r.ok) throw new Error(d.error || r.statusText);
    return d;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderMissingSo(s) {
    var list = Array.isArray(s.missingSoFiles) ? s.missingSoFiles : [];
    if (!list.length) {
      return '<span>' + esc(s.missingLibraries || 'No missing libraries reported by ldd') + '</span>';
    }
    var items = list.map(function (soFile) {
      return '<li><code>' + esc(soFile) + '</code></li>';
    }).join('');
    return '<div><strong>' + list.length + ' missing .so file(s):</strong><ul class="so-list">' + items + '</ul></div>';
  }

  async function refresh() {
    try {
      var d = await api('./status');
      $('state').textContent = d.state;
      $('state').className = 'status ' + (d.state === 'running' ? 'running' : d.state === 'error' ? 'error' : '');
      $('error').textContent = d.lastError \vert{}\vert{} '';$('message').textContent = d.startedAt ? ('Started: ' + d.startedAt) : ('Browser session: ' + d.state);
      $('qrstatus').textContent = d.qrDetected
        ? 'A QR-like element was detected. Check the screenshot.'
        : 'QR element not confirmed yet.';

      var s = d.system || {};
      var rows = [
        ['Platform', '<span>' + esc(s.platform) + '</span>'],
        ['Node', '<span>' + esc(s.node) + '</span>'],
        ['CPU cores', '<span>' + esc(s.cpuCores) + '</span>'],
        ['RAM', '<span>' + esc(String(s.freeRamMB) + ' MB free / ' + String(s.totalRamMB) + ' MB total') + '</span>'],
        ['Chrome path', '<span>' + esc(s.chromePath) + '</span>'],
        ['Chrome exists', '<span>' + esc(s.chromeExists) + '</span>'],
        ['Chrome version', '<span>' + esc(s.chromeVersion) + '</span>'],
        ['Missing .so files', renderMissingSo(s)]
      ];
      $('system').innerHTML = rows.map(function (pair) {
        return '<b>' + esc(pair[0]) + '</b>' + pair[1];
      }).join('');

      var logLines = (d.recentLogs || []).map(function (x) {
        return '[' + x.time + '] [' + x.level + '] ' + x.message;
      });
      $('logs').textContent = logLines.length ? logLines.join('\\n') : 'No logs yet';

      $('start').disabled = busy \vert{}\vert{} d.state === 'running' \vert{}\vert{} d.state === 'starting' \vert{}\vert{} d.state === 'loading';$('stop').disabled = busy || d.state === 'stopped';
    } catch (e) {
      $('error').textContent = e && e.message ? e.message : String(e);
    }
  }

  async function takeShot() {
    try {
      var r = await fetch('./screenshot?t=' + Date.now());
      if (!r.ok) return;
      var blob = await r.blob();
      var old = $('shot').querySelector('img');
      if (old) URL.revokeObjectURL(old.src);
      $('shot').innerHTML = '';
      var img = document.createElement('img');
      img.alt = 'Live screenshot of WhatsApp Web running on the server';
      img.src = URL.createObjectURL(blob);
      $('shot').appendChild(img);
    } catch (_) {}
  }

  $('start').addEventListener('click', async function () {
    busy = true;
    $('error').textContent = '';
    await refresh();
    $('message').textContent = 'Launching Chrome. This can take a minute...';
    try {
      await api('./start', 'POST');
    } catch (e) {
      $('error').textContent = e && e.message ? e.message : String(e);
    } finally {
      busy = false;
      await refresh();
    }
  });

  $('stop').addEventListener('click', async function () {
    busy = true;
    $('error').textContent = '';
    await refresh();
    $('message').textContent = 'Launching Chrome. This can take a minute...';
    try {
      await api('./start', 'POST');
    } catch (e) {
      $('error').textContent = e && e.message ? e.message : String(e);
    } finally {
      busy = false;
      await refresh();
    }
  });

  $('stop').addEventListener('click', async function () {
    busy = true;
    $('error').textContent = '';
    try {
      await api('./stop', 'POST');
    } catch (e) {
      $('error').textContent = e && e.message ? e.message : String(e);
    } finally {
      busy = false;
      await refresh();
    }
  });

  $('refresh').addEventListener('click', function () {
    refresh();
    takeShot();
  });

  refresh();
  setInterval(refresh, 2500);
  setInterval(takeShot, 3000);
})();
</script></body></html>`;

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'GET' && route === '/health') {
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === 'GET' && route === '/status') {
      return sendJson(res, 200, publicStatus());
    }

    if (req.method === 'GET' && route === '/screenshot') {
      if (!page || page.isClosed() || state === 'starting' || state === 'stopping') {
        return sendJson(res, 404, { error: 'No active browser page. Click Start first.' });
      }
      if (screenshotInFlight) {
        return sendJson(res, 429, { error: 'Screenshot already in progress.' });
      }
      screenshotInFlight = true;
      try {
        if (!page || page.isClosed()) {
          return sendJson(res, 404, { error: 'Browser page closed before screenshot completed.' });
        }
        const png = await page.screenshot({ type: 'png', fullPage: false });
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store'
        });
        return res.end(png);
      } finally {
        screenshotInFlight = false;
      }
    }

    if (req.method === 'POST' && route === '/start') {
      await startBrowser();
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === 'POST' && route === '/stop') {
      await stopBrowser();
      return sendJson(res, 200, { ok: true, state });
    }

    if (req.method === 'GET' && route === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      return res.end(DASHBOARD);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    const errText = (e && (e.stack || e.message)) || String(e);
    log('FAIL', errText);
    if (!res.headersSent) {
      return sendJson(res, 500, { error: (e && e.message) || 'Internal server error', state });
    }
    try {
      res.end();
    } catch (_) {}
  }
});

server.on('error', err => {
  log('FAIL', `HTTP server error: ${err && err.message ? err.message : err}`);
  process.exit(1);
});

process.on('uncaughtException', err => {
  log('FAIL', `Uncaught exception: ${(err && (err.stack || err.message)) || String(err)}`);
});

process.on('unhandledRejection', reason => {
  log('FAIL', `Unhandled rejection: ${(reason && (reason.stack || reason.message)) || String(reason)}`);
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  activeSessionId = ++sessionCounter;

  log('INFO', `Received ${signal}; shutting down.`);
  try {
    await stopBrowser();
  } catch (_) {}

  await new Promise(resolve => {
    try {
      server.close(() => resolve());
    } catch (_) {
      resolve();
    }
    setTimeout(resolve, 4000).unref();
  });

  process.exit(0);
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  shutdown('SIGINT');
});

const isSmokeTest = process.argv.includes('--once');

if (isSmokeTest) {
  (async () => {
    try {
      await startBrowser();
      log('INFO', 'Smoke test passed.');
      await stopBrowser();
      process.exit(0);
    } catch (e) {
      log('FAIL', (e && e.message) || String(e));
      await stopBrowser().catch(() => {});
      process.exit(1);
    }
  })();
} else {
  server.listen(PORT, HOST, () => {
    log('OK', `Dashboard listening on ${HOST}:${PORT}`);
    log('INFO', 'Open the app URL. Health endpoint: /health');
    log(
      'INFO',
      `Chrome mode: ${HEADLESS ? 'headless' : 'headed'}; set HEADLESS=false only if the host has a display server.`
    );
    refreshSystemInfoNow().catch(() => {});
  });
}
