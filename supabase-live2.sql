-- Every staff member can see who on the team is online (names, role, online, chats taken). No messages.
create or replace function staff_online() returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not exists(select 1 from staff where id = auth.uid()) then raise exception 'Staff only'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name,'role',s.role,
            'online', s.last_seen is not null and s.last_seen > now() - interval '45 seconds', 'last_seen', s.last_seen,
            'taking', (select count(*) from orders o where o.assigned = s.id and o.status not in ('fulfilled','cancelled')))
          order by s.name), '[]') from staff s);
end $$;
revoke all on function staff_online() from anon;
grant execute on function staff_online() to authenticated;
select 'Online list ready' as result;
