-- Live monitor (admins): who is online, which chat each staff member has open, and a feed of recent messages.
alter table staff add column if not exists last_seen timestamptz;
alter table staff add column if not exists viewing text;

create or replace function staff_ping(p_viewing text) returns void language sql security definer set search_path = public as $$
  update staff set last_seen = now(), viewing = nullif(trim(coalesce(p_viewing,'')), '') where id = auth.uid();
$$;
create or replace function staff_offline() returns void language sql security definer set search_path = public as $$
  update staff set last_seen = null, viewing = null where id = auth.uid();
$$;

create or replace function staff_live() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from staff where id = auth.uid() and role = 'admin') then raise exception 'Admins only'; end if;
  return jsonb_build_object(
    'now', now(),
    'staff', (select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'role',role,'last_seen',last_seen,'viewing',viewing) order by name), '[]') from staff),
    'feed', (select coalesce(jsonb_agg(x order by x.id desc), '[]') from (
      select m.id, m.ref, m.sender, m.staff_name, m.body, m.internal, m.created_at from messages m
      where m.created_at > now() - interval '24 hours' order by m.id desc limit 80) x));
end $$;

revoke all on function staff_ping(text), staff_offline(), staff_live() from anon;
grant execute on function staff_ping(text), staff_offline(), staff_live() to authenticated;
select 'Live monitor ready' as result;
