'use strict';
/**
 * app.js - DigiCN WACP Dashboard (the website). It also starts and supervises the Server and the Webhook.
 *
 *   Browser  <->  Dashboard (this file)  --starts-->  Server (OpenWA, port 8080)
 *                      ^                                   |
 *                      |                                   v  events
 *                      +----------- Webhook (port 3001) <--+
 *
 * Secrets live in .env, all other settings in config.json (see config.js).
 * The API key and webhook secret never reach the browser.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const config = require('./config');
config.load();
const createdFiles = config.ensureFiles();
if (createdFiles.length) config.reload();
const generatedSecrets = config.ensureSecrets();

const sender = require('./send');
const manager = require('./manager');
const activity = require('./activity');
const syslog = require('./syslog');
const webhook = require('./webhook');
const chats = require('./chats');
const contacts = require('./contacts');
const phone = require('./phone');

const APP_NAME = 'DigiCN WACP';
const PANEL_HOST = config.get('PANEL_HOST');
const PANEL_PORT = config.num('PANEL_PORT');
const PUBLIC_DIR = path.join(__dirname, 'public');
const pending = { server: false, dashboard: false };
const bootedAt = new Date().toISOString();

if (!config.isLoopback(PANEL_HOST) && !config.get('PANEL_PASSWORD')) {
  console.error(
    `\n${APP_NAME}: refusing to listen on ${PANEL_HOST} without a password.\n` +
    'Set PANEL_PASSWORD in .env (the Dashboard can start/stop the Server and send WhatsApp messages),\n' +
    'or set "host": "127.0.0.1" under "dashboard" in config.json for this-computer-only access.\n'
  );
  process.exit(1);
}

// ------------------------------------------------------------------ helpers ----
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      if (!parts.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const safeEqual = (a, b) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());

function authorized(req) {
  const password = config.get('PANEL_PASSWORD'); // read per request: a changed password applies immediately
  if (!password) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [user, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return safeEqual(user, config.get('PANEL_USER')) && safeEqual(rest.join(':'), password);
}
const actor = (req) => req.socket.remoteAddress || 'unknown';

// ------------------------------------------------------------- shared state ----
function fullState() {
  return {
    app: APP_NAME,
    server: manager.snapshot(),
    webhook: webhook.status(),
    dashboard: { host: PANEL_HOST, port: PANEL_PORT, auth: !!config.get('PANEL_PASSWORD'), startedAt: bootedAt },
    setup: config.setupStatus(),
    number: phone.options(),
    logs: { retentionDays: config.num('LOG_RETENTION_DAYS') },
    pending: { ...pending },
  };
}

// -------------------------------------------------------------------- SSE ----
const clients = new Set();
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => { for (const r of clients) sse(r, event, data); };
const pushState = () => broadcast('state', fullState());

manager.bus.on('state', (s) => { if (s.phase === 'starting') pending.server = false; pushState(); });
manager.bus.on('log', (l) => broadcast('log', l));
webhook.bus.on('status', pushState);
webhook.bus.on('event', (e) => broadcast('webhook_event', e));
activity.onEntry((e) => broadcast('activity', e));
syslog.onEntry((e) => broadcast('syslog', e));
chats.bus.on('message', (m) => broadcast('message', { direction: m.direction, chatId: m.chatId, id: m.id }));
chats.bus.on('update', (m) => broadcast('message_update', { chatId: m.chatId, id: m.id }));

function handleStream(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  sse(res, 'state', fullState());
  clients.add(res);
  const hb = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(hb); clients.delete(res); });
}

// ----------------------------------------------------------------- chat view ----
function displayName(chatId, label) {
  const c = contacts.get(chatId);
  return c.name || c.pushName || label;
}

/** left-hand contact list (like WhatsApp Web) */
function chatList() {
  const o = phone.options();
  const by = new Map();
  for (const m of chats.list()) {
    if (!m.chatId) continue;
    let c = by.get(m.chatId);
    if (!c) { c = { chatId: m.chatId, count: 0, unread: 0, lastReadTs: contacts.get(m.chatId).lastRead || '' }; by.set(m.chatId, c); }
    c.count++;
    if (m.direction === 'in' && m.timestamp > c.lastReadTs) c.unread++;
    c.last = m;
  }
  return [...by.values()].map((c) => {
    const ct = phone.contactOf(c.chatId, o);
    const m = c.last;
    return {
      chatId: c.chatId, key: ct.key, label: ct.label, name: displayName(c.chatId, ct.label), customName: contacts.get(c.chatId).name || '',
      canReply: ct.canReply, isGroup: ct.group, count: c.count, unread: c.unread,
      last: { text: (m.message || '').slice(0, 90), ts: m.timestamp, direction: m.direction, ack: m.ack, failed: m.direction === 'out' && m.ack === -1 },
    };
  }).sort((a, b) => (a.last.ts < b.last.ts ? 1 : -1));
}

function chatDetail(chatId) {
  const ct = phone.contactOf(chatId);
  return {
    chatId, label: ct.label, key: ct.key, name: displayName(chatId, ct.label), customName: contacts.get(chatId).name || '',
    canReply: ct.canReply, isGroup: ct.group, messages: chats.forChat(chatId, 400),
  };
}

// ------------------------------------------------------------------ routes ----
async function applySettingsChange(result, by) {
  const notes = [];
  const keys = result.changedKeys;
  if (!keys.length) return notes;
  activity.add('settings_changed', `Settings changed: ${keys.join(', ')}`, { by });

  if (result.restart.webhook) {
    if (config.bool('WEBHOOK_ENABLED')) {
      const r = await webhook.restart(by);
      notes.push(r.ok ? 'Webhook restarted with the new settings.' : 'Webhook could not start: ' + r.error);
    } else { await webhook.stop(by); notes.push('Webhook stopped (turned off).'); }
  }
  if (result.restart.server && (manager.snapshot().managed || manager.snapshot().reachable)) {
    pending.server = true;
    notes.push('Restart the Server to apply the new settings.');
  }
  if (result.restart.dashboard) { pending.dashboard = true; notes.push('Close and start the Dashboard again to use the new address/port.'); }
  if (keys.includes('PANEL_PASSWORD') || keys.includes('PANEL_USER')) notes.push('Dashboard login changed - your browser will ask you to sign in again.');
  if (keys.some((k) => /RETENTION|HISTORY_DAYS/.test(k))) { pruneAll(); }
  return notes;
}

async function api(req, res, url) {
  const { pathname } = url;
  const method = req.method;
  const who = actor(req);
  const is = (m, p) => method === m && pathname === p;
  const q = (k) => url.searchParams.get(k) || '';

  if (is('GET', '/api/state') || is('GET', '/api/status')) return sendJson(res, 200, fullState());
  if (is('GET', '/api/stream')) return handleStream(req, res);
  if (is('GET', '/api/qr')) return sendJson(res, 200, manager.getQr());
  if (is('GET', '/api/logs')) return sendJson(res, 200, { lines: manager.getLogs(Number(q('limit')) || 300) });

  // ---- Server
  if (is('POST', '/api/start')) return sendJson(res, 200, await manager.start(who));
  if (is('POST', '/api/stop')) return sendJson(res, 200, await manager.stop(who));
  if (is('POST', '/api/restart')) return sendJson(res, 200, await manager.restart(who));
  if (is('POST', '/api/reset-session')) {
    const body = await readBody(req);
    return sendJson(res, 200, await manager.resetSession(who, body.startAfter !== false));
  }

  // ---- Webhook
  if (is('GET', '/api/webhook')) return sendJson(res, 200, webhook.status());
  if (is('GET', '/api/webhook/events')) return sendJson(res, 200, { events: webhook.listEvents({ limit: Number(q('limit')) || 100, event: q('event') || undefined }) });
  if (is('DELETE', '/api/webhook/events')) { webhook.clearEvents(); activity.add('action', 'Webhook event history cleared', { by: who }); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/webhook/restart')) return sendJson(res, 200, await webhook.restart(who));
  if (is('POST', '/api/webhook/stop')) { await webhook.stop(who); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/webhook/start')) return sendJson(res, 200, await webhook.start(who));
  if (is('POST', '/api/webhook/test')) return sendJson(res, 200, await webhook.selfTest());

  // ---- Settings
  if (is('GET', '/api/settings')) return sendJson(res, 200, config.publicSettings());
  if (is('POST', '/api/settings')) {
    const body = await readBody(req);
    const result = config.update(body.changes);
    if (!result.ok) return sendJson(res, 400, result);
    const notes = await applySettingsChange(result, who);
    pushState();
    return sendJson(res, 200, { ok: true, changedKeys: result.changedKeys, restart: result.restart, notes, settings: config.publicSettings() });
  }

  // ---- App log + System log
  if (is('GET', '/api/activity')) return sendJson(res, 200, { entries: activity.list({ limit: Number(q('limit')) || 200, type: q('type') || undefined }) });
  if (is('DELETE', '/api/activity')) { activity.clear(who); return sendJson(res, 200, { ok: true }); }
  if (is('GET', '/api/syslog')) {
    return sendJson(res, 200, { entries: syslog.list({ limit: Number(q('limit')) || 300, source: q('source') || undefined, level: q('level') || undefined, q: q('q') }), retentionDays: config.num('LOG_RETENTION_DAYS') });
  }
  if (is('DELETE', '/api/syslog')) { syslog.clear(); syslog.add({ source: 'system', type: 'log_cleared', message: 'System log cleared by ' + who }); return sendJson(res, 200, { ok: true }); }

  // ---- Chat
  if (is('GET', '/api/number')) return sendJson(res, 200, phone.preview(q('to')));
  if (is('GET', '/api/chats')) return sendJson(res, 200, { chats: chatList(), number: phone.options() });
  if (is('GET', '/api/chat')) { const id = q('chatId'); return id ? sendJson(res, 200, chatDetail(id)) : sendJson(res, 400, { error: 'chatId is required' }); }
  if (is('POST', '/api/chat/read')) { const b = await readBody(req); if (b.chatId) contacts.markRead(String(b.chatId)); return sendJson(res, 200, { ok: true }); }
  if (is('POST', '/api/contacts')) {
    const b = await readBody(req);
    if (!b.chatId || !/^[\w.-]+@(c|g)\.us$/.test(String(b.chatId))) return sendJson(res, 400, { error: 'Invalid chat' });
    contacts.setName(String(b.chatId), b.name);
    return sendJson(res, 200, { ok: true });
  }
  if (is('POST', '/api/send')) {
    const { to, message } = await readBody(req);
    const phase = manager.snapshot().phase;
    if (phase !== 'ready') return sendJson(res, 409, { ok: false, error: `WhatsApp is not ready (status: ${phase}). Start the Server and scan the QR code first.` });
    const result = await sender.sendMessage({ to, message });
    if (result.chatId) chats.addOutgoing(result); // failed sends with a valid number stay visible in that chat
    activity.add('send', `${result.ok ? 'Sent' : 'Failed'} message to ${result.chatId || result.to}${result.ok ? '' : ': ' + result.error}`, { level: result.ok ? 'info' : 'error', by: who });
    return sendJson(res, result.ok ? 200 : 502, { ...result, chatId: result.chatId });
  }
  if (is('DELETE', '/api/chats')) { chats.clear(); activity.add('action', 'Chat history cleared', { by: who }); return sendJson(res, 200, { ok: true }); }

  return sendJson(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  let file;
  try { file = path.resolve(PUBLIC_DIR, '.' + decodeURIComponent(rel)); } catch { res.writeHead(400); return res.end('Bad request'); }
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': `Basic realm="${APP_NAME} Dashboard", charset="UTF-8"` });
      return res.end('Authentication required');
    }
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

    if (req.method !== 'GET' && req.method !== 'HEAD') { // block cross-site requests that change state
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try { ok = new URL(origin).host === req.headers.host; } catch { /* bad origin */ }
        if (!ok) return sendJson(res, 403, { error: 'Cross-origin request blocked' });
      }
    }

    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    res.writeHead(405); res.end();
  } catch (err) {
    if (res.headersSent) return res.end();
    sendJson(res, err.status || 500, { error: err.message || 'Server error' });
  }
});

function openBrowser(url) {
  try {
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch { /* best effort */ }
}

function pruneAll() {
  try { activity.prune(); webhook.prune(); syslog.prune(); chats.prune(); } catch (e) { console.error('Log clean-up failed: ' + e.message); }
}

server.listen(PANEL_PORT, PANEL_HOST, async () => {
  const shown = `http://${['0.0.0.0', '::'].includes(PANEL_HOST) ? 'localhost' : PANEL_HOST}:${PANEL_PORT}`;
  const line = (a, b) => console.log(`  ${a.padEnd(10)} ${b}`);
  console.log(`\n${APP_NAME}`);
  line('Dashboard', shown);
  line('Server', `${config.openwaBaseUrl()}  (session "${config.get('OPENWA_SESSION_ID')}")`);
  line('Webhook', `${webhook.status().listenUrl}  (${config.bool('WEBHOOK_ENABLED') ? 'on' : 'off'})`);
  line('Login', config.get('PANEL_PASSWORD') ? `user "${config.get('PANEL_USER')}" + password` : 'none (this computer only)');
  line('Logs', `System log kept ${config.num('LOG_RETENTION_DAYS')} days`);
  if (createdFiles.length) console.log(`\n  First run: created ${createdFiles.join(' and ')}.`);
  if (generatedSecrets.length) console.log(`  Generated secure keys in .env: ${generatedSecrets.join(', ')} (change them any time in Settings).`);

  const setup = config.setupStatus();
  if (!setup.ready) console.log(`\n  Setup needed: ${setup.missing.map((m) => m.label).join(', ')} - open the Dashboard, go to Settings.`);

  syslog.start();
  pruneAll();
  setInterval(pruneAll, 3600 * 1000).unref();
  manager.init();
  activity.add('panel_start', `${APP_NAME} Dashboard started on ${PANEL_HOST}:${PANEL_PORT}`);
  if (createdFiles.length || generatedSecrets.length) {
    activity.add('settings_changed', `First run: created ${createdFiles.join(', ') || 'nothing'}; generated keys: ${generatedSecrets.join(', ') || 'none'}`, { by: 'setup' });
  }

  if (config.bool('WEBHOOK_ENABLED') && setup.ready) {
    const r = await webhook.start('dashboard');
    if (!r.ok) console.log('  Webhook: ' + r.error);
  }
  if (config.bool('OPENWA_AUTOSTART') && setup.ready) {
    const r = await manager.start('autostart');
    console.log(r.ok ? '\n  Starting the Server (first start can take a minute)...' : '\n  Server: ' + r.error);
  }
  if (process.env.DIGICN_OPEN_BROWSER === '1') openBrowser(shown);
});

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE'
    ? `\nPort ${PANEL_PORT} is already in use (is DigiCN WACP already running?). Change "dashboard.port" in config.json or close the other program.`
    : err.message);
  process.exit(1);
});

let closing = false;
async function bye() {
  if (closing) return;
  closing = true;
  console.log('\nShutting down...');
  await webhook.stop('dashboard');
  await manager.shutdown();
  chats.flush();
  contacts.flush();
  process.exit(0);
}
process.on('SIGINT', bye);
process.on('SIGTERM', bye);
