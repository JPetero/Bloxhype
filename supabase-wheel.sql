-- Prize wheel + one-use prize codes. Run once in the Supabase SQL editor.
-- Everyone gets one free spin a day (no purchase needed); every paid order also gets one bonus spin code.
-- The server picks every prize; the browser only animates the result.

-- discount codes the wheel hands out: one use, 30 days
alter table discount_codes add column if not exists uses_left int;
alter table discount_codes add column if not exists expires_at timestamptz;

create table if not exists spins (
  id bigserial primary key,
  code text unique,                 -- bonus spin code (orders, "spin again"); null for free daily spins
  kind text not null check (kind in ('order','free','again')),
  ref text,                         -- the order that earned it
  username text not null,
  email text not null default '',
  ip text,
  day date,                         -- Philippine date of a free spin
  used_at timestamptz,
  prize int, prize_label text, prize_ref text,
  created_at timestamptz not null default now()
);
create unique index if not exists spins_free_once on spins (lower(username), day) where kind = 'free';
create index if not exists spins_ip_day on spins (ip, day) where kind = 'free';
alter table spins enable row level security; -- no direct access; only wheel_spin below and staff reads

drop policy if exists spins_staff_read on spins;
create policy spins_staff_read on spins for select to authenticated using (exists (select 1 from staff where id = auth.uid()));

-- shoppers: check one code (codes can't be listed); used-up and expired codes don't work
create or replace function check_code(p_code text) returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('type',type,'v',value,'min',min_total,'label',label) from discount_codes
  where code = upper(trim(p_code)) and active and (uses_left is null or uses_left > 0) and (expires_at is null or expires_at > now());
$$;
grant execute on function check_code(text) to anon, authenticated;

-- the admin code list hides the wheel's one-use codes
create or replace function staff_codes() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from staff where id = auth.uid() and role = 'admin') then raise exception 'Admins only'; end if;
  return coalesce((select jsonb_agg(to_jsonb(d) order by d.created_at desc) from discount_codes d where coalesce(d.created_by,'') <> 'Prize wheel'), '[]');
end $$;

-- prizes (same odds for every spin; the shop shows them on the wheel page):
--  0 try again tomorrow 45% | 1 spin again 15% | 2 5% off 22% | 3 10% off 10%
--  4 Los Candies 3% | 5 Esok Sekolah 2.5% | 6 Mieteteira Bicicleteira 1.5% | 7 Chicleteira Noelteira 1%
create or replace function wheel_spin(p_user text, p_code text default '') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  u text := trim(coalesce(p_user,'')); c text := upper(trim(coalesce(p_code,'')));
  s spins; h json; ipa text; d date := (now() at time zone 'Asia/Manila')::date;
  r numeric; slot int; v_label text; v_item int; pct int; nm text; v_ref text; v_code text; em text := ''; q int; out jsonb;
begin
  if u !~ '^[A-Za-z0-9_]{3,20}$' then raise exception 'Enter your Roblox username (3 to 20 letters, numbers or _).'; end if;
  h := coalesce(current_setting('request.headers', true)::json, '{}'::json);
  ipa := nullif(left(coalesce(h->>'cf-connecting-ip', split_part(h->>'x-forwarded-for', ',', 1), ''), 64), '');
  if c <> '' then
    select * into s from spins where code = c for update;
    if s.id is null then raise exception 'That spin code doesn''t exist. Check the spelling.'; end if;
    if s.used_at is not null then raise exception 'That spin code was already used.'; end if;
    if lower(s.username) <> lower(u) then raise exception 'That spin code belongs to a different Roblox username.'; end if;
  else
    if exists(select 1 from spins where kind = 'free' and lower(username) = lower(u) and day = d) then
      raise exception 'You already used today''s free spin. Come back tomorrow! (Bonus spin codes from orders still work.)'; end if;
    if ipa is not null and (select count(*) from spins where kind = 'free' and ip = ipa and day = d) >= 3 then
      raise exception 'Too many free spins from this connection today. Come back tomorrow!'; end if;
    insert into spins(kind, username, ip, day) values ('free', u, ipa, d) returning * into s;
  end if;
  em := coalesce((select email from orders where ref = s.ref), '');

  r := random() * 100;
  slot := case when r < 45 then 0 when r < 60 then 1 when r < 82 then 2 when r < 92 then 3
               when r < 95 then 4 when r < 97.5 then 5 when r < 99 then 6 else 7 end;
  v_item := case slot when 4 then 152 when 5 then 114 when 6 then 145 when 7 then 163 end;
  nm := case slot when 4 then 'Los Candies' when 5 then 'Esok Sekolah' when 6 then 'Mieteteira Bicicleteira' when 7 then 'Chicleteira Noelteira' end;
  -- a brainrot we have none of left becomes 10% off
  if v_item is not null then
    select qty into q from catalog where id = v_item;
    if q is not null and q <= 0 then slot := 3; v_item := null; end if;
  end if;

  if slot = 0 then
    v_label := 'Try again tomorrow'; out := jsonb_build_object('slot', 0, 'kind', 'none');
  elsif slot = 1 then
    v_code := 'AGAIN-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
    insert into spins(code, kind, ref, username, email) values (v_code, 'again', s.ref, u, em);
    v_label := 'Spin again'; out := jsonb_build_object('slot', 1, 'kind', 'again', 'code', v_code);
  elsif slot in (2, 3) then
    pct := case slot when 2 then 5 else 10 end;
    v_code := 'WIN' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 7));
    insert into discount_codes(code, type, value, min_total, label, active, created_by, uses_left, expires_at)
    values (v_code, 'pct', pct, null, pct || '% off (prize wheel, ' || u || ')', true, 'Prize wheel', 1, now() + interval '30 days');
    v_label := pct || '% off'; out := jsonb_build_object('slot', slot, 'kind', 'pct', 'value', pct, 'code', v_code);
  else
    v_ref := 'BH-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));
    insert into orders(ref, username, email, items, subtotal, discount, code, total, status, currency, fx)
    values (v_ref, u, em, jsonb_build_array(jsonb_build_object('id', v_item, 'n', '🎡 PRIZE: ' || nm || ' (SAB)', 'qty', 1, 'price', 0)),
            0, 0, '', 0, 'pending_fulfillment', 'USD', 1);
    insert into messages(ref, sender, body) values (v_ref, 'system', '🎡 You won ' || nm || ' on the Bloxhype prize wheel! A staff member will message you here to trade it to ' || u || '.');
    insert into messages(ref, sender, body, internal) values (v_ref, 'system',
      'Prize wheel win from ' || case s.kind when 'free' then 'a free daily spin' when 'order' then 'the bonus spin of order ' || coalesce(s.ref,'') else 'a "spin again"' || coalesce(' (order ' || s.ref || ')','') end
      || coalesce('. Connection: ' || ipa, '') || '. Deliver it like a normal order.', true);
    v_label := nm; v_code := v_ref; out := jsonb_build_object('slot', slot, 'kind', 'item', 'label', nm, 'ref', v_ref);
  end if;
  update spins set used_at = now(), prize = slot, prize_label = v_label, prize_ref = v_code where id = s.id;
  return out;
end $$;
grant execute on function wheel_spin(text, text) to anon, authenticated;

select 'Prize wheel ready' as result;
