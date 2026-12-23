# Kost Tracker vs competitor reel, 2026-12-22

Source claim set: Instagram reel DhMITcHukRs by @dheidzacth, checked from caption and public metrics. This is a feature claim comparison, not a verified product audit. No competitor code, copy, visuals, or branding were copied.

| Capability | Competitor claim | Kost Tracker before | Kost Tracker v3.6 |
|---|---|---|---|
| Public room listing | Rooms and photos online | No | Yes, opt-in per kost and room at /kamar |
| Type, price, availability | Yes | Owner only | Public, with occupied or held state, no tenant names |
| Booking with DP | Yes | No | Yes, 24 hour hold, DP amount and expiry, token status page |
| Digital contract | Yes | No | Generated after DP verification, acceptance name, time, version, IP hash recorded |
| Monthly rent bill | Automatic | Yes | Yes |
| Electricity bill | Automatic | No separate fee | Owner sets monthly electricity fee, included in generated bill and utility_amount |
| WhatsApp reminder H-3 | Yes | Yes, configurable offsets | Yes, unchanged |
| QRIS, transfer, e-wallet | Claimed | Payment info text only | Manual payment proof upload and owner verification for all three plus cash |
| Payment gateway | Implied, provider not proven | Brief only | Adapter boundary and signed webhook stub, disabled until provider and credentials are supplied |
| Maintenance report | Tenant reports, technician notified | Owner-created queue | Confirmed tenant can report from booking link into owner queue. Technician notification still needs a technician contact and channel |
| Owner occupancy and income | Dashboard | Yes, plus reconciliation, timeline, CSV | Yes, unchanged |
| Receipt | Not claimed | WhatsApp and printable kwitansi | Yes |
| Bulk WhatsApp | Not claimed | Approval gated queue | Yes |
| Multi-owner and admin inventory | Not claimed | Yes | Yes |

## Good parts taken

1. Public discovery before chat.
2. Booking hold with explicit DP and expiry.
3. Contract generated from actual booking data.
4. Tenant maintenance self-report.
5. Electricity as a visible bill component.

## Deliberately not copied or claimed

1. No automatic gateway settlement claim without a provider account, credentials, webhook mapping, refund rules, and reconciliation test.
2. No public exposure by default. Existing rooms stay private until owner enables both kost and room.
3. No tenant identity on public pages.
4. No technician notification claim until technician routing exists.
5. No legal e-signature claim. The record is digital acceptance evidence, not a certified electronic signature.

## Owner activation

1. Login, open Listing & Booking.
2. Enable the kost, add public description.
3. Enable each room, add type, facilities, description, DP, electricity fee, and photo.
4. Put QRIS, bank, or e-wallet instructions in Settings payment info.
5. Share https://kost.fx-studio.web.id/kamar.
6. Verify proof, applicant accepts contract, then confirm booking to create tenant.

## Remaining gaps

1. Payment gateway provider choice and credentials through Secure Vault, then provider-specific checkout, webhook event mapping, idempotency, refund and expiry handling.
2. Technician contact routing for maintenance.
3. Metered electricity readings. Current fee is fixed monthly.
4. Certified e-signature provider if legally required.
5. Public listing photos are one per room.
