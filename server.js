'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');

// Hostinger / Passenger / Node.js app hosting normally supplies PORT.
const PORT = Number(process.env.PORT || process.env.APP_PORT || 3000);
const HOST = '0.0.0.0';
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
let startPromise = null;
let stopPromise = null;
const logs = [];

function log(level, message) {
  const entry = { time: new Date().toISOString(), level, message: String(message) };
  logs.push(entry);
  if (logs.length > 300) logs.shift();
  const line = `[${entry.time}] [${level}] ${entry.message}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH, line + '\n'); } catch (_) {}
}

function commandOutput(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    return `ERROR: ${(e.stderr || e.message || e).toString().trim()}`;
  }
}

function chromeExecutable() {
  return CHROME_PATH || puppeteer.executablePath();
}

function systemInfo() {
  const exe = chromeExecutable();
  const exists = fs.existsSync(exe);
  let missingLibraries = 'Not checked';
  let chromeVersion = 'Not available';
  if (exists && process.platform === 'linux') {
    const ldd = commandOutput('ldd', [exe]);
    const missing = ldd.split('\n').filter(line => line.includes('not found'));
    missingLibraries = missing.length ? missing.join('\n') : 'No missing libraries reported by ldd';
  }
  if (exists) chromeVersion = commandOutput(exe, ['--version']);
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
    chromeVersion,
    missingLibraries
  };
}

function publicStatus() {
  return {
    state,
    lastError,
    startedAt,
    lastTitle,
    qrDetected,
    browserConnected: !!(browser && browser.connected),
    system: systemInfo(),
    recentLogs: logs.slice(-80)
  };
}

async function startBrowser() {
  if (state === 'running' && browser && browser.connected) return;
  if (startPromise) return startPromise;
  startPromise = (async () => {
    lastError = '';
    qrDetected = false;
    lastTitle = '';
    state = 'starting';
    log('INFO', 'Starting Chrome diagnostic session.');
    const exe = chromeExecutable();
    log('INFO', `Chrome executable: ${exe}`);
    if (!fs.existsSync(exe)) {
      throw new Error(`Chrome executable not found: ${exe}. Run npm install and confirm Puppeteer's browser download completed, or set CHROME_PATH.`);
    }

    if (process.platform === 'linux') {
      const ldd = commandOutput('ldd', [exe]);
      const missing = ldd.split('\n').filter(line => line.includes('not found'));
      if (missing.length) {
        throw new Error(`Chrome has missing Linux shared libraries:\n${missing.join('\n')}\nHostinger support or the server administrator must provide these OS libraries.`);
      }
      log('OK', 'Linux shared-library check passed (ldd reported no missing libraries).');
    }

    browser = await puppeteer.launch({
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

    browser.on('disconnected', () => {
      log('WARN', 'Chrome disconnected or exited.');
      browser = null;
      page = null;
      if (state !== 'stopping') state = 'stopped';
    });

    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT);
    page.on('pageerror', err => log('PAGE', err.message));
    page.on('error', err => log('ERROR', `Page crashed: ${err.message}`));
    page.on('requestfailed', req => log('WARN', `Request failed: ${req.url().slice(0, 180)} (${req.failure()?.errorText || 'unknown'})`));
    page.on('console', msg => {
      if (msg.type() === 'error') log('BROWSER', msg.text().slice(0, 300));
    });

    log('OK', `Chrome launched. Browser version: ${await browser.version()}`);
    state = 'loading';
    log('INFO', 'Opening https://web.whatsapp.com ...');
    try {
      const response = await page.goto('https://web.whatsapp.com', {
        waitUntil: 'domcontentloaded',
        timeout: NAVIGATION_TIMEOUT
      });
      log('OK', `WhatsApp Web navigation returned HTTP ${response ? response.status() : 'unknown'}.`);
    } catch (e) {
      // A navigation timeout does not always mean the page failed; inspect whether Chrome kept the page.
      log('WARN', `Navigation did not finish normally: ${e.message}`);
    }

    startedAt = new Date().toISOString();
    try { lastTitle = await page.title(); } catch (_) {}
    state = 'running';
    log('INFO', `WhatsApp page title: ${lastTitle || '(empty)'}`);

    // QR rendering can be delayed. Keep the browser alive and update QR status in the background.
    page.waitForSelector('canvas, [data-ref]', { timeout: QR_WAIT_SECONDS * 1000 })
      .then(async () => {
        if (page && !page.isClosed()) {
          qrDetected = true;
          log('OK', 'A possible QR element appeared. Inspect the screenshot to confirm it is the login QR.');
        }
      })
      .catch(e => log('WARN', `QR selector not detected within ${QR_WAIT_SECONDS}s: ${e.message}`));

    log('OK', 'Browser session is persistent. Use the dashboard Stop button to close Chrome.');
  })();

  try {
    await startPromise;
  } catch (e) {
    lastError = e.message || String(e);
    state = 'error';
    log('FAIL', lastError);
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
    browser = null;
    page = null;
    throw e;
  } finally {
    startPromise = null;
  }
}

async function stopBrowser() {
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    state = 'stopping';
    log('INFO', 'Stopping Chrome session...');
    const current = browser;
    browser = null;
    page = null;
    if (current) {
      try { await current.close(); } catch (e) { log('WARN', `Error while closing Chrome: ${e.message}`); }
    }
    state = 'stopped';
    qrDetected = false;
    startedAt = null;
    log('OK', 'Chrome session stopped.');
  })();
  try { await stopPromise; } finally { stopPromise = null; }
}

const DASHBOARD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hostinger Chrome / WhatsApp Test</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f9;color:#172033;font:15px/1.5 system-ui,Arial,sans-serif}.wrap{max-width:1100px;margin:28px auto;padding:0 16px}.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.muted{color:#687386}.panel{background:#fff;border:1px solid #e1e6ee;border-radius:12px;padding:18px;margin:16px 0;box-shadow:0 2px 8px #15223808}.actions{display:flex;gap:10px;flex-wrap:wrap}button{border:0;border-radius:8px;padding:11px 18px;font-weight:650;cursor:pointer}button:disabled{opacity:.5;cursor:not-allowed}.start{background:#147d4b;color:#fff}.stop{background:#b42318;color:#fff}.refresh{background:#e8edf4;color:#172033}.status{display:inline-block;padding:5px 10px;border-radius:30px;background:#e8edf4;font-weight:700;text-transform:uppercase;font-size:12px}.status.running{background:#d9f7e7;color:#12643b}.status.error{background:#fee4e2;color:#a52218}.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.qr{min-height:320px;background:#fafbfc;border:1px dashed #c8d0dc;border-radius:10px;display:flex;align-items:center;justify-content:center;padding:12px}.qr img{max-width:100%;max-height:600px;object-fit:contain}.placeholder{text-align:center;color:#778195}.kv{display:grid;grid-template-columns:170px 1fr;gap:7px 12px;overflow-wrap:anywhere}.kv b{color:#536074}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#101827;color:#dce5f3;padding:12px;border-radius:8px;max-height:320px;overflow:auto;font:12px/1.5 ui-monospace,monospace}.error{color:#b42318;white-space:pre-wrap}@media(max-width:720px){.grid{grid-template-columns:1fr}.kv{grid-template-columns:1fr;gap:2px}.kv b{margin-top:8px}}
</style></head><body><main class="wrap">
<div class="top"><div><h1 style="margin:0">Chrome / WhatsApp Web Test</h1><div class="muted">Hostinger Linux • Puppeteer • Persistent browser test</div></div><span id="state" class="status">stopped</span></div>
<section class="panel"><div class="actions"><button id="start" class="start">Start Chrome + WhatsApp</button><button id="stop" class="stop">Stop Chrome</button><button id="refresh" class="refresh">Refresh status</button></div><p id="message" class="muted">Start the test to launch Chrome on the server and open WhatsApp Web.</p><div id="error" class="error"></div></section>
<div class="grid"><section class="panel"><h2 style="margin-top:0">Browser screenshot</h2><div class="qr" id="shot"><div class="placeholder">No screenshot yet.<br>Click Start Chrome + WhatsApp.</div></div><p class="muted">Screenshot refreshes every 3 seconds. It is a view of the server-side browser, not a local browser window.</p></section>
<section class="panel"><h2 style="margin-top:0">Host diagnostics</h2><div id="system" class="kv">Loading...</div><h3>QR status</h3><p id="qrstatus" class="muted">Not checked</p><h3>Recent logs</h3><pre id="logs">Waiting for logs...</pre></section></div>
<section class="panel"><h2 style="margin-top:0">What this test proves</h2><ul><li>Whether the Chrome binary exists and can execute.</li><li>Whether Linux shared libraries are available (using <code>ldd</code>).</li><li>Whether Puppeteer can launch and keep Chrome running.</li><li>Whether Chrome can reach and load WhatsApp Web.</li><li>Whether a QR-like page element appears.</li></ul><p class="muted">A detected canvas is not definitive proof of a login QR. Confirm visually in the screenshot.</p></section>
</main><script>
const $=id=>document.getElementById(id);let busy=false;
async function api(url,method='GET'){const r=await fetch(url,{method});const d=await r.json().catch(()=>({error:'Invalid server response'}));if(!r.ok)throw new Error(d.error||r.statusText);return d;}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
async function refresh(){try{const d=await api('./status');$('state').textContent=d.state;$('state').className='status '+(d.state==='running'?'running':d.state==='error'?'error':'');$('error').textContent=d.lastError||'';$('message').textContent=d.startedAt?'Started: '+d.startedAt:'Browser session: '+d.state;$('qrstatus').textContent=d.qrDetected?'A QR-like element was detected. Check the screenshot.':'QR element not confirmed yet.';const s=d.system||{};$('system').innerHTML=[['Platform',s.platform],['Node',s.node],['CPU cores',s.cpuCores],['RAM',String(s.freeRamMB)+' MB free / '+String(s.totalRamMB)+' MB total'],['Chrome path',s.chromePath],['Chrome exists',s.chromeExists],['Chrome version',s.chromeVersion],['Missing libraries',s.missingLibraries]].map(([k,v])=>'<b>'+esc(k)+'</b><span>'+esc(v)+'</span>').join('');$('logs').textContent=(d.recentLogs||[]).map(x=>'['+x.time+'] ['+x.level+'] '+x.message).join('\n')||'No logs yet';$('start').disabled=busy||d.state==='running'||d.state==='starting'||d.state==='loading';$('stop').disabled=busy||d.state==='stopped';}catch(e){$('error').textContent=e.message;}}
async function takeShot(){try{const r=await fetch('./screenshot?t='+Date.now());if(!r.ok)return;const blob=await r.blob();const old=$('shot').querySelector('img');if(old)URL.revokeObjectURL(old.src);$('shot').innerHTML='';const img=document.createElement('img');img.alt='Live screenshot of WhatsApp Web running on the server';img.src=URL.createObjectURL(blob);$('shot').appendChild(img);}catch(_){}}
$('start').onclick=async()=>{busy=true;await refresh();$('message').textContent='Launching Chrome. This can take a minute...';try{await api('./start','POST');}catch(e){$('error').textContent=e.message;}finally{busy=false;await refresh();}};
$('stop').onclick=async()=>{busy=true;try{await api('./stop','POST');}catch(e){$('error').textContent=e.message;}finally{busy=false;await refresh();}};
$('refresh').onclick=()=>{refresh();takeShot();};
refresh();setInterval(refresh,2500);setInterval(takeShot,3000);
</script></body></html>`;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && route === '/health') return sendJson(res, 200, { ok: true, state });
    if (req.method === 'GET' && route === '/status') return sendJson(res, 200, publicStatus());
    if (req.method === 'GET' && route === '/screenshot') {
      if (!page || page.isClosed()) return sendJson(res, 404, { error: 'No active browser page. Click Start first.' });
      const png = await page.screenshot({ type: 'png', fullPage: false });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(png);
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
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(DASHBOARD);
    }
    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    log('FAIL', e.stack || e.message || e);
    return sendJson(res, 500, { error: e.message || 'Internal server error', state });
  }
});

server.on('error', err => {
  log('FAIL', `HTTP server error: ${err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log('OK', `Dashboard listening on ${HOST}:${PORT}`);
  log('INFO', `Open the app URL. Health endpoint: /health`);
  log('INFO', `Chrome mode: ${HEADLESS ? 'headless' : 'headed'}; set HEADLESS=false only if the host has a display server.`);
});

async function shutdown(signal) {
  log('INFO', `Received ${signal}; shutting down.`);
  try { await stopBrowser(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Optional command-line smoke test: launch Chrome, load WhatsApp Web, report, then close.
if (process.argv.includes('--once')) {
  (async () => {
    try {
      await startBrowser();
      log('INFO', 'Smoke test passed.');
      await stopBrowser();
      process.exit(0);
    } catch (e) {
      log('FAIL', e.message);
      process.exit(1);
    }
  })();
}
