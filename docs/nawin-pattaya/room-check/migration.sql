-- The Nawin Pattaya room readiness checklist (bosstong-finance)
create table if not exists public.nawin_pattaya_room_checks (
  room_no     text not null,
  item_key    text not null,
  status      text not null check (status in ('ok','issue','na')),
  note        text,
  checked_by  text,
  checked_at  timestamptz not null default now(),
  primary key (room_no, item_key)
);
create table if not exists public.nawin_pattaya_room_check_log (
  id          bigserial primary key,
  room_no     text not null,
  item_key    text not null,
  status      text not null,
  note        text,
  checked_by  text,
  checked_at  timestamptz not null default now()
);
create index if not exists nawin_pattaya_room_check_log_room on public.nawin_pattaya_room_check_log (room_no, checked_at desc);
alter table public.nawin_pattaya_room_checks enable row level security;
alter table public.nawin_pattaya_room_check_log enable row level security;
-- no policies: only the edge function (service role) reads/writes

-- 2026-11-30: per-item photos (migration nawin_pattaya_room_check_photos)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('room-check-photos', 'room-check-photos', false, 3145728, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;
create table if not exists public.nawin_pattaya_room_check_photos (
  id uuid primary key default gen_random_uuid(),
  room_no text not null, item_key text not null,
  path text not null unique, bytes integer, uploaded_by text,
  created_at timestamptz not null default now()
);
create index if not exists nawin_pattaya_room_check_photos_room on public.nawin_pattaya_room_check_photos (room_no, item_key, created_at);
alter table public.nawin_pattaya_room_check_photos enable row level security;
