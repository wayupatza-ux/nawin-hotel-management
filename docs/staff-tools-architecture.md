# Staff Tools Architecture

Last updated: 2026-08-12. This is the map for the staff-facing web tools + their
backend, so a future session (or future บอสตอง) doesn't have to reverse-engineer
it from scratch.

## The three staff-facing pages

All hosted on Netlify at `nawingroup.com`, source in this repo.

| Page | URL path | Purpose | Auth |
|---|---|---|---|
| Hotel check-in | `/staff-checkin/` | Reception/housekeeping clock in/out | per-staff token `?k=` |
| Hotel cash report | `/cash-report/` | Reception logs cash collected at shift close | per-staff token `?k=` |
| Hotel tax invoice | `/tax-invoice/` | Reception issues a tax invoice/receipt to a hotel guest, with an auto-assigned running document number (server-side, atomic) | per-staff token `?k=` |
| Squid sales report | `/squid-sales-report/` | Squid-grill staff report daily sales by branch | shared token `?k=` (no per-staff table yet — see Gaps) |
| Nabee sales report | `/nabee-sales-report/` | Nabee 789 staff report daily perfume sales by channel (tiktok/shopee/other) | per-operator token `?k=` (`nabee_stock_operators`) |
| Nabee production report | `/nabee-production-report/` | Nabee 789 staff open a production batch, issue raw materials, report actual bottle yield | per-operator token `?k=` |
| Nabee stock confirm | `/nabee-stock-confirm/` | Nabee 789 accounting confirm draft sales/batches (auto-adjusts stock via DB trigger), mark สรรพสามิต filed | per-operator token `?k=`, `role='accounting'` only |
| Property scout board | `/property-scout/` | บอสตอง's personal Kanban board of hotels/apartments visited for rent-to-rent deal scouting (any region — not just Don Mueang) — CRUD + photo upload/gallery per prospect | single shared token `?k=` (บอสตอง only, not staff-facing) |
| The Nawin Pattaya bed inventory | `/nawin-pattaya-beds/` (old `/antai-beds/` 301-redirects here) | The Nawin Pattaya (formerly "Antai") per-room bed bases + mattresses by size (3.5/5/6 ft), floor-2 stock, auto sell-type (Twin/Double/Triple/Family) and flags (empty base, base too small); staff tap a room to edit | single shared token `?k=` (Vault `antai_beds_token`) |
| The Nawin Pattaya pre-opening tracker | `/nawin-pattaya-project/` | Renovation + opening control board (target open 25 Nov 2026): tasks per zone with % progress, planned-vs-actual (linear start→due), weighted overall % (reno weight = budget/10k, non-budget tasks 8 pts), zone budget (contract schedule 3,108,000) vs actual spend from an expense log; also OTA/hotel-system team, backend, hiring, admin tasks | separate token `?k=` (Vault `nawin_pattaya_tasks_token`) — owner-level, shows spend |
| The Nawin Pattaya room readiness checklist | `/nawin-pattaya-room-check/` | Staff tick 21–22 items per room (bedroom: bed, AC, TV, fridge, furniture, curtain, lights, bedside lamp, sockets, floor, door/lock, wall/paint, cleanliness · bathroom: water heater, shower, toilet, bidet spray, sink, floor drain, grout, bathtub only if `has_bathtub`, cleanliness) as ✓ good / ✗ issue (note required) / n/a; room = "พร้อมขาย" when every item answered and no ✗; issues panel groups ✗ by item across rooms for repair/purchase lists | same token as the bed board (`check_antai_beds_token`, Vault `antai_beds_token`) |
| The Nawin Pattaya reception shift close | `/nawin-pattaya-shift-close/` | Reception closes each shift: room revenue by cash/transfer/card, other income, cash deposits in/out, petty cash paid from the drawer, opening float (pre-filled from the previous close's `cash_left`), cash counted → expected vs actual diff (shortage requires a note), cash remitted vs left in drawer, occupancy/check-in/out counts, handover note; shows last 10 closes | per-staff token `?k=` (`hotel_staff.access_token`, only `property='pattaya'` or `role='owner'`). Clock in/out uses the shared `/staff-checkin/` page (now shows the hotel name from `property`). **Part-time mode (2026-12-07):** one shared link `?k=<Vault nawin_pattaya_parttime_token>` — page asks ชื่อ + นามสกุล + เข้า/ออกกะ every close; row stored with `staff_id=null`, `staff_name`, `is_parttime=true` (rotate the Vault secret to revoke) |

Each page is a static HTML file with inline JS, no build step. They call
Supabase Edge Functions directly via `fetch()`.

## Auth model: per-staff tokens (hotel only)

As of 2026-07-23, `hotel_staff.access_token` holds one unique token per active
staff member. **The token IS the identity** — the client never sends a
`staff_id`; the edge function looks up who's calling by their token. This
means:

- Each staff member gets their **own personal link** (not one shared link for
  everyone) — e.g. `nawingroup.com/staff-checkin/?k=<their-token>`.
- Revoking one person's access = clear their `access_token` in `hotel_staff`.
  Nobody else's link is affected.
- To onboard a new hotel staff member: insert their `hotel_staff` row, set
  `access_token` to a fresh random value (`python3 -c "import secrets; print(secrets.token_hex(12))"`),
  send them their personal `staff-checkin` and `cash-report` links.

Squid sales still uses the old model (one shared token + free-text staff
name typed into the form each time) because there's no `squid_staff` table
yet — see **Gaps** below.

## Supabase backend

Project: `bosstong-finance` (id `hkglavlxhdtoawjfptah`, region ap-southeast-1).

**Tables involved:**
- `hotel_staff` — id, name, role, base_salary, hire_date, probation_months,
  social_security_active, access_token, active, assume_present_by_default,
  `property` (`donmueang` default | `pattaya`, added 2026-11-29 — filter by it for per-hotel payroll/reports)
- `nawin_pattaya_shift_close` — one row per Pattaya reception shift close; `expected_cash`, `cash_diff`, `cash_left` are generated columns. Deliberately NOT written to `transactions` (business='hotel' there = Donmueang P&L). Source: `docs/nawin-pattaya/shift-close/`
- `hotel_attendance` — staff_id, attendance_date, status, checkin_at, checkout_at, ot_flag
- `hotel_shift_cash_log` — staff_id, shift_date, room_cash, fine_cash, is_backdated
- `hotel_payroll` — computed payslips, one row per staff per period
- `hotel_tax_invoices` — invoice_no (unique), business, issue_date, customer_name/address/tax_id/branch, items (jsonb), vat_mode, subtotal, vat_amount, grand_total, issued_by_staff_id/name
- `tax_invoice_sequences` — (business, year) → last_seq; backs `next_tax_invoice_number()`, generalized via the existing `business_unit` enum so nabee/other companies can get their own numbering series later without a schema change
- `transactions` — universal ledger across all businesses (hotel/squid/nabee/investment/personal)
- `nabee_products`, `nabee_materials`, `nabee_production_batches`, `nabee_production_batch_outputs`, `nabee_material_stock_moves`, `nabee_product_stock_moves`, `nabee_daily_sales`, `nabee_stock_operators` — perfume stock system, see `docs/nabee-perfume-stock-plan.md` for the full workflow
- `property_prospects`, `property_prospect_photos` — rent-to-rent deal-scouting board (any region), photos/videos in the private `property-scouting` Storage bucket. `property_prospects.feasibility_sheet_url` holds a per-property link to บอสตอง's own Google Sheet feasibility calc (shown as a "📊" open-link badge on the card and an "เปิด ↗" button in the modal) — not generated by this tool, just stored/linked. `property_prospects.key_money` is the one-time non-refundable ค่าเซ้ง/เงินกินเปล่า, deliberately a separate numeric field from `deposit` (the refundable security deposit) since they're financially very different — shown on the card only when set

**Edge functions (public, token-gated, no IP restriction):**
- `public-hotel-checkin` — GET `?action=me&k=` returns caller's own info; POST `{k, status}` clocks in/out
- `public-hotel-cash-log` — POST `{k, date, room_cash, fine_cash}` logs shift cash + creates matching `transactions` rows
- `public-hotel-tax-invoice` — POST `{k, customer_name, customer_address, customer_tax_id, customer_branch, items: [{desc,qty,rate}], vat_mode: 'none'|'add'|'included'}` — recomputes subtotal/VAT/total server-side (never trusts client-computed money), atomically reserves the next number via `next_tax_invoice_number('hotel', 'NV')` (format `NV-{year}-{seq}`, zero-padded 3 digits, sequence resets each calendar year), inserts the row, returns `{invoice_no, issue_date, subtotal, vat_amount, grand_total}`
- `public-squid-sales-report` — POST `{k, branch, staff_name, date, cash, transfer, thai_qr}`; resubmitting the same date+branch **replaces** the prior entry rather than stacking a duplicate
- `public-nabee-sales-report` — GET `?action=products&k=` lists active SKUs; POST `{k, channel, sale_date, entries:[{product_id,quantity}]}` upserts draft daily sales (idempotent replace per date+channel+product, blocks overwriting rows accounting already confirmed)
- `public-nabee-production-report` — GET `?action=init&k=` returns products/materials/recent batches; POST `{k, action:'create_batch'|'issue_materials'|'report_output', ...}` drives one production batch through planned → materials_issued → reported
- `public-nabee-stock-confirm` — accounting-only (`role='accounting'`); GET `?action=init&k=` returns pending drafts/batches + stock balances; POST `{k, action:'confirm_sales'|'confirm_batch'|'mark_excise_filed', ...}` — confirming fires a DB trigger that writes the stock move automatically
- `public-antai-beds` (internal name kept from before the rename to The Nawin Pattaya) — GET `?k=` returns all rows of `antai_room_beds` (62 rooms + `F2-STOCK`); POST `{k, room_no, base_35, base_5, base_6, mat_35, mat_5, mat_6, condition, note, has_bathtub, updated_by}` updates one room (sets `checked=true`). Token via `check_antai_beds_token(text)` (Vault `antai_beds_token`).
- `public-nawin-pattaya-project` — GET `?k=` returns `{tasks, expenses}` from `nawin_pattaya_tasks` / `nawin_pattaya_expenses`; POST `{k, action}` with `update_task` / `add_task` / `delete_task` / `add_expense` / `delete_expense`. Token via `check_nawin_pattaya_tasks_token(text)`.
- `public-nawin-pattaya-shift-close` — GET `?k=` returns `{staff, recent (last 10 closes), suggested_float, today}`; POST `{k, shift_date, cash_room, transfer_room, card_room, other_cash, other_transfer, other_note, deposit_in, deposit_out, cash_expense, cash_expense_note, opening_float, cash_counted, cash_remitted, rooms_occupied, checkins, checkouts, handover_to, handover_note}` inserts one close (date: start of month or yesterday → today). Source copy: `docs/nawin-pattaya/shift-close/index.ts`.
- `public-nawin-pattaya-room-check` — GET `?k=` returns `{rooms, checks}` (rooms = `antai_room_beds` minus Stock/Spa, 56 rows; checks = `nawin_pattaya_room_checks`, PK room_no+item_key); POST `{k, room_no, checked_by, items:[{key,status:'ok'|'issue'|'na',note}]}` upserts all submitted items (refreshes checked_at) and appends only changed ones to `nawin_pattaya_room_check_log`. Item keys are whitelisted server-side; `issue` requires a note. Source copy: `docs/nawin-pattaya/room-check/index.ts`.
- `public-property-scout` — GET `?resource=list|detail&k=` (detail also takes `id=`, returns photos/videos with 6h signed URLs); POST `{k, resource:'save'|'delete'|'delete_photo'|'request_media_upload'|'attach_media', ...}`. Photos and videos both go through a **signed-upload-URL flow** (`request_media_upload` mints a Storage `createSignedUploadUrl` token, the client `PUT`s the raw file straight to Storage — no size limit from the function itself — then `attach_media` records the row), so there's no edge-function body-size ceiling even for large phone video clips; the old base64 `upload_photo` resource still works as a fallback but the frontend no longer calls it. `property_prospect_photos` has a `media_type` (`photo`/`video`) column; the bucket's own `allowed_mime_types`/`file_size_limit` is set to 500MB, **but the org is on the Supabase Free plan, which enforces a project-wide "Global file size limit" of 50MB that overrides any bucket-level setting** ([confirmed](https://supabase.com/docs/guides/storage/uploads/file-limits): "For Free projects, the limit can't exceed 50 MB. On the Pro Plan and up, you can set this value up to 500 GB") — verified directly against this project (50MB upload succeeds, 60MB fails with `413 EntityTooLarge`). The frontend pre-checks `file.size` client-side against `MAX_UPLOAD_MB = 50` before attempting an upload (fails instantly with a clear message instead of a slow doomed upload), and also surfaces the server's real error text on failure instead of a generic message. **If บอสตอง upgrades this org to the Pro plan**, raise the Global file size limit in Supabase Dashboard → Storage Settings, then bump `MAX_UPLOAD_MB` in `property-scout/index.html` to match. Token checked via `check_property_scout_token(text)`, a `security definer` SQL function reading the Vault secret `property_scout_token` server-side (PostgREST cannot query the `vault` schema directly, so token checks against Vault must go through an RPC like this rather than `.schema("vault").from(...)`). `detail` and `attach_media` sign each photo's URLs **in parallel** (`Promise.all`, not a sequential loop — a 24-photo property was taking 1-4s to sign one at a time) and return both `url` (full-res, for the frontend's lightbox) and `thumb_url` (a Storage image-transform signed URL, `width:320,height:320,resize:cover,quality:60` — confirmed working on this project, shrinks a ~4MB phone photo to ~18KB) for the gallery grid; the frontend renders the grid off `thumb_url` and only fetches full-res on click. Video gallery tiles are a **static placeholder with zero network cost** (no `<video src>` in the grid at all) — iPhone clips commonly store the `moov` atom at the end of the file rather than the start ("faststart" not applied), confirmed with `ffprobe` on a real uploaded clip (also: ~23 Mbps H.264 bitrate, i.e. ~3MB/sec of footage — very high for a scouting tool), so even `preload="metadata"` was forcing a fetch near the end of a large file per video just to draw a poster; with several videos in one gallery this was the main cause of a "ค้าง ช้ามาก" complaint. The real video only loads (and only `preload="metadata"`, no `autoplay`) when opened in the lightbox.

**Edge functions (internal, `x-internal-secret` header, called by Hermes scripts only):**
- `get-hotel-staff`, `get-hotel-attendance`, `save-hotel-payroll`, `save-transaction`, `get-transactions`, etc.

**Vault secrets** (names only — see Supabase Studio for values):
- `hotel_checkin_token` — legacy shared token, no longer read by any hotel function (kept for `public-nabee-checkin`, a separate system)
- `squid_sales_token` — shared token for squid-sales-report
- `internal_functions_secret` — auth for internal (Hermes-only) edge functions

## Payroll

`.hermes/scripts/run_payroll.py` computes one staff member's monthly payslip
from `hotel_attendance`. Two models, selected by role:

- **Reception staff** (`role` starts with `reception`): 26-day/month
  threshold policy (full rule recorded in Claude Code's memory as
  `project_hotel_reception_payroll_policy`, outside this repo). Worked days < 26 → absence deduction for the shortfall.
  Worked days > 26 → 500 THB/day OT. A record spanning both shifts
  back-to-back only counts as 2 workdays if a human has explicitly set
  `ot_flag=true` on it — duration alone is never trusted, because a long
  gap between checkin/checkout is just as likely to be a system-outage
  artifact (this happened for real on 2026-07-20/21) as a genuine covered
  shift.
- **Everyone else** (e.g. housekeeping): the original present/leave/absent +
  explicit `ot_flag` model.

Always run with `--period <finished month>`; the script refuses to run
mid-month (except with `--dry-run`, which also skips the "period must be
finished" guard so you can preview numbers any time).

## Monitoring

Three lightweight watchdogs, all `hermes cron` jobs running `--no-agent
--script` (no LLM cost, silent when healthy, alert via LINE when not):

| Watchdog | Interval | Checks |
|---|---|---|
| Webhook Health Watchdog | 15 min | LINE inbound webhook actually reachable end-to-end |
| Cron Job Health Watchdog | 30 min | Any enabled cron job whose last run didn't succeed |
| Staff Tools Health Watchdog | 30 min | The 3 staff pages + a live hotel-checkin API round-trip |

Scripts live in `.hermes/scripts/check_*.py`.

## Delivering a generated file (PDF, image, report) to บอสตอง on LINE

When Claude Code generates a file บอสตองต้องการ (a printed tax invoice,
payslip, report) and he's away from the machine — e.g. using Claude Code
remote control from his phone, where the session's own file-delivery UI
doesn't surface a file he can open/print — **use `send_line_file.py`**:

```bash
set -a; source .hermes/.env; set +a
python3 .hermes/scripts/send_line_file.py \
  --file /path/to/invoice.pdf \
  --title "ใบกำกับภาษี NV-2026-002" \
  --subtitle "ชื่อลูกค้า/บริษัท" \
  --note "รายละเอียดสั้นๆ เช่น ยอดเงินรวม"
```

It uploads the file to the private `tmp-outbound` Storage bucket via the
`admin-upload-file` edge function, gets back a **signed URL** (no login
required to open — this is the important part), and pushes it as a LINE
flex card with an "เปิด / ดาวน์โหลดไฟล์" button via `LINE_HOME_CHANNEL`.

**Do not use these other paths for this — both were tried and both fail:**
- `hermes send --to line ...` — broken; Hermes's `get_home_channel()` was
  never wired up for the `line` platform (confirmed by reading
  `gateway/config.py` — every other platform has an env-var loader, LINE
  does not), so it always errors `No home channel set for line` no matter
  what `LINE_HOME_CHANNEL` is set to.
- A private `claude.ai` artifact link (e.g. from the `Artifact` tool) — the
  link requires the viewer to be logged into Claude, which fails inside
  LINE's in-app browser (and other embedded webviews) with no useful error.
  A signed Storage URL has no such requirement.

Verified 2026-08-12: uploaded a PDF, confirmed the signed URL serves it with
`curl` and zero auth headers (`HTTP 200`, correct `content-type`, correct
byte size), and confirmed the LINE flex card delivers and opens it.

Defaults to a 1-hour signed URL (`--expires`, max 24h/`86400`) — keep it
short, since anyone who gets the link can open the file with no login until
it expires. `tmp-outbound` is for this kind of transient delivery only; use
`payment-slips` (existing bucket) for actual financial-record attachments
that should persist.

## Rich Menu / LIFF

`bosstong_hermes` LINE OA has a 6-button main menu (บอสตอง's own quick
actions) — one button opens the squid-sales LIFF form directly. Squid staff
who add the OA would see the *same* 6-button menu by default unless linked
to the separate compact single-button squid menu via
`.hermes/scripts/link_staff_richmenu.py <userId>` (LINE has no way to tell
staff apart from บอสตอง automatically — this has to be done once per person,
manually, after they add the OA and send a first message).

## Known gaps / follow-ups

0. **Tax invoice numbering starts at `NV-2026-002`, not `-001`** — `NV-2026-001`
   was already hand-typed and printed (Bangchak Solar Energy, 2026-08-11)
   *before* the automated numbering system existed, so the sequence counter
   was seeded to skip it and avoid a real duplicate document number. If the
   sequence ever needs a manual correction again: `update tax_invoice_sequences
   set last_seq = <n> where business = 'hotel' and year = <year>` — the next
   call to `next_tax_invoice_number()` returns `<n>+1`.
1. **No `squid_staff` table** — sales are reported with a free-text name
   field, no per-person token, no way to revoke one squid employee's access
   without rotating the link for everyone. Same fix pattern as hotel is
   ready to apply once real staff names/branches are confirmed.
2. **No staging environment** — every edge function change goes straight to
   production. Supabase branching (`create_branch`) is available and unused.
3. **Hermes and Claude Code memory are separate** — policy/architecture
   knowledge captured in one doesn't automatically reach the other.
