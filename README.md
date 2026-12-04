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
into it, so nothing is ever orphaned).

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

## Database

Schema is in `schema.sql` (tables: `owners`, `kosts`, `rooms`, `tenants`,
`payments`, `notifications_log`). It was first applied to fx's Turso
database **fx-main** (org `fx-studio`, Singapore) on 2026-12-05; v2 upgrades
it automatically on boot.

## Deploy notes

- Hosted on **Altare** from this GitHub repo (auto-deploy on push to
  `main`); the app is a plain Node HTTP server listening on
  `SERVER_PORT`/`PORT`, no build step, no dependencies to install.
- The database token must be a **per-database** auth token for fx-main,
  minted via the Turso Platform API or dashboard. Set it as a host
  secret/env var (`TURSO_AUTH_TOKEN`) — never commit it to this repo or
  bake it into the code.
- `ADMIN_WHATSAPP`, `ADMIN_PASSWORD`, `SESSION_SECRET`, gateway tokens, and
  `CRON_SECRET` are also set as host env vars/secrets only.
- After deploy, point a subdomain of fx-studio.web.id at the app via
  Cloudflare DNS (needs fx's approval and a Cloudflare zone-scope upgrade).
