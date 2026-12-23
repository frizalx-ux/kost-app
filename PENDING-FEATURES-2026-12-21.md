# Kost pending Brainstorm features, 2026-12-21

Deployed live 2026-12-21 12:28 WIB via AWS CloudShell to gdrive-s3-lightsail. Health ok, login 200, new routes redirect unauthenticated users to login. Backup on instance: /home/ubuntu/kost/server.js.bak-pre-pending-features-20261221052712. fx review pending.

## Features
- Admin Kost Inventory Table: `/admin/inventory`, all owners, search, occupancy filter, rooms, occupied, empty, tenants, received this period, overdue, open maintenance.
- Payment Reconciliation: `/reconciliation`, period filter, expected, received, difference, matched, short, over, per-payment received amount and note. Partial stays unpaid. Exact or over becomes paid. Receipt remains exactly once.
- Rent Collection Timeline: `/timeline`, latest 12 periods, expected, received, collection percent, paid count, overdue count, links to reconciliation and period CSV.
- Maintenance Queue: `/maintenance`, create by room or common area, priority, status filter, update status and resolution note. Room tenant auto-linked when active.
- Bulk Notification: `/bulk-notifications`, unpaid active tenants only, recipient selection, template placeholders, explicit approval checkbox, max 20, 30 second spacing schedule, 24 hour dedupe per payment, queue history, dry-run honesty, processor every minute.
- Revenue CSV: `/revenue.csv` and `/revenue.csv?period=YYYY-MM`, owner scoped, expected, received, difference, status, note, spreadsheet formula escaping.

## Preservation and isolation
- P1 User Management Grid and Room Status Dashboard preserved and tested.
- Owner queries scoped by session owner id. Cross-owner reconciliation and maintenance update tested denied.
- Admin inventory is admin role only.
- Bulk queue rechecks owner active, tenant active, payment unpaid before sending.

## Verification
- Full test suite: 197 passed, 0 failed across 11 suites.
- New suite: 18 passed.
- Screenshots: desktop 1440x1000 and mobile 390x844 for inventory, reconciliation, timeline, maintenance, bulk notifications in `screenshots-pending-2026-12-21/`.
- Unslop check: real data and actions only, no dead controls, labels on inputs, empty states with next action, no em dash in new copy, tables scroll inside wrapper on mobile, nav wraps.
- Local backup: `backups/server.js.bak-pre-pending-features-20261221` and schema backup.

## Deploy package
- `deploy-pending-2026-12-21/server.js.new`
- `deploy-pending-2026-12-21/DEPLOY-PENDING-FEATURES-2026-12-21.sh`
- Script backs up live server.js with timestamp, syntax and marker checks, restart, health, unauthenticated route checks, automatic rollback.

## Limits
- Bulk processor runs every minute, so spacing can be slower than 30 seconds, never faster in a burst beyond due queue claim limit.
- Reconciliation is manual nominal entry, no bank feed or payment gateway matching.
- Maintenance is owner-created only, no tenant public submission form.
- CSV includes tenant WhatsApp because it is the owner export of own tenant data.
