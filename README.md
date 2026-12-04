# Kost Tracker

A simple web app for Indonesian kost (boarding-house) owners:

- Manage rooms (kamar) and tenants (penyewa)
- Track who has paid this month and who hasn't
- Send a payment reminder with one tap — opens WhatsApp (wa.me) with a
  polite, prefilled Indonesian message to the tenant
- Mark payments as paid (lunas)
- Multi-owner: every owner logs in with their WhatsApp number + password and
  only sees their own rooms, tenants, and payments (all rows carry `owner_id`)
- An admin account (from env vars) creates owner accounts and sees all owners

The UI is server-rendered HTML in Bahasa Indonesia, mobile-first, with zero
npm dependencies (Node built-ins only). Data lives in a Turso (libSQL)
database, accessed over its HTTPS pipeline API.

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

See `.env.example` for the full list. `GET /health` returns `{"ok":true}`.

## Database

Schema is in `schema.sql` (tables: `owners`, `rooms`, `tenants`, `payments`).
It was applied to fx's Turso database **fx-main** (org `fx-studio`, Singapore)
on 2026-12-05.

## Deploy notes (later phases — not done yet)

- Intended host: **Altare** (fx's app slot); the app is a plain Node HTTP
  server listening on `PORT`, no build step, no dependencies to install.
- The database token must be a **per-database** auth token for fx-main,
  minted via the Turso Platform API or dashboard. Set it as a host
  secret/env var (`TURSO_AUTH_TOKEN`) — never commit it to this repo or
  bake it into the code.
- `ADMIN_WHATSAPP`, `ADMIN_PASSWORD`, and `SESSION_SECRET` are also set as
  host env vars/secrets only.
- After deploy, point a subdomain of fx-studio.web.id at the app via
  Cloudflare DNS (needs fx's approval and a Cloudflare zone-scope upgrade).
- Testing before deploy can be done on an InstaBox sandbox with the same
  env vars.
