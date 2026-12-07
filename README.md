# Kost Tracker

A web app for Indonesian kost (boarding-house) owners:

- **Multi-kost**: one owner can run several kost locations — e.g. one in
  Jakarta and one in Padang — each with its own rooms, tenants, and payments,
  all monitored from one dashboard
- Manage rooms (kamar) and tenants (penyewa) per kost, with a color-coded
  room map (paid = green, due soon = amber, overdue = red, empty = gray)
- Dashboard with greeting, stat cards (total kosts, rooms, occupancy %,
  rent collected this month, overdue count), and per-kost cards with city
  badges and accent colors
- **Automatic monthly billing**: a payment row is generated for every active
  tenant each month (amount = room price, due date = tenant's `due_day`)
- **Automatic WhatsApp notifications to the owner**: when a tenant's payment
  reaches the owner's chosen reminder day — H-3, H-1, H0, H+1, H+3, or a
  custom offset, set per owner on the Pengaturan page — the app messages the
  owner naming the tenant, kost, room, due date, and amount. Sent via a
  self-hosted **WAHA** server or **Fonnte** (env `WA_PROVIDER`); with no
  provider configured it runs in dry-run mode and only logs the messages
  (table `notifications_log`, never notified twice for the same payment)
- **Automatic WhatsApp reminders to tenants (v3)**: tenants are messaged
  directly on the owner's chosen tenant offsets (default H-3 and H-1,
  editable on the Pengaturan page, can be switched off per owner). The
  friendly Indonesian message greets the tenant by name and includes the
  kost + room, amount, due date, and the owner's free-text payment
  instructions (`payment_info`, e.g. "Transfer BCA 1234567890 a.n. Budi")
  when set. Tenants without a valid WhatsApp number are skipped and logged;
  paid payments and inactive tenants are never reminded
- **Automatic receipts / kwitansi (v3)**: when a payment is marked paid, the
  tenant automatically receives a WhatsApp receipt (receipt number
  `KW-<period>-<payment id>`, kost, room, tenant, period, amount, payment
  date, status LUNAS) — exactly once per payment, even if it is un-marked
  and re-marked. The same receipt is available as a printable page at
  `/payments/:id/receipt` (owner login required), linked from the payments
  list for every paid payment
- One-tap WhatsApp reminder to the tenant (wa.me link with a polite,
  prefilled Indonesian message), mark-as-paid, full payment history
- Multi-owner: every owner logs in with their WhatsApp number + password and
  only sees their own kosts, rooms, tenants, and payments (all rows carry
  `owner_id`)
- An admin account (from env vars) creates owner accounts and sees all owners

The UI is server-rendered HTML in Bahasa Indonesia, mobile-first, with zero
npm dependencies (Node built-ins only). Data lives in a Turso (libSQL)
database, accessed over its HTTPS pipeline API. The schema migrates itself
idempotently on startup (v1 databases are upgraded in place; owners whose
rooms predate kosts get a default "Kost Utama" and their rooms are moved
into it, so nothing is ever orphaned). The v3 migration adds the tenant
reminder settings to `owners` and rebuilds `notifications_log` once to add
`recipient` ('owner' | 'tenant') and `kind` ('reminder' | 'receipt') with
uniqueness on `(payment_id, offset_days, recipient, kind)` — all existing
rows are preserved and marked as owner reminders.

## Run locally

```bash
export PORT=3000
export TURSO_DATABASE_URL="https://<db>-<org>.turso.io"
export TURSO_AUTH_TOKEN="<per-database token>"
export ADMIN_WHATSAPP="628xxxxxxxxxx"
export ADMIN_PASSWORD="<admin password>"
export SESSION_SECRET="<random string>"
node server.js
# then open http://localhost:3000/login
```

See `.env.example` for the full list (including the optional WhatsApp
gateway settings `WA_PROVIDER` / `WAHA_*` / `FONNTE_TOKEN` and the optional
`CRON_SECRET` for `POST /internal/run-checks`). `GET /health` returns
`{"ok":true}`.

A daily in-process check (at startup, then hourly) generates the current
month's payments and sends due-date notifications; an external scheduler
can also trigger it via `POST /internal/run-checks` with the
`x-cron-secret` header when `CRON_SECRET` is set.

## Tests

```bash
node tests/run-all.js
```

Six suites (140 checks) run the real app against a fake Turso pipeline
server backed by in-process SQLite plus a fake recording WAHA server:
tenant reminders (offsets, dedupe, toggle, invalid numbers, inactive
tenants, paid payments), receipts (exactly-once, un-pay + re-pay, the
printable page), dry-run logging, the v1→v3 and v2→v3 migrations
(including a fixture with the production data shape), owner alerts, the
January rollover, render checks for the v3.1 design system and the
v3.2 photographic backgrounds, the v3.3 funnel (landing contract,
staged-contact form validation, honeypot, dedupe by number and by
email, rate limit, admin approve/reject incl. the email-only flow, and
login with the WhatsApped generated password), and the v3.3.1 security
patch (Secure cookie, login lockout/backoff, spoof-proof limiter key,
global submission ceiling, admin-alert cap with summary batching).

## Database

Schema is in `schema.sql` (tables: `owners`, `kosts`, `rooms`, `tenants`,
`payments`, `notifications_log`, `access_requests`). It was first applied
to fx's Turso database **fx-main** (org `fx-studio`, Singapore) on
2026-12-05; v2, v3 and v3.3 upgrade it automatically on boot.

## Versions

- **v3.3.1** (2026-12-08): security patch, no feature changes. The
  session cookie gains the `Secure` flag. Login gains a per-account
  guard keyed on the normalized WhatsApp number (never on IP headers):
  5 consecutive failures lock the account for 5 minutes, doubling on
  each further lockout up to 1 hour, and a successful login resets it;
  numbers with no account throttle identically, so lockout behaviour
  never reveals whether an account exists. The request-access limiter
  now keys on the **right-most** `X-Forwarded-For` hop (the one the
  proxy appended) instead of the client-supplied first hop — rotating
  spoofed XFF values no longer bypass it — and a global ceiling of 50
  submissions/hour across all clients was added. Admin WhatsApp alerts
  for new access requests are capped at 5 individual messages per hour;
  further requests are still recorded and are delivered as one summary
  message when the window ends, so a flood cannot get the service
  number banned. Owner-facing messages (tenant reminders, receipts,
  approval logins) are not capped. Guard/limiter/alert state is
  in-memory, consistent with the existing limiter.
- **v3.3** (2026-12-07): public landing + "Minta Akses" funnel.
  Anonymous visitors get a landing page at `/` (hero photo, benefits, a
  "Cara Kerja" section with sample reminder/kwitansi visuals in the
  app's real message formats, and a privacy line) instead of a bare
  redirect to `/login`; logged-in users are unaffected, and `/login`
  links to the form. The form at `/minta-akses` uses staged commitment:
  a WhatsApp number **or** an email is enough to ask (WhatsApp is
  labelled as the login/access channel, email as the low-commitment
  alternative), with a honeypot, a per-IP rate limit (5/hour), and
  dedupe (one pending request per contact). Each genuinely-new request
  WhatsApps the admin instantly — fire-and-forget, never written to
  `notifications_log`. New table `access_requests` (nullable `whatsapp`
  and `email`, `status` pending/approved/rejected, `decided_at`,
  `owner_id`). The admin page `/admin/requests` lists requests
  newest-first with status pills; approving reuses the manual
  owner-creation path with a generated 12-character password that is
  WhatsApped to the new owner exactly once — if the send fails, the
  password is flashed to the admin page once for manual forwarding.
  Email-only requests cannot be approved until the admin adds a
  WhatsApp number to the request (collected out-of-band, e.g. by
  email). Rejecting sends nothing.
- **v3.2.1** (2026-12-07): login hero full-viewport fix (presentation
  only) — the hero photo is painted on `main.auth`, which inherited the
  generic `main` rule's `max-width: 880px; margin: 0 auto`, so on
  desktop it covered only a centered 880px column (phones were fine).
  `main.auth` is now unconstrained (`max-width: none`, `width: 100%`,
  `min-height: 100vh` with `100dvh` where supported) so the backdrop
  spans the entire viewport edge-to-edge; the login card keeps its
  centered max-width styling. No behavior changes.
- **v3.2** (2026-12-07): photographic backgrounds (presentation only) —
  a warm, sunlit bedroom photo full-bleed on the login page under a warm
  dark gradient (the login card stays near-opaque, text contrast
  unchanged), and a sunlit apartment-facade photo as a subtle texture
  inside the header band on signed-in pages (content areas keep the
  clean cream background; the printed receipt contains no background
  images). Both photos are embedded in `server.js` as base64 data URIs —
  no external requests at runtime, no extra deploy files. Photo credits
  (both Pexels License, free to use, no attribution required):
  - Login hero: "Cozy bedroom with wooden bed and bedside tables" by
    Curtis Adams —
    https://www.pexels.com/photo/wooden-bedframe-in-a-bedroom-12119235/
    (compressed to 1280×854 JPEG, ~120 KB before base64)
  - Header texture: sunlit apartment facade with balconies, Pexels
    photo 28241644 —
    https://images.pexels.com/photos/28241644/pexels-photo-28241644.jpeg
    (cropped to a 980×417 facade band, ~71 KB before base64)
- **v3.1** (2026-12-07): design polish pass (presentation only) — elegant
  design system with a brand mark and sticky header, a redesigned login
  card, softer card/room-tile/status-pill styling, 44px touch targets,
  tasteful empty states, an SVG favicon, and a printable receipt that
  matches the app. No behavior changes.
- **v3** (2026-12-07): automatic WhatsApp reminders to tenants (per-owner
  toggle + offsets, payment instructions) and automatic WhatsApp receipts
  with a printable kwitansi page.
- **v2** (2026-12-05): multiple kosts per owner, owner WhatsApp alerts via
  WAHA/Fonnte, `notifications_log`.
- **v1** (2026-12-05): rooms, tenants, monthly payments, one-tap wa.me
  reminders.

## Deploy notes

- Hosted on **Botkeep** (workload `kost-app`, live at
  https://kost.fx-studio.web.id) from a ZIP of the app files; the app is a
  plain Node HTTP server listening on `SERVER_PORT`/`PORT`, no build step,
  no dependencies to install.
- The database token must be a **per-database** auth token for fx-main,
  minted via the Turso Platform API or dashboard. Set it as a host
  secret/env var (`TURSO_AUTH_TOKEN`) — never commit it to this repo or
  bake it into the code.
- `ADMIN_WHATSAPP`, `ADMIN_PASSWORD`, `SESSION_SECRET`, gateway tokens, and
  `CRON_SECRET` are also set as host env vars/secrets only.
- WhatsApp sending is live via a self-hosted WAHA instance
  (`WA_PROVIDER=waha`); the WAHA session belongs to the kost service
  number, so sends keep working while the WAHA host is awake.
