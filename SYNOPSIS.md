# DigiCN WACP: Synopsis (v1.6.0)

Local Node.js app (no required npm deps) that runs and supervises an **OpenWA / wa-automate Easy API** server,
receives its **webhooks**, and serves a responsive **Dashboard** website. Start with `start.bat` (or `start.ps1`, or `node app.js`).

## Three parts, one process (`app.js`)
| Part | Default | Code |
|---|---|---|
| Dashboard (website + REST + SSE) | http://127.0.0.1:3000 | `app.js`, `public/index.html` |
| Webhook receiver | http://127.0.0.1:3001/webhook | `webhook.js` |
| Server (OpenWA, child process) | http://127.0.0.1:8080 | `manager.js`, `wa.config.mjs` |

OpenWA's built-in dashboard is OFF by default (would use port 3002). Ports are validated for clashes in Settings.

## Config split
- **`.env` = secrets ONLY**: `OPENWA_API_KEY`, `WEBHOOK_SECRET`, `PANEL_PASSWORD`. Auto-created and auto-generated on first run. Never shipped. Never sent to the browser. Other keys in it are ignored.
- **`config.json` = everything else** (groups: server, webhook, dashboard, numbers, logs, advanced). Created with defaults on first run.
- Single source of truth: `config.js` `FIELDS` list (key, json path, label, type, default, validation, what restarts). Add a setting = add one entry; Settings page builds itself.
- Settings page → `POST /api/settings` → writes `.env`/`config.json` atomically (`.bak` kept). `DIGICN_<KEY>` env vars override non-secrets (tests only).

## Numbers (v1.3): how the code is organised
- A **number** = one WhatsApp number = one OpenWA process + one webhook listener + its own data. `number.js` builds that bundle (`ctx`) from factories: `activity.js`, `chats.js`, `contacts.js`, `media.js`, `send.js`, `manager.js`, `webhook.js` are each `module.exports = function create(ctx)`.
- `platform.js` keeps `data/platform.json` (businesses -> numbers) and the live bundles. First start after upgrading: the old single number becomes number `main` of business `default`; its files move into `data/sessions/main/` (nothing deleted).
- `main` uses Settings/.env values exactly as before (live getters). Other numbers get their own ports (OpenWA port+1.., webhook port+1..), session id = number id, workdir `data/sessions/<id>/openwa`, and keys derived by HMAC from the master `OPENWA_API_KEY` (nothing extra stored).
- Webhook: **one listener per number** on its own loopback port (simple and isolated), not one shared `/webhook/<id>` route as sketched in ROADMAP.
- API: every route that works on a number takes `?number=<id>` (default `main`). `GET/POST/DELETE /api/numbers`, `POST /api/numbers/rename`. SSE events carry `number`; the System log is shared but tagged and filtered by number.
- Shared for now (Settings page): webhook enabled/host/events, retention, International mode. Per-number overrides can come later.
- Removing a number stops it and renames its folder to `data/sessions/_removed-<id>-<time>`.

## Files
- `app.js` orchestrator, HTTP routes, SSE, auth (Basic, read per request), shutdown
- `config.js` settings; `manager.js` Server supervisor (phases: stopped/starting/connecting/waiting_qr/ready/disconnected/crashed/stopping)
- `send.js` (per number) has a FIFO **send queue**: sends go out one at a time, at least `SEND_GAP_MS` (default 1500) after the previous real call; at most `SEND_QUEUE_MAX` (default 100) waiting, else `QUEUE_FULL` (HTTP 429). Callers still just `await` their result (`result.queuedMs` = time waited); state exposes `queue {waiting,gapMs,max,sent}`. In-memory only (a restart drops waiting sends; their callers get no reply). Also calls Server `POST /api/messages/sendText` (header `X-API-Key`), `/health` check; never throws
- `webhook.js` secret check → size limit → store → 204; dedupe; handles `message.received`, `message.any`, `ack.changed`, `session.*`
- `media.js` pictures: JPEG/PNG/WebP/GIF by magic bytes, 8 MB max, files named by hash in `data/sessions/<id>/media/` (served only via authenticated `GET /api/media/<file>`, nosniff + sandbox CSP), `redact()` keeps picture bytes out of every log. `send.js` also has `sendImage` (`POST /api/messages/sendImage {to,file,filename,options:{caption}}`) and `decryptMedia` (`POST /api/media/decrypt {message}`); `webhook.js` fetches incoming pictures one at a time, falling back to the small preview.
- `phone.js` number rules; `chats.js` chat store + ticks; `contacts.js` names/unread
- `jsonlog.js`, `syslog.js`, `activity.js` log storage and retention
- `platform.js` businesses/numbers registry + API keys + outbound webhook registrations (`data/platform.json`); `outbound.js` signs and delivers outbound webhook events, with retry
- `tests/` `phone.test.js` (unit), `e2e.js` (121 checks incl. two numbers running side by side, the public API and outbound webhooks, with `fake-openwa.js`). Run: `npm test`

## Public API & outbound webhooks (v1.5, `platform.js` + `outbound.js`)
- **API keys**: a number can have several. `POST /api/numbers/keys {id,label}` creates one (raw value `wacp_<48 hex>` returned ONCE, only its sha256 stored); `GET` lists metadata only; `DELETE ?id=&keyId=` revokes. Looked up by an in-memory hash index (`platform.findByApiKey`), rebuilt on load/add/revoke.
- **Public API, `/v1/...`**: its own auth (header `X-Api-Key`), no Dashboard password, no CSRF origin check (meant for server-to-server calls) - carved out in `app.js`'s `server` listener before the Basic-auth gate. `GET /v1/me` (which number, key label, Server status), `POST /v1/messages/send` (same body as the Dashboard's `/api/send`: `{to,message}` or `{to,image:{dataUrl,filename},message:caption}`), both routed through the shared `sendOne(n,b,who)` helper so the key goes through the SAME per-number send queue, validation and chat storage as a Dashboard send.
- **Outbound webhooks**: a number registers a URL (`POST /api/numbers/outbound {id,url,label,events}`) for `message.received` and/or `ack.changed`; each registration gets its own secret (shown once). `app.js`'s `dispatchOutbound(n,event,payload)` is called from the same `chats.bus` listeners that feed the Dashboard's SSE, so this is on the existing live-event path, not a poll. `outbound.js` POSTs `{event,number,payload,timestamp}`, signed `X-DigiCN-Signature: sha256=<hmac-sha256 of the raw body, key=hook secret>`, retrying up to 4 times with backoff (2s/10s/30s/60s) on failure; in memory only (a restart drops anything still retrying). `platform.outboundNote` records the last delivery's ok/failed + time, shown in the Dashboard.
- **Dashboard UI**: the number dialog's "API" button opens a panel per number to create/revoke keys and add/remove webhooks (`public/index.html`, `#dlgApi`).
- **Correlating an ack back to your own send** (fixed after building a demo client against it): both outbound events carry `id` (DigiCN's own internal id) AND `messageId` (the WhatsApp message id, the exact value `/v1/messages/send` returned to the caller). A webhook consumer matching `ack.changed` to their own sent message must key off `messageId`, not `id` - `id` is only useful for `message.received` (an incoming message has no other id the caller has ever seen).
- Not yet done: no per-key scoping (a key can do everything `/v1` offers for its number), no outbound retry persistence, no delivery history beyond "last".

## Fixes found in real multi-number testing (v1.6)
- **Number selection is now per browser tab, not global.** It used to live only in `localStorage`, which is shared by every tab/window of one browser; switching numbers in one tab could silently flip every other open tab the next time it reloaded, which looked like "messages from number A also show up for number B". The current number is now written into that tab's own URL (`?number=<id>`) the moment it is resolved, and the URL wins over `localStorage` on load. `localStorage` still supplies the default for a brand-new tab that has no `?number=` of its own. Covered by a Playwright check (two tabs, one switches, the other is unaffected after reload); not yet an automated e2e test.
- **Crash messages now show the Server's own last words.** On a crash, `manager.js` used to report only "Exited with code N - see the Console tab". It now also folds in the last couple of non-empty lines the Server itself printed to its error stream, directly in the Dashboard's error banner, so whatever the real cause was (a port conflict, a licence rejection, anything else) is visible without digging through the Console tab.
- **Per-number Server licence key.** Investigating a real user's "need licence to send msg" error turned up that open-wa (the Server) ties some features - and per its own docs, on some plans possibly sending itself - to a licence bought per WhatsApp number from https://openwa.page.link/key (`licenseKey` config field / `WA_LICENSE_KEY` env in open-wa's own docs). The number dialog now has a "Licence" button per number to save/clear one (`POST/GET /api/numbers/license`, stored in `platform.json`, never echoed back to the browser once saved, same caution as the OpenWA API key). **Not verified**: open-wa's exact error wording and exactly which calls require a licence were not confirmed against a real account; I could not reproduce the reported error without one. If it recurs, the crash-message fix above should now show the real text - please pass that along.
- **Process cleanup was already correct** (Windows `taskkill /T /F`, POSIX process-group kill) and a start always checks `GET /health` first and refuses to double-bind a port; I did not find a bug there. A stray process from a run that was killed outside the Dashboard (not via Stop/shutdown) can still hold a port until that process itself is ended - the clearer crash message is the mitigation, since we cannot discover or kill a process we did not spawn.
- **Architecture note:** I considered splitting multi-business support into separate copies of the app (one process/port set per business) instead of many numbers inside one process. I kept the current design - the port and licence issues above are not caused by sharing one process, and would recur per-business under separate copies too (each OpenWA session still needs its own port and, per open-wa, potentially its own licence), while losing the single Dashboard, shared send queue and webhook code this design already gives you.

## Fixes found while setting up a real client site (v1.6.1)
- **Dashboard send mislabeled as "sent from the phone".** With `message.any` turned on, the Webhook's own echo of every message you send (fromMe) can race ahead of the Server API's own HTTP response and get stored first as a phone-sent message. `chats.js`'s `addOutgoing()` now detects this (same WhatsApp message id, `source:'phone'`) and corrects that record in place instead of adding a second, mislabeled one. Covered by `tests/chats.test.js`.
- **Picture viewer had no visible close button**, only Esc. Added an explicit ✕ button (`#viewClose`) on the enlarged-picture dialog.
- **Webhook page could show a picture's raw base64 preview.** The System log already redacted picture data in its own messages; the Webhook page's own event list (`/api/webhook/events`) stored the untouched payload. Both now go through the same redaction before being stored, so a picture always shows as "<N characters, picture data>" there too. Covered by an e2e assertion.
- **The outbound-webhook secret was never actually shown anywhere in the UI** - the "Add webhook" toast claimed it had been shown once, but no screen ever rendered it; the only way to find it was inspecting the raw network response. Fixed: both a freshly created API key and a freshly created/existing webhook's secret now appear in a copyable box with a one-click **Copy** button in the API & Webhooks dialog.

## Number rules (`phone.js`)
- International mode **OFF** (default, India): type 10 digits `9876543210` (spaces, `+91`, `91`, `0` prefixes also accepted); must match `[6-9]xxxxxxxxx`. Foreign `+` numbers rejected with a hint.
- International mode **ON**: type the full number with country code (8-15 digits; `+`/`00` stripped).
- Chat id = `<digits>@c.us`. Setting `DEFAULT_COUNTRY_CODE` (91).

## Chat and ticks
Sidebar: Dashboard, Chat, Webhook, App log, System log, Terminal, Settings. Chat is WhatsApp-Web style.
Ack from webhook `ack.changed` (`payload.ack={id,ack}`): 1 sent = one grey tick, 2 delivered = two grey, 3 read / 4 played = two blue, -1 failed.
Acks never go backwards; early acks buffered 120 s. Message id match uses the last `_` segment.
Needs `ack.changed` in webhook events; add `message.any` to also show messages typed on the phone.
The ⓘ on a bubble (and the 🔍 toggle) shows the API/Webhook trail for that message.
Chat header buttons: ⬇ download log (JSON: every message + API request/response + trail; can be loaded back), 📄 download as text (with ticks), ⬆ load a log file into the open chat (duplicates skipped), 🗑 clear this chat only. Routes: `GET /api/chat/export?chatId=&format=json|txt`, `POST /api/chat/import {data, chatId?}`, `POST /api/chat/clear {chatId}`.

## Data (`data/`)
`platform.json`, `system-log.jsonl` (shared, 7 days, `LOG_RETENTION_DAYS`); per number in `sessions/<id>/`: `chats.json`, `contacts.json`, `activity.jsonl` (App log, 30 days), `webhook-events.jsonl`, `media/`. Pruned hourly and on settings change.
`CHAT_HISTORY_DAYS=0` keeps chats forever. Full API bodies logged if `LOG_API_BODIES`.

## Dashboard routes
`/api/state` `/api/stream`(SSE) `/api/qr` `/api/logs` · `/api/start|stop|restart|reset-session` · `/api/webhook[/events|/restart|/stop|/start|/test]` ·
`/api/settings` · `/api/activity` · `/api/syslog` · `/api/number` `/api/chats` `/api/chat` `/api/chat/read` `/api/contacts` `/api/send`

## Security
API key lives only in `.env` and the Node process. The browser never sees it. Webhook needs `X-Webhook-Secret`. Dashboard needs a password if it listens beyond this computer. Origin check on writes.

## Theme
Light by default, blue accent (`--accent`). Optional dark via the sidebar toggle (stored in the browser). Green only for status/"connected" and the WhatsApp-style outgoing bubble (`--wa-out`). Everything is in `public/index.html` (CSS variables at top).

## Known limits / to verify on a real setup
Pictures: the exact OpenWA field names (`options.caption` for sendImage, `{message}` for media/decrypt) were not verifiable here. If sending or receiving a picture fails, read the System log entry (`send.request` / `media.decrypt`) for the Server's answer and adjust `send.js`. Windows launch via `cmd.exe` and the real OpenWA QR field in `/health` and real `ack.changed` ids were not testable here. If ticks stay at one, check Webhook page for incoming `ack.changed`.

## Roadmap (agreed direction, built step by step)
See ROADMAP.md. Done: v1.0 single number, v1.1 chat log tools + clean-up, v1.2 pictures, v1.3 multi-number core (businesses own numbers). v1.4 per-number send queue. Next: public API with API keys and outbound webhooks (step 5).
