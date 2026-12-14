# DigiCN WACP: roadmap (agreed direction)

We build in small steps. Each step ships working and tested; nothing here is built until its step starts.

| Step | What | Status |
|---|---|---|
| 1 | Chat log download / load / clear one chat; remove unused code | **done (v1.1)** |
| 2 | Images: send and receive in Chat (OpenWA media field names still to verify on a real Server) | **done (v1.2)** |
| 3 | Multi-business core: businesses (tenants) own WhatsApp numbers; data split per number | **done (v1.3)**: numbers + data split + switcher; one webhook port per number; business list is in `platform.json`, managed screens come in step 6 |
| 4 | Send queue per number (pending, processing, completed, failed) with rate limit | **done (v1.4)**: FIFO queue per number, gap + cap in Settings, queue count on Dashboard; in memory only |
| 5 | Public API with API keys + outbound webhooks to each business | **done (v1.5)**: API keys per number, `/v1/messages/send`, outbound webhooks with HMAC signing + retry, managed from the Dashboard's number dialog |
| 6 | Logins per business, admin screen, plan limits, suspension | planned |

## Target architecture (steps 3-6)
One OpenWA process serves ONE WhatsApp number, so "many businesses on one server" means one OpenWA process per number, all managed by one core.

```
Business systems (API key)     Business staff (login)     Platform admin
        │ POST /v1/messages          │ Dashboard                 │ all businesses
        ▼                            ▼                           ▼
┌───────────────────── DigiCN WACP core (one Node process) ─────────────────────┐
│ Auth (API key / login / admin) → business + number ownership check            │
│ Queue per number: pending → processing → completed / failed, rate limited     │
│ Webhook receiver /webhook/<number> (own secret) → routes to the right business│
│ Forwarder: signed events to each business's own webhook URL                   │
│ Supervisor: one OpenWA process per number, loopback only                      │
└────────┬─────────────────────┬─────────────────────┬──────────────────────────┘
   OpenWA :8080          OpenWA :8081          OpenWA :8082
   business A / no.1     business A / no.2     business B / no.1
```
- **Shared:** core, queue worker, webhook receiver, supervisor, platform admin, System log, master key in `.env`.
- **Per business:** users, API keys, plan limits, outbound webhook URL, its numbers.
- **Per number:** OpenWA process + port, login files, chats, contacts, queue, App log. Nothing shared between businesses.
- Per-number OpenWA keys and webhook secrets are derived from the master key (HMAC), never stored.
- Data layout: `data/platform.json` + `data/sessions/<number>/…`. Records already carry the number id so today's files migrate cleanly.
- A working but untested draft of steps 3-6 exists from the design stage; it is NOT part of this release and will be re-introduced step by step.
