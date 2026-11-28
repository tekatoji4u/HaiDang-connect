-- =====================================================================
--  HẢI ĐĂNG — schema Supabase
--  Chạy toàn bộ file này trong Supabase → SQL Editor → New query → Run
--  Máy chủ chỉ lưu bản mã hoá (ciphertext). Nội dung tin nhắn được mã hoá
--  đầu-cuối trên thiết bị, khoá giải mã không bao giờ rời máy người dùng
--  ở dạng rõ.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------- Hồ sơ công khai (tên user + khoá công khai) ----------
create table if not exists public.hd_profiles (
  id               uuid primary key references auth.users on delete cascade,
  username         text unique not null check (username ~ '^[a-z0-9_.]{3,20}$'),
  display_name     text not null,
  public_key       jsonb not null,              -- ECDH P-256 public JWK
  hide_push_sender boolean not null default false,
  created_at       timestamptz not null default now()
);
alter table public.hd_profiles enable row level security;
drop policy if exists "profiles: read (signed in)" on public.hd_profiles;
create policy "profiles: read (signed in)" on public.hd_profiles
  for select to authenticated using (true);
drop policy if exists "profiles: insert self" on public.hd_profiles;
create policy "profiles: insert self" on public.hd_profiles
  for insert to authenticated with check (id = auth.uid());
drop policy if exists "profiles: update self" on public.hd_profiles;
create policy "profiles: update self" on public.hd_profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- ---------- Bản sao khoá riêng đã mã hoá bằng mật khẩu (chỉ chủ đọc) ----------
create table if not exists public.hd_key_backups (
  user_id         uuid primary key references auth.users on delete cascade default auth.uid(),
  enc_private_key text not null,
  salt            text not null,
  iv              text not null
);
alter table public.hd_key_backups enable row level security;
drop policy if exists "key_backups: owner" on public.hd_key_backups;
create policy "key_backups: owner" on public.hd_key_backups
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------- Cấu hình máy chủ (khoá VAPID) — chỉ service role đọc được ----------
create table if not exists public.hd_config (key text primary key, value text not null);
alter table public.hd_config enable row level security;
revoke all on public.hd_config from anon, authenticated;

-- ---------- Khôi phục mật khẩu (câu hỏi bảo mật, email) — chỉ service role ----------
create table if not exists public.hd_recovery (
  user_id      uuid primary key references auth.users on delete cascade,
  username     text unique not null,
  question     text,
  answer_hash  text,          -- PBKDF2 của mã xác minh câu trả lời
  rec_enc      text,          -- khoá riêng mã hoá bằng câu trả lời
  rec_salt     text,
  rec_iv       text,
  email        text,
  otp_hash     text,
  otp_expires  timestamptz,
  otp_sent_at  timestamptz,
  failed       int not null default 0,
  locked_until timestamptz
);
alter table public.hd_recovery enable row level security;
revoke all on public.hd_recovery from anon, authenticated;

-- ---------- Kiểm tra tên user trước khi đăng ký ----------
create or replace function public.hd_username_available(u text)
returns boolean language sql security definer set search_path = public stable as $$
  select not exists (select 1 from public.hd_profiles where username = lower(u));
$$;
grant execute on function public.hd_username_available(text) to anon, authenticated;

-- ---------- Cuộc trò chuyện 1-1 ----------
create table if not exists public.hd_conversations (
  id              uuid primary key default gen_random_uuid(),
  user_a          uuid not null references public.hd_profiles(id) on delete cascade,
  user_b          uuid not null references public.hd_profiles(id) on delete cascade,
  ttl_seconds     int check (ttl_seconds is null or ttl_seconds between 60 and 2592000),
  created_at      timestamptz not null default now(),
  last_message_at timestamptz not null default now(),
  constraint hd_conv_pair_order check (user_a < user_b),
  constraint hd_conv_pair_unique unique (user_a, user_b)
);
alter table public.hd_conversations enable row level security;
drop policy if exists "conv: member read" on public.hd_conversations;
create policy "conv: member read" on public.hd_conversations
  for select to authenticated using (auth.uid() in (user_a, user_b));
drop policy if exists "conv: member create" on public.hd_conversations;
create policy "conv: member create" on public.hd_conversations
  for insert to authenticated with check (auth.uid() in (user_a, user_b));
drop policy if exists "conv: member update" on public.hd_conversations;
create policy "conv: member update" on public.hd_conversations
  for update to authenticated using (auth.uid() in (user_a, user_b))
  with check (auth.uid() in (user_a, user_b));

create or replace function public.hd_is_member(conv uuid)
returns boolean language sql security definer set search_path = public stable as $$
  select exists (select 1 from public.hd_conversations c
                 where c.id = conv and auth.uid() in (c.user_a, c.user_b));
$$;

-- ---------- Tin nhắn (chỉ lưu bản mã hoá) ----------
create table if not exists public.hd_messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.hd_conversations(id) on delete cascade,
  sender_id       uuid not null references public.hd_profiles(id) on delete cascade default auth.uid(),
  kind            text not null default 'text' check (kind in ('text','call')),
  ciphertext      text not null,
  iv              text not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz,
  read_at         timestamptz
);
create index if not exists hd_messages_conv_time on public.hd_messages (conversation_id, created_at desc);
alter table public.hd_messages enable row level security;
drop policy if exists "msg: member read" on public.hd_messages;
create policy "msg: member read" on public.hd_messages
  for select to authenticated
  using (public.hd_is_member(conversation_id) and (expires_at is null or expires_at > now()));
drop policy if exists "msg: member send" on public.hd_messages;
create policy "msg: member send" on public.hd_messages
  for insert to authenticated
  with check (sender_id = auth.uid() and public.hd_is_member(conversation_id));
-- Không có policy UPDATE/DELETE: chỉ đánh dấu đã xem qua hàm mark_read bên dưới.

-- Gán hạn tự huỷ + cập nhật thời điểm tin cuối
create or replace function public.hd_messages_before_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare t int;
begin
  select ttl_seconds into t from public.hd_conversations where id = new.conversation_id;
  new.created_at := now();
  new.read_at := null;
  if t is not null then new.expires_at := now() + make_interval(secs => t); else new.expires_at := null; end if;
  update public.hd_conversations set last_message_at = now() where id = new.conversation_id;
  return new;
end $$;
drop trigger if exists trg_hd_messages_before_insert on public.hd_messages;
create trigger trg_hd_messages_before_insert before insert on public.hd_messages
  for each row execute function public.hd_messages_before_insert();

create or replace function public.hd_mark_read(conv uuid)
returns void language sql security definer set search_path = public as $$
  update public.hd_messages set read_at = now()
  where conversation_id = conv and sender_id <> auth.uid() and read_at is null
    and public.hd_is_member(conv);
$$;
grant execute on function public.hd_mark_read(uuid) to authenticated;

-- ---------- Đăng ký nhận thông báo đẩy ----------
create table if not exists public.hd_push_subs (
  id         bigserial primary key,
  user_id    uuid not null references auth.users on delete cascade default auth.uid(),
  endpoint   text unique not null,
  p256dh     text not null,
  auth       text not null,
  created_at timestamptz not null default now()
);
alter table public.hd_push_subs enable row level security;
drop policy if exists "push: owner" on public.hd_push_subs;
create policy "push: owner" on public.hd_push_subs
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- ---------- Realtime ----------
do $$ begin
  begin alter publication supabase_realtime add table public.hd_messages; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.hd_conversations; exception when duplicate_object then null; end;
end $$;

-- ---------- Dọn tin nhắn hết hạn ----------
create or replace function public.hd_delete_expired_messages()
returns void language sql security definer set search_path = public as $$
  delete from public.hd_messages where expires_at is not null and expires_at < now();
$$;
-- Tuỳ chọn: bật extension pg_cron (Database → Extensions) rồi chạy dòng dưới
revoke execute on function public.hd_delete_expired_messages() from public, anon, authenticated;
revoke execute on function public.hd_messages_before_insert() from public, anon, authenticated;
-- select cron.schedule('hd-clean-expired', '*/15 * * * *', 'select public.hd_delete_expired_messages()');
