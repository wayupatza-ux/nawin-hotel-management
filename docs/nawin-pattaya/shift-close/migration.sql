-- The Nawin Pattaya — staff branch tag + shift-close log (applied 2026-11-29)
-- Project: bosstong-finance (hkglavlxhdtoawjfptah)

-- 1) hotel_staff is shared by both hotels; tag every row with its branch so
--    Donmueang payroll / reports can filter out Pattaya staff and vice versa.
alter table public.hotel_staff
  add column if not exists property text not null default 'donmueang'
    check (property in ('donmueang', 'pattaya'));

-- 2) One row per reception shift close at The Nawin Pattaya.
--    Kept OUT of public.transactions on purpose: business='hotel' there is the
--    Donmueang P&L, and Pattaya money must not be mixed into it.
create table if not exists public.nawin_pattaya_shift_close (
  id               uuid primary key default gen_random_uuid(),
  staff_id         uuid not null references public.hotel_staff(id),
  shift_date       date not null,
  shift_start      time,
  shift_end        time,
  -- room revenue collected this shift, by payment method
  cash_room        numeric(12,2) not null default 0 check (cash_room >= 0),
  transfer_room    numeric(12,2) not null default 0 check (transfer_room >= 0),
  card_room        numeric(12,2) not null default 0 check (card_room >= 0),
  -- other income (fines, lost key, minibar, laundry …)
  other_cash       numeric(12,2) not null default 0 check (other_cash >= 0),
  other_transfer   numeric(12,2) not null default 0 check (other_transfer >= 0),
  other_note       text,
  -- refundable key / damage deposits
  deposit_in       numeric(12,2) not null default 0 check (deposit_in >= 0),
  deposit_out      numeric(12,2) not null default 0 check (deposit_out >= 0),
  -- petty cash paid out of the drawer
  cash_expense      numeric(12,2) not null default 0 check (cash_expense >= 0),
  cash_expense_note text,
  -- drawer reconciliation
  opening_float    numeric(12,2) not null default 0 check (opening_float >= 0),
  cash_counted     numeric(12,2) not null check (cash_counted >= 0),
  expected_cash    numeric(12,2) generated always as
                     (opening_float + cash_room + other_cash + deposit_in - deposit_out - cash_expense) stored,
  cash_diff        numeric(12,2) generated always as
                     (cash_counted - (opening_float + cash_room + other_cash + deposit_in - deposit_out - cash_expense)) stored,
  -- operations
  rooms_occupied   integer check (rooms_occupied >= 0),
  checkins         integer check (checkins >= 0),
  checkouts        integer check (checkouts >= 0),
  handover_to      text,
  handover_note    text,
  is_backdated     boolean not null default false,
  source           text not null default 'web shift close (nawingroup.com)',
  created_at       timestamptz not null default now()
);

create index if not exists nawin_pattaya_shift_close_date_idx
  on public.nawin_pattaya_shift_close (shift_date desc);

alter table public.nawin_pattaya_shift_close enable row level security;
-- no policies: only the service-role edge function reads/writes it.

-- 3) Cash handed to the owner at close vs. left in the drawer as the next
--    shift's opening float (applied 2026-11-29, migration nawin_pattaya_shift_close_remit).
alter table public.nawin_pattaya_shift_close
  add column if not exists cash_remitted numeric(12,2) not null default 0 check (cash_remitted >= 0),
  add column if not exists cash_left numeric(12,2) generated always as (cash_counted - cash_remitted) stored;

-- 4) Part-time staff (applied 2026-12-07, migration nawin_pattaya_shift_close_parttime).
--    No hotel_staff row: one shared link (Vault secret nawin_pattaya_parttime_token,
--    checked by check_nawin_pattaya_parttime_token) + first/last name + shift times typed per close.
alter table public.nawin_pattaya_shift_close
  alter column staff_id drop not null,
  add column if not exists staff_name text,
  add column if not exists is_parttime boolean not null default false;
alter table public.nawin_pattaya_shift_close
  add constraint nawin_pattaya_shift_close_who_chk
  check (staff_id is not null or (staff_name is not null and length(trim(staff_name)) > 0));
select vault.create_secret(encode(extensions.gen_random_bytes(12), 'hex'), 'nawin_pattaya_parttime_token',
  'Shared link token for part-time staff at The Nawin Pattaya shift-close page')
where not exists (select 1 from vault.secrets where name = 'nawin_pattaya_parttime_token');
create or replace function public.check_nawin_pattaya_parttime_token(t text)
returns boolean language sql security definer set search_path to 'public', 'vault' as $$
  select t is not null and length(t) > 0
     and t = (select decrypted_secret from vault.decrypted_secrets where name = 'nawin_pattaya_parttime_token');
$$;
revoke all on function public.check_nawin_pattaya_parttime_token(text) from public, anon, authenticated;
