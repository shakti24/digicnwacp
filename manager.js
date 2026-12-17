'use strict';
/**
 * manager.js - DigiCN WACP Server manager: starts/stops OpenWA and tracks WhatsApp login state.
 *
 * OpenWA is started via Node (or OPENWA_CMD) with --config wa.config.mjs.
 * All values reach wa.config.mjs through environment variables built from .env (see config.js),
 * so secrets never appear on the command line.
 *
 * State comes from OpenWA's public GET /health (connected + session.ready) plus the process we spawned.
 * Phases: stopped | starting | connecting | waiting_qr | ready | disconnected | crashed | stopping
 */
const { spawn } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const packagePath = require.resolve('@open-wa/wa-automate/package.json', {
  paths: [c.workdir]
});

console.log('[OPENWA PACKAGE]', packagePath);

module.exports = function create(ctx) {
  const activity = ctx.activity;

  const bus = new EventEmitter();
  bus.setMaxListeners(50);

  const state = {
    phase: 'stopped', managed: false, pid: null, startedAt: null, reachable: false, health: null,
    qr: null, qrNote: null, qrVersion: 0, qrCount: 0, qrUpdatedAt: null, lastError: null, restarts: 0,
  };

  let child = null;
  let stoppingByUser = false;
  let pollTimer = null;
  let failStreak = 0;
  let lastRawQr = null;
  let qrLib;
  let hintAt = 0;
  let lastStartAttemptAt = 0;
  const START_COOLDOWN_MS = 5000;
  const logBuffer = [];
  const LOG_MAX = 600;
  let lastErrLines = [];
  const CONFIG_FILE = path.join(ctx.appDir, 'wa.config.mjs');
  const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

  // ------------------------------------------------------------------ config ----
  function cfg() {
    const hasExplicitCmd = !!(process.env.OPENWA_CMD && process.env.OPENWA_CMD.trim());
    const hasExplicitArgs = !!(process.env.OPENWA_CMD_ARGS && process.env.OPENWA_CMD_ARGS.trim());
    const cmd = hasExplicitCmd ? process.env.OPENWA_CMD.trim() : process.execPath;
    const rawArgs = hasExplicitArgs
      ? process.env.OPENWA_CMD_ARGS.trim().split(/\s+/).filter(Boolean)
      : ['@open-wa/wa-automate'];

    return {
      baseUrl: ctx.baseUrl,
      port: ctx.port,
      sessionId: ctx.sessionId,
      cmd,
      cmdArgs: rawArgs,
      hasExplicitCmd,
      hasExplicitArgs,
      workdir: path.resolve(ctx.workdir),
      autoRestart: config.bool('AUTO_RESTART'),
      pollMs: Number(process.env.HEALTH_POLL_MS) || 2000,
      stopOnExit: config.bool('OPENWA_STOP_ON_EXIT'),
    };
  }

  function resolveSpawnArgs(c) {
    const args = [...c.cmdArgs];
    if (args[0] === '@open-wa/wa-automate') {
      const candidates = [
        path.join(ctx.appDir, 'node_modules', '@open-wa', 'wa-automate', 'dist', 'cli.js'),
        path.join(ctx.appDir, 'node_modules', '@open-wa', 'wa-automate', 'bin', 'cli.js'),
        path.join(c.workdir, 'node_modules', '@open-wa', 'wa-automate', 'dist', 'cli.js'),
        path.join(c.workdir, 'node_modules', '@open-wa', 'wa-automate', 'bin', 'cli.js'),
      ];
      const found = candidates.find((p) => fs.existsSync(p));
      if (found) {
        return [found, ...args.slice(1), '--config', CONFIG_FILE];
      }
    }
    return [...args, '--config', CONFIG_FILE];
  }

  /** Environment for the Server process: .env values + Browserless config, never the Dashboard login. */
  function childEnv(c) {
    const env = { ...process.env };
    delete env.PANEL_PASSWORD;
    delete env.PANEL_USER;
    Object.assign(env, {
      OPENWA_API_KEY: ctx.apiKey,
      OPENWA_SESSION_ID: c.sessionId,
      OPENWA_PORT: String(c.port),
      OPENWA_BIND_HOST: config.get('OPENWA_BIND_HOST'),
      OPENWA_DASHBOARD: ctx.isMain && config.bool('OPENWA_DASHBOARD') ? 'true' : 'false',
      OPENWA_DASHBOARD_PORT: config.get('OPENWA_DASHBOARD_PORT'),
      WEBHOOK_ENABLED: config.bool('WEBHOOK_ENABLED') ? 'true' : 'false',
      WEBHOOK_SECRET: ctx.secret,
      WEBHOOK_EVENTS: config.get('WEBHOOK_EVENTS'),
      WEBHOOK_URL: ctx.webhookTargetUrl(),
      WA_LICENSE_KEY: ctx.licenseKey || '',
      BROWSERLESS_TOKEN: (process.env.BROWSERLESS_TOKEN || '').trim(),
      BROWSERLESS_HOST: (process.env.BROWSERLESS_HOST || 'production-sfo.browserless.io').trim(),
      WA_BROWSER_WS_ENDPOINT: process.env.BROWSERLESS_TOKEN 
        ? `wss://${(process.env.BROWSERLESS_HOST || 'production-sfo.browserless.io').trim()}?token=${encodeURIComponent(process.env.BROWSERLESS_TOKEN.trim())}` : '',
    });

    // OpenWA Easy API reads WA_BROWSER_WS_ENDPOINT and maps it to browserWSEndpoint.
    // This makes the remote browser endpoint available to the OpenWA child process.
    const browserlessToken = env.BROWSERLESS_TOKEN;
    const browserlessHost = env.BROWSERLESS_HOST || 'production-sfo.browserless.io';
    if (browserlessToken) {
      env.WA_BROWSER_WS_ENDPOINT =
        `wss://${browserlessHost}?token=${encodeURIComponent(browserlessToken)}`;
    } else {
      delete env.WA_BROWSER_WS_ENDPOINT;
    }

    const nodeBinDir = path.dirname(process.execPath);
    env.PATH = [nodeBinDir, env.PATH || '/usr/local/bin:/bin:/usr/bin'].filter(Boolean).join(':');

    console.log(
      'Browserless endpoint configured:',
      !!env.WA_BROWSER_WS_ENDPOINT
    );
    console.log('Browserless diagnostics:', {
        tokenPresent: !!env.BROWSERLESS_TOKEN,
        host: env.BROWSERLESS_HOST,
        endpointPresent: !!env.WA_BROWSER_WS_ENDPOINT,
        endpointStartsCorrectly:
          env.WA_BROWSER_WS_ENDPOINT?.startsWith('wss://') || false
      });
    return env;
  }

  try {
    const packagePath = require.resolve(
      '@open-wa/wa-automate/package.json',
      { paths: [c.workdir] }
    );
  
    console.log('[OPENWA PACKAGE]', packagePath);
  
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    console.log('[OPENWA VERSION]', pkg.version);
  } catch (err) {
    console.log('[OPENWA PACKAGE CHECK FAILED]', err.message);
  }
  // --------------------------------------------------------------- utilities ----
  function pushLog(stream, line) {
    const entry = { ts: new Date().toISOString(), stream, line: line.slice(0, 600) };
    logBuffer.push(entry);
    if (logBuffer.length > LOG_MAX) logBuffer.shift();
    if (stream === 'err') { lastErrLines.push(entry.line); if (lastErrLines.length > 5) lastErrLines.shift(); }
    bus.emit('log', entry);
    if (/logged out|logout|unpaired|session (is )?(invalid|expired)|conflict|auth(entication)? failure/i.test(line)) {
      const now = Date.now();
      if (now - hintAt > 10000) {
        hintAt = now;
        activity.add('session_event', 'Server reported: ' + line.trim().slice(0, 200), { level: 'warn' });
      }
    }
  }

  function makeLineReader(stream) {
    let rest = '';
    return (chunk) => {
      rest += chunk.toString('utf8').replace(ANSI, '');
      const parts = rest.split(/\r?\n/);
      rest = parts.pop();
      for (const p of parts) if (p.trim() !== '') pushLog(stream, p);
    };
  }

  async function fetchT(url, ms) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try { return await fetch(url, { signal: ctl.signal }); } finally { clearTimeout(t); }
  }

  function findQrString(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 4) return null;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && /qr/i.test(k) && v.length > 20) return v;
      if (v && typeof v === 'object') { const f = findQrString(v, depth + 1); if (f) return f; }
    }
    return null;
  }

  function stripQr(obj, depth = 0) {
    if (Array.isArray(obj)) return obj.map((v) => stripQr(v, depth + 1));
    if (!obj || typeof obj !== 'object' || depth > 6) return obj;
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = typeof v === 'string' && /qr/i.test(k) && v.length > 20 ? '[QR omitted]' : stripQr(v, depth + 1);
    }
    return out;
  }

  async function qrToDataUrl(raw) {
    if (raw.startsWith('data:image')) return { url: raw };
    if (/^iVBOR/.test(raw)) return { url: 'data:image/png;base64,' + raw };
    if (qrLib === undefined) { try { qrLib = require('qrcode'); } catch { qrLib = null; } }
    if (!qrLib) return { url: null, note: 'A QR code is available but the "qrcode" package is not installed. Run: npm install   (or scan the QR printed in the Console tab).' };
    try { return { url: await qrLib.toDataURL(raw, { margin: 2, width: 320 }) }; } catch (e) { return { url: null, note: 'Could not render QR: ' + e.message }; }
  }

  // ----------------------------------------------------------- phase handling ----
  function setPhase(next, detail) {
    const prev = state.phase;
    if (prev === next) return;
    state.phase = next;
    if (next === 'waiting_qr') {
      if (prev === 'ready' || prev === 'disconnected') activity.add('session_expired', 'Session expired or logged out - new QR login required', { level: 'warn' });
      activity.add('qr_required', 'QR code ready - scan it from WhatsApp > Linked devices');
    } else if (next === 'ready') {
      activity.add(prev === 'waiting_qr' ? 'login_success' : 'session_restored',
        prev === 'waiting_qr' ? 'WhatsApp linked successfully via QR code' : 'Saved session restored - WhatsApp ready (no QR needed)', { level: 'success' });
      state.restarts = 0;
    } else if (next === 'disconnected') {
      activity.add('session_lost', 'Connection to WhatsApp lost while the Server is still running', { level: 'warn' });
    } else if (next === 'crashed') {
      activity.add('process_crashed', detail || 'The Server stopped unexpectedly', { level: 'error' });
    }
    bus.emit('state', snapshot());
  }

  function computePhase(reachable, ready, hasQr) {
    if (stoppingByUser && child) return 'stopping';
    if (!reachable) {
      if (child) return 'starting';
      return state.phase === 'crashed' ? 'crashed' : 'stopped';
    }
    if (ready) return 'ready';
    if (hasQr) return 'waiting_qr';
    return state.phase === 'ready' || state.phase === 'disconnected' ? 'disconnected' : 'connecting';
  }

  async function pollOnce() {
    let reachable = false;
    let health = null;
    try {
      const res = await fetchT(ctx.baseUrl + '/health', 3000);
      const txt = await res.text();
      try { health = JSON.parse(txt); } catch { health = { raw: txt.slice(0, 300) }; }
      reachable = true;
    } catch { reachable = false; }

    if (!reachable) {
      failStreak++;
      if (failStreak < 2 && state.reachable) return;
    } else failStreak = 0;

    state.reachable = reachable;
    state.health = reachable ? stripQr(health) : null;

    const ready = !!(health && health.connected === true && (!health.session || health.session.ready === true));
    const rawQr = reachable && !ready ? findQrString(health) : null;

    if (rawQr) {
      if (rawQr !== lastRawQr) {
        lastRawQr = rawQr;
        const { url, note } = await qrToDataUrl(rawQr);
        state.qr = url; state.qrNote = note || null; state.qrVersion++; state.qrCount++; state.qrUpdatedAt = new Date().toISOString();
      }
    } else if (state.qr || lastRawQr) {
      lastRawQr = null; state.qr = null; state.qrNote = null; state.qrVersion++;
    }

    const phase = computePhase(reachable, ready, !!rawQr);
    if (phase !== state.phase) setPhase(phase); else bus.emit('state', snapshot());
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    const c = cfg();
    pollTimer = setTimeout(async () => {
      try { await pollOnce(); } catch { /* keep polling */ }
      schedulePoll();
    }, state.phase === 'stopped' ? Math.max(c.pollMs, 4000) : c.pollMs);
    if (pollTimer.unref) pollTimer.unref();
  }


  // async function testBrowserless() {
  //   try {
  //     const puppeteer = require('puppeteer-core');
  
  //     const token = process.env.BROWSERLESS_TOKEN;
  //     const host = process.env.BROWSERLESS_HOST || 'production-sfo.browserless.io';
  
  //     const browser = await puppeteer.connect({
  //       browserWSEndpoint:
  //         `wss://${host}?token=${encodeURIComponent(token)}`
  //     });
  
  //     console.log('[BROWSERLESS TEST] Connected:', await browser.version());
  
  //     await browser.disconnect();
  //   } catch (err) {
  //     console.error('[BROWSERLESS TEST FAILED]', err.message);
  //   }
  // }
  // testBrowserless();
  // ------------------------------------------------------------ public status ----
  function snapshot() {
    const c = cfg();
    return {
      phase: state.phase, managed: state.managed, pid: state.pid, startedAt: state.startedAt,
      reachable: state.reachable, hasQr: !!state.qr, qrNote: state.qrNote, qrVersion: state.qrVersion,
      qrCount: state.qrCount, qrUpdatedAt: state.qrUpdatedAt, lastError: state.lastError, restarts: state.restarts,
      health: state.health, sessionId: c.sessionId, baseUrl: c.baseUrl, workdir: c.workdir, autoRestart: c.autoRestart,
    };
  }
  const getQr = () => ({ qr: state.qr, version: state.qrVersion, updatedAt: state.qrUpdatedAt, note: state.qrNote });
  const getLogs = (limit = 300) => logBuffer.slice(-limit);

  // ----------------------------------------------------------------- actions ----
  function killTree(pid) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } }, 8000).unref();
    }
  }

  const winQuote = (a) => (/[\s&|<>^()"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

  async function start(by = 'system') {
    if (child) return { ok: false, error: `The Server is already running (pid ${child.pid}).` };

    const now = Date.now();
    if (now - lastStartAttemptAt < START_COOLDOWN_MS) {
      return { ok: false, error: 'Start throttled: wait 5 seconds between start attempts.' };
    }
    lastStartAttemptAt = now;

    const setup = ctx.setupStatus();
    if (!setup.ready) return { ok: false, error: 'Setup needed: ' + setup.missing.map((m) => m.label).join(', ') + '. Open the Settings tab.', needsSetup: true };
    if (!fs.existsSync(CONFIG_FILE)) return { ok: false, error: 'wa.config.mjs is missing from the project folder.' };

    const c = cfg();
    try {
      await fetchT(c.baseUrl + '/health', 1500);
      return { ok: false, error: `Something is already answering at ${c.baseUrl}/health (started outside the Dashboard). Stop it first, or just use it.` };
    } catch { /* nothing listening - good */ }

    fs.mkdirSync(c.workdir, { recursive: true });
    const args = resolveSpawnArgs(c);
    const env = childEnv(c);

    stoppingByUser = false;
    try {
      // if (process.platform === 'win32') {
      //   const line = [c.cmd, ...args].map(winQuote).join(' ');
      //   child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      //     cwd: c.workdir, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'pipe'],
      //   });
      // } else {
      //   child = spawn(c.cmd, args, { cwd: c.workdir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      // }

      console.log('[MANAGER] Config file:', c.configPath);
      console.log('[MANAGER] Config exists:', require('fs').existsSync(c.configPath));
      console.log('[MANAGER] Command:', c.cmd);
      console.log('[MANAGER] Arguments:', args);
      
      if (process.platform === 'win32') {
        const line = [c.cmd, ...args].map(winQuote).join(' ');
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
          cwd: c.workdir, env, windowsHide: true, windowsVerbatimArguments: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        child = spawn(c.cmd, args, {
          cwd: c.workdir, env, detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      
      // ADD DIAGNOSTIC HANDLERS HERE
      child.stdout.on('data', data => {
        console.log('[OPENWA STDOUT]', data.toString());
      });
      
      child.stderr.on('data', data => {
        console.error('[OPENWA STDERR]', data.toString());
      });
      
      child.on('error', err => {
        console.error('[OPENWA SPAWN ERROR]', err);
      });
      
      child.on('close', (code, signal) => {
        console.error('[OPENWA EXIT]', { code, signal });
      });
    } catch (e) {
      child = null;
      return { ok: false, error: 'Could not start the Server: ' + e.message };
    }

    const thisChild = child;
    Object.assign(state, { managed: true, pid: child.pid, startedAt: new Date().toISOString(), lastError: null, qr: null, phase: 'starting' });
    lastRawQr = null;
    lastErrLines = [];
    child.stdout.on('data', makeLineReader('out'));
    child.stderr.on('data', makeLineReader('err'));
    activity.add('process_start', `Server started (session "${c.sessionId}", pid ${child.pid})`, { by });
    pushLog('sys', `--- starting: ${c.cmd} ${args.join(' ')}   (work folder: ${c.workdir})`);

    child.on('error', (err) => { state.lastError = err.message; pushLog('sys', 'spawn error: ' + err.message); });
    child.on('exit', (code, signal) => {
      if (child !== thisChild) return;
      const expected = stoppingByUser;
      child = null;
      Object.assign(state, { pid: null, managed: false, startedAt: null, reachable: false });
      pushLog('sys', `--- process exited (code ${code}, signal ${signal})`);
      activity.add('process_exit', `Server exited (code ${code ?? '-'}, signal ${signal ?? '-'})`, { level: expected ? 'info' : 'error' });
      if (expected) {
        stoppingByUser = false;
        Object.assign(state, { phase: 'stopped', qr: null });
        lastRawQr = null; state.qrVersion++;
        bus.emit('state', snapshot());
      } else {
        const clue = lastErrLines.filter((l) => l.trim()).slice(-2).join(' / ');
        state.lastError = `Exited with code ${code ?? '-'}.` + (clue ? ` Last message: "${clue.slice(0, 300)}"` : ' See the Console tab.');
        state.phase = 'stopped';
        setPhase('crashed', `The Server stopped unexpectedly (code ${code ?? '-'})`);
        maybeAutoRestart();
      }
    });

    bus.emit('state', snapshot());
    return { ok: true, pid: child.pid };
  }

  function maybeAutoRestart() {
    if (!cfg().autoRestart || state.restarts >= 5) return;
    const delay = 3000 * Math.pow(2, state.restarts);
    state.restarts++;
    activity.add('auto_restart', `Auto-restart #${state.restarts} in ${Math.round(delay / 1000)}s`, { level: 'warn' });
    setTimeout(() => { if (!child) start('auto-restart'); }, delay).unref();
  }

  function stop(by = 'system') {
    return new Promise((resolve) => {
      if (!child) return resolve({ ok: false, error: state.reachable ? 'The Server was not started by this Dashboard, so it cannot be stopped from here.' : 'The Server is not running.' });
      const target = child;
      stoppingByUser = true;
      state.phase = 'stopping';
      bus.emit('state', snapshot());
      activity.add('process_stop', 'Stop requested', { by });
      target.once('exit', () => setTimeout(() => resolve({ ok: true }), 50));
      killTree(target.pid);
      setTimeout(() => resolve({ ok: !child, error: child ? 'The Server did not exit in time.' : undefined }), 12000).unref();
    });
  }

  async function restart(by = 'system') {
    if (child) { const r = await stop(by); if (!r.ok) return r; }
    return start(by);
  }

  async function resetSession(by = 'system', startAfter = true) {
    const c = cfg();
    if (child) { const r = await stop(by); if (!r.ok) return r; }
    else if (state.reachable) return { ok: false, error: 'The Server is running outside this Dashboard. Stop it first, then reset the login.' };

    const removed = [];
    for (const n of [`${c.sessionId}.data.json`, `_IGNORE_${c.sessionId}`]) {
      const p = path.resolve(c.workdir, n);
      if (!p.startsWith(c.workdir + path.sep)) continue;
      if (fs.existsSync(p)) {
        try { fs.rmSync(p, { recursive: true, force: true }); removed.push(n); } catch (e) { pushLog('sys', 'could not delete ' + n + ': ' + e.message); }
      }
    }
    activity.add('session_reset', removed.length ? `Login files removed (${removed.join(', ')}) - next start needs a QR scan` : 'Reset requested - no saved login files were found in the work folder', { by, level: 'warn' });
    if (startAfter) return { ...(await start(by)), removed };
    return { ok: true, removed };
  }

  function init() {
    schedulePoll();
    pollOnce().catch(() => {});
  }

  async function shutdown() {
    clearTimeout(pollTimer);
    if (child && cfg().stopOnExit) {
      activity.add('process_stop', 'Dashboard is shutting down - stopping the Server', { by: 'dashboard' });
      await stop('dashboard');
    }
  }

  return { bus, init, shutdown, start, stop, restart, resetSession, snapshot, getQr, getLogs, cfg };
};
