// Puppeteer / Chrome diagnostic server
// Mimics what openwa does: launch Chrome -> open WhatsApp Web -> wait for the QR code.
// Every step is logged with a pass/fail so you can see exactly where it breaks.
//
//   npm start                -> web UI at http://localhost:3000
//   node server.js --once    -> run the diagnostics once in the terminal (good for SSH)
//
// Env vars: PORT, CHROME_PATH, HEADLESS=false, CHROME_ARGS="--flag1 --flag2"

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');

// Hostinger shared hosting: load locally supplied Chrome .so dependencies
// from ./chrome-lib (the folder beside this server.js file).
// '/home/u152030782/domains/dgbp.online/last-source/
const CHROME_LIB_DIR = path.join(__dirname, 'chrome-libs');
if (process.platform === 'linux' && fs.existsSync(CHROME_LIB_DIR)) {
  const existingLdPath = process.env.LD_LIBRARY_PATH || '';
  const paths = [CHROME_LIB_DIR, ...existingLdPath.split(path.delimiter).filter(Boolean)];
  process.env.LD_LIBRARY_PATH = [...new Set(paths)].join(path.delimiter);
  console.log('[Chrome libs] Using:', CHROME_LIB_DIR);
  console.log('[Chrome libs] LD_LIBRARY_PATH:', process.env.LD_LIBRARY_PATH);
} else if (process.platform === 'linux') {
  console.warn('[Chrome libs] Folder not found:', CHROME_LIB_DIR);
}

// Require Puppeteer after setting LD_LIBRARY_PATH so Chrome child processes
// inherit the local library path when Puppeteer launches them.
const puppeteer = require('puppeteer');

const PORT = process.env.PORT || 3000;
const LOG_FILE = 'debug.log';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const CHROME_ARGS_1 = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage', // use /tmp instead of /dev/shm (common fix on small servers/docker)
  '--disable-gpu',
  ...(process.env.CHROME_ARGS ? process.env.CHROME_ARGS.split(' ').filter(Boolean) : []),
];

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-zygote',
  '--disable-background-networking',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--disable-extensions',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-features=MediaRouter,OptimizationHints',
];

const isLinux = process.platform === 'linux';
const mb = (bytes) => Math.round(bytes / 1024 / 1024);

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    return 'ERR: ' + String(e.stderr || e.message).trim();
  }
}

function readFileSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch (e) {
    return null;
  }
}

// Make sure Chrome exists; if not, download it via Puppeteer's installer.
function ensureChrome() {
  if (process.env.CHROME_PATH) return;
  let found = false;
  try {
    found = fs.existsSync(puppeteer.executablePath());
  } catch (e) {}
  if (found) return;
  console.log('Chrome not found. Installing it now (one-time download)...');
  execSync('npx puppeteer browsers install chrome', { stdio: 'inherit' });
  console.log('Chrome installed.');
}

// Total RSS of all chrome processes (Linux/mac)
function chromeUsage() {
  if (process.platform === 'win32') return null;
  const out = sh('ps -eo rss,args | grep -i "[c]hrome"');
  if (!out || out.startsWith('ERR')) return { procs: 0, rssMb: 0 };
  const lines = out.split('\n').filter(Boolean);
  const kb = lines.reduce((sum, l) => sum + (parseInt(l.trim().split(/\s+/)[0], 10) || 0), 0);
  return { procs: lines.length, rssMb: Math.round(kb / 1024) };
}

async function runDiagnostics(opts, emit) {
  const t0 = Date.now();
  const log = (level, msg) => emit({ level, msg, t: ((Date.now() - t0) / 1000).toFixed(1) });
  const results = [];
  let browser;
  let sampler;

  async function step(name, fn) {
    log('step', `▶ ${name}`);
    const s = Date.now();
    try {
      const r = await fn();
      log('ok', `✔ PASSED: ${name} (${Date.now() - s} ms)`);
      results.push({ name, ok: true });
      return r;
    } catch (e) {
      log('fail', `✘ FAILED: ${name} -> ${e.message}`);
      results.push({ name, ok: false, error: e.message });
      throw e;
    }
  }

  try {
    // 1. System info ---------------------------------------------------------
    await step('System resources', async () => {
      const totalMb = mb(os.totalmem());
      const freeMb = mb(os.freemem());
      log('info', `OS: ${os.type()} ${os.release()} (${os.arch()}) | Node ${process.version}`);
      log('info', `CPU: ${os.cpus().length} core(s) | load avg: ${os.loadavg().map((n) => n.toFixed(2)).join(', ')}`);
      log('info', `RAM: ${freeMb} MB free of ${totalMb} MB total`);
      log('info', `User: ${sh('whoami')} (uid ${process.getuid ? process.getuid() : 'n/a'})`);
      if (freeMb < 800) log('warn', 'Less than 800 MB free RAM. Chrome + WhatsApp Web often needs 500MB-1GB. Likely cause of crashes.');
      if (os.cpus().length < 2) log('warn', 'Only 1 CPU core. Chrome can be very slow / time out on a single core.');

      if (isLinux) {
        const cg = readFileSafe('/sys/fs/cgroup/memory.max') || readFileSafe('/sys/fs/cgroup/memory/memory.limit_in_bytes');
        if (cg) {
          const limit = cg === 'max' ? 'none' : `${mb(Number(cg))} MB`;
          log('info', `Container/cgroup memory limit: ${limit}`);
          if (cg !== 'max' && Number(cg) < 1024 * 1024 * 1024) log('warn', 'cgroup memory limit is under 1 GB. Chrome may get OOM-killed.');
        }
        log('info', 'Swap: ' + sh("free -m | awk '/Swap/ {print $2\" MB total, \"$3\" MB used\"}'"));
        log('info', 'Disk:\n' + sh('df -h /tmp /dev/shm 2>&1'));
        log('info', `Open files limit (ulimit -n): ${sh('ulimit -n')}`);
        const shm = sh("df -m /dev/shm | awk 'NR==2 {print $2}'");
        if (/^\d+$/.test(shm) && Number(shm) < 256) log('warn', `/dev/shm is only ${shm} MB. Chrome crashes with tiny /dev/shm (we pass --disable-dev-shm-usage to avoid that).`);
      }
    });

    // 2. Locate Chrome -------------------------------------------------------
    const chromePath = await step('Locate Chrome binary', async () => {
      let p = process.env.CHROME_PATH || puppeteer.executablePath();
      log('info', `Puppeteer expects: ${p}`);
      log('info', `Working dir: ${process.cwd()} | HOME: ${process.env.HOME || process.env.USERPROFILE || 'n/a'}`);
      if (fs.existsSync(p)) return p;

      // Not where Puppeteer expects it: show what IS in the cache, then look for a system Chrome.
      const cacheDir = path.join(__dirname, '.cache', 'puppeteer');
      log('warn', `Not found there. Contents of ${cacheDir}:\n` + (sh(`ls -R "${cacheDir}" 2>&1 | head -20`) || '(empty)'));

      const candidates = [
        '/usr/bin/google-chrome-stable',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium',
        '/snap/bin/chromium',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ];
      const sys = candidates.find((c) => fs.existsSync(c));
      if (sys) {
        log('warn', `Using system Chrome instead: ${sys}`);
        process.env.CHROME_PATH = sys;
        return sys;
      }

      // Last try: install now and re-check.
      log('info', 'No system Chrome found. Trying to install Chrome now...');
      try {
        execSync('npx puppeteer browsers install chrome', { encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        log('fail', 'Install output:\n' + String(e.stderr || e.stdout || e.message).slice(0, 1500));
        throw new Error('Chrome install failed (see output above). Likely no internet/DNS to the Chrome download host, or no disk space. Install Google Chrome manually and set CHROME_PATH.');
      }
      p = puppeteer.executablePath();
      if (!fs.existsSync(p)) throw new Error(`Install ran but Chrome still not at ${p}`);
      return p;
    });

    // 3. Chrome version + shared libraries ----------------------------------
    await step('Chrome runs & shared libraries (.so) present', async () => {
      if (isLinux) {
        log('info', `Local Chrome library folder: ${CHROME_LIB_DIR} (${fs.existsSync(CHROME_LIB_DIR) ? 'found' : 'not found'})`);
        log('info', `LD_LIBRARY_PATH: ${process.env.LD_LIBRARY_PATH || '(not set)'}`);
        const missing = sh(`ldd "${chromePath}" 2>&1 | grep "not found"`);
        if (missing && !missing.startsWith('ERR')) {
          log('fail', 'Missing libraries:\n' + missing);
          throw new Error('Missing shared libraries (.so). Install them (apt-get install ...) then retry.');
        }
        log('info', 'ldd: no missing libraries');
      }
      const v = sh(`"${chromePath}" --version`);
      log('info', `chrome --version: ${v}`);
      if (v.startsWith('ERR')) throw new Error('Chrome binary could not execute: ' + v);
    });

    // 4. Launch --------------------------------------------------------------
    log('info', `Launch args: ${CHROME_ARGS.join(' ')}`);




    const token = process.env.BROWSERLESS_TOKEN;

  if (!token) {
    throw new Error('BROWSERLESS_TOKEN is missing from environment variables');
  }

//   browser = await puppeteer.connect({
//     browserWSEndpoint:
//       `wss://production-sfo.browserless.io?token=${encodeURIComponent(token)}`,
//     defaultViewport: {
//       width: 1280,
//       height: 800
//     }
//   });

//   log('info', `Connected to remote browser: ${await browser.version()}`);

//   browser.on('disconnected', () => {
//     log('warn', 'Remote browser disconnected');
//   });
// });

  
    await step('Launch Chrome via Puppeteer', async () => {
    //   // browser = await puppeteer.launch({
    //   //   headless: process.env.HEADLESS === 'false' ? false : true,
    //   //   executablePath: process.env.CHROME_PATH || undefined,
    //   //   args: CHROME_ARGS,
    //   //   timeout: 60000,
    //   // });

      browser = await puppeteer.connect({
        browserWSEndpoint:
          `wss://production-sfo.browserless.io?token=${encodeURIComponent(token)}`,
          defaultViewport: {
            width: 1280,
            height: 800
          }
      });

      log('info', `Connected to remote browser: ${await browser.version()}`);

      browser.on('disconnected', () => {
        log('warn', 'Remote browser disconnected');
      });
      
      const proc = browser.process();
      if (proc) {
        log('info', `Chrome PID: ${proc.pid}`);
        proc.stderr &&
          proc.stderr.on('data', (d) => {
            String(d)
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, 5)
              .forEach((l) => log('chrome', l));
          });
      }
      browser.on('disconnected', () => log('warn', 'Browser DISCONNECTED (Chrome exited or was killed)'));
      log('info', `Browser version: ${await browser.version()}`);

      // memory sampler
      sampler = setInterval(() => {
        const u = chromeUsage();
        log('mem', `RAM free: ${mb(os.freemem())} MB` + (u ? ` | Chrome: ${u.procs} procs, ${u.rssMb} MB` : ''));
      }, 3000);
    });

    // 5. New page ------------------------------------------------------------
    const page = await step('Open new tab', async () => {
      const p = await browser.newPage();
      await p.setUserAgent(UA);
      await p.setViewport({ width: 1280, height: 800 });
      p.on('error', (e) => log('fail', `PAGE CRASHED (usually out of memory): ${e.message}`));
      p.on('pageerror', (e) => log('warn', `Page JS error: ${String(e.message).slice(0, 200)}`));
      p.on('requestfailed', (r) => log('warn', `Request failed: ${r.url().slice(0, 100)} (${r.failure() && r.failure().errorText})`));
      p.on('console', (m) => {
        if (m.type() === 'error') log('warn', `Console error: ${m.text().slice(0, 200)}`);
      });
      return p;
    });

    // 6. Network sanity check -----------------------------------------------
    await step('Internet access from Chrome (example.com)', async () => {
      const r = await page.goto('https://example.com', { waitUntil: 'domcontentloaded', timeout: 30000 });
      log('info', `HTTP ${r.status()} | title: "${await page.title()}"`);
    });

    // 7. Target page (WhatsApp Web by default) -------------------------------
    await step(`Load ${opts.url}`, async () => {
      const r = await page.goto(opts.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      log('info', `HTTP ${r ? r.status() : '?'} | title: "${await page.title()}"`);
    });

    if (opts.selector) {
      await step(`Wait for "${opts.selector}" (QR code) up to ${opts.wait}s`, async () => {
        try {
          await page.waitForSelector(opts.selector, { timeout: opts.wait * 1000 });
        } catch (e) {
          throw new Error(`Element never appeared within ${opts.wait}s. Page too slow, blocked, or crashed.`);
        }
      });
      log('ok', '🎉 QR / target element is on screen. Chrome handled the request fine.');
    }

    // 8. Screenshot ----------------------------------------------------------
    await step('Take screenshot', async () => {
      const shot = await page.screenshot({ encoding: 'base64' });
      emit({ img: shot });
    });
  } catch (e) {
    if (isLinux) {
      const oom = sh('dmesg 2>&1 | grep -i -E "out of memory|killed process" | tail -5');
      if (oom && !oom.startsWith('ERR') && oom.length) log('warn', 'Kernel OOM messages (dmesg):\n' + oom);
      else log('info', 'No OOM-kill messages found in dmesg (or no permission to read it).');
    }
  } finally {
    if (sampler) clearInterval(sampler);
    if (browser) {
      try {
        await browser.close();
      } catch (e) {}
    }
    const failed = results.find((r) => !r.ok);
    log('step', '──────── SUMMARY ────────');
    results.forEach((r) => log(r.ok ? 'ok' : 'fail', `${r.ok ? '✔' : '✘'} ${r.name}${r.ok ? '' : ' -> ' + r.error}`));
    log(failed ? 'fail' : 'ok', failed ? `Stopped at: ${failed.name}` : 'ALL STEPS PASSED');
    emit({ done: true });
  }
}

const defaultOpts = () => ({
  url: 'https://web.whatsapp.com',
  selector: 'canvas, [data-ref]',
  wait: 60,
});

// ---------------- Web UI ----------------
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Chrome Diagnostics</title>
<style>
 body{font-family:system-ui,sans-serif;max-width:900px;margin:30px auto;padding:0 16px}
 input{padding:7px;margin:3px 0;width:100%;box-sizing:border-box}
 button{padding:9px 18px;margin-top:8px;font-size:15px;cursor:pointer}
 #log{background:#111;color:#ddd;padding:12px;border-radius:6px;font:13px/1.45 monospace;white-space:pre-wrap;min-height:120px;margin-top:14px}
 .ok{color:#4ade80}.fail{color:#f87171;font-weight:bold}.warn{color:#fbbf24}.step{color:#60a5fa}.mem{color:#a78bfa}.chrome{color:#94a3b8}.info{color:#ddd}
 img{max-width:100%;border:1px solid #ccc;margin-top:12px}
</style></head><body>
<h1>Chrome / Puppeteer diagnostics</h1>
<label>URL</label><input id="url" value="https://web.whatsapp.com">
<label>Wait for selector (QR code; leave empty to skip)</label><input id="selector" value="canvas, [data-ref]">
<label>Wait seconds</label><input id="wait" value="60">
<button id="go">Run diagnostics</button>
<div id="log">Press "Run diagnostics".</div>
<div id="shot"></div>
<script>
const logEl = document.getElementById('log');
document.getElementById('go').onclick = () => {
  logEl.textContent = '';
  document.getElementById('shot').innerHTML = '';
  const q = new URLSearchParams({
    url: document.getElementById('url').value,
    selector: document.getElementById('selector').value,
    wait: document.getElementById('wait').value,
  });
  const es = new EventSource('/run?' + q);
  es.onmessage = (ev) => {
    const d = JSON.parse(ev.data);
    if (d.done) { es.close(); return; }
    if (d.img) {
      const i = document.createElement('img');
      i.src = 'data:image/png;base64,' + d.img;
      document.getElementById('shot').appendChild(i);
      return;
    }
    const line = document.createElement('div');
    line.className = d.level;
    line.textContent = '[' + d.t + 's] ' + d.msg;
    logEl.appendChild(line);
    window.scrollTo(0, document.body.scrollHeight);
  };
  es.onerror = () => es.close();
};
</script></body></html>`;

let running = false;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end(PAGE);
  }

  if (url.pathname === '/run') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

    if (running) {
      send({ level: 'fail', msg: 'A run is already in progress. Wait for it to finish.', t: '0.0' });
      send({ done: true });
      return res.end();
    }
    running = true;

    const d = defaultOpts();
    const opts = {
      url: url.searchParams.get('url') || d.url,
      selector: url.searchParams.has('selector') ? url.searchParams.get('selector') : d.selector,
      wait: Number(url.searchParams.get('wait')) || d.wait,
    };

    const emit = (o) => {
      if (o.msg) {
        const line = `[${o.t}s] [${o.level}] ${o.msg}`;
        console.log(line);
        try {
          fs.appendFileSync(LOG_FILE, line + '\n');
        } catch (e) {}
      }
      send(o);
    };

    try {
      await runDiagnostics(opts, emit);
    } finally {
      running = false;
      res.end();
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ---------------- Start ----------------
try {
  ensureChrome();
} catch (err) {
  console.error('Automatic Chrome install failed:', err.message);
  console.error('Try manually: npx puppeteer browsers install chrome');
}

if (process.argv.includes('--once')) {
  const emit = (o) => {
    if (o.msg) {
      const line = `[${o.t}s] [${o.level}] ${o.msg}`;
      console.log(line);
      try {
        fs.appendFileSync(LOG_FILE, line + '\n');
      } catch (e) {}
    }
  };
  runDiagnostics(defaultOpts(), emit).then(() => process.exit(0));
} else {
  server.listen(PORT, () => console.log(`Open http://localhost:${PORT}  (log file: ${LOG_FILE})`));
}
