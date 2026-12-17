import e from "node:fs";
import t from "node:path";
import { fileURLToPath as o } from "node:url";

let here = t.dirname(o(import.meta.url));
try {
  for (let i of e.readFileSync(t.join(here, ".env"), "utf8").split(/\r?\n/)) {
    let r = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(i);
    !r || i.trim().startsWith("#") || void 0 !== process.env[r[1]] || (process.env[r[1]] = r[2].trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
} catch {}

let file = {};
try {
  file = JSON.parse(e.readFileSync(t.join(here, "config.json"), "utf8"));
} catch {}

let at = (e) => e.split(".").reduce((e, t) => (e && "object" == typeof e ? e[t] : void 0), file);
let pick = (e, t, o = "") => {
  let i = (process.env[e] ?? "").trim();
  if (i) return i;
  let r = at(t);
  return null == r || "" === r ? o : String(r);
};
let flag = (e, t, o) => ["true", "1", "yes", "on"].includes(pick(e, t, o).toLowerCase());

console.log('[WA CONFIG] 06 - Helper functions initialized');

let apiKey = (process.env.OPENWA_API_KEY ?? "").trim();
if (!apiKey) throw Error("OPENWA_API_KEY missing - start DigiCN WACP with start.bat (it creates it) or set it in .env");

let port = Number(pick("OPENWA_PORT", "server.port"));
if (!port) {
  try {
    port = Number(new URL(pick("OPENWA_URL", "server.url", "http://127.0.0.1:8080")).port) || 8080;
  } catch {
    port = 8080;
  }
}

let webhookEnabled = flag("WEBHOOK_ENABLED", "webhook.enabled", "true");
let webhookSecret = (process.env.WEBHOOK_SECRET ?? "").trim();
if (webhookEnabled && !webhookSecret) {
  throw Error("WEBHOOK_SECRET missing - start DigiCN WACP with start.bat (it creates it) or set it in .env");
}

let eventsText = pick("WEBHOOK_EVENTS", "webhook.events", "message.received, ack.changed, session.logout, session.state.changed");
let events = "all" === eventsText.toLowerCase() ? "all" : eventsText.split(",").map((e) => e.trim()).filter(Boolean);
let wh = pick("WEBHOOK_HOST", "webhook.host", "127.0.0.1");
let webhookHost = ["0.0.0.0", "::", "*", ""].includes(wh) ? "127.0.0.1" : wh;
let webhookUrl = pick("WEBHOOK_URL", "x", "") || `http://${webhookHost}:${pick("WEBHOOK_PORT", "webhook.port", "3001")}/webhook`;

let config = {
  sessionId: pick("OPENWA_SESSION_ID", "server.sessionId", "main"),
  host: pick("OPENWA_BIND_HOST", "server.bindHost", "127.0.0.1"),
  port,
  apiKey,
};

console.log('[WA CONFIG] 07 - Base config created');

let browserlessToken = (process.env.BROWSERLESS_TOKEN ?? "").trim();
let browserlessHost = pick("BROWSERLESS_HOST", "browserless.host", "production-sfo.browserless.io");

if (browserlessToken) {
  config.browserWSEndpoint =
    `wss://${browserlessHost}?token=${encodeURIComponent(browserlessToken)}`;
}

console.log('[WA CONFIG] 08 - Browserless configured:', {
  endpointPresent: !!config.browserWSEndpoint,
  host: browserlessHost,
});

import puppeteer from "puppeteer";

if (process.env.WA_BROWSER_WS_ENDPOINT) {
  puppeteer.launch = () =>
    puppeteer.connect({
      browserWSEndpoint: process.env.WA_BROWSER_WS_ENDPOINT,
    });
}

if (browserlessToken) {
  // OpenWA config property (also supplied to the Easy API through WA_BROWSER_WS_ENDPOINT).
  config.browserWSEndpoint =
    `wss://${browserlessHost}?token=${encodeURIComponent(browserlessToken)}`;
}

console.log('[WA CONFIG] 09 - Dashboard configuration completed');


console.log("OPENWA BROWSER CONFIG:", {
  browserWSEndpoint: !!config.browserWSEndpoint
});

if (flag("OPENWA_DASHBOARD", "server.builtinDashboard", "false")) {
  config.dashboard = !0;
  config.dashboardPort = Number(pick("OPENWA_DASHBOARD_PORT", "server.builtinDashboardPort", "3002"));
}

if (webhookEnabled) {
  config.plugins = ["@open-wa/integration-webhook"];
  config.pluginConfig = {
    webhook: {
      url: webhookUrl,
      events,
      headers: { "X-Webhook-Secret": webhookSecret },
    },
  };
}

let licenseKey = (process.env.WA_LICENSE_KEY ?? "").trim();
if (licenseKey) config.licenseKey = licenseKey;

console.log('[WA CONFIG] 10 - Final config ready');

export default config;
