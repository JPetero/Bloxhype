-- Premium shop features: real stats, real recent sales, real customer reviews.
-- Nothing here exposes usernames, emails or order numbers to the public.

create table if not exists reviews (
  id bigserial primary key,
  ref text unique not null references orders(ref) on delete cascade,
  username text not null,
  rating int not null check (rating between 1 and 5),
  body text not null default '',
  item text,
  hidden boolean not null default false,
  created_at timestamptz not null default now()
);
alter table reviews enable row level security;
drop policy if exists staff_reviews on reviews;
create policy staff_reviews on reviews for all using (is_staff()) with check (is_staff());

-- buyer leaves (or edits) a review once their order is delivered
create or replace function customer_review(p_ref text, p_user text, p_rating int, p_body text) returns void
language plpgsql security definer set search_path = public as $$
declare o record;
begin
  select * into o from orders where ref = p_ref and lower(username) = lower(trim(p_user));
  if o is null then raise exception 'Order not found'; end if;
  if o.status <> 'fulfilled' then raise exception 'You can review once your order is delivered.'; end if;
  if p_rating < 1 or p_rating > 5 then raise exception 'Pick 1 to 5 stars'; end if;
  insert into reviews(ref, username, rating, body, item)
  values (p_ref, o.username, p_rating, left(trim(coalesce(p_body,'')), 400),
          regexp_replace(coalesce(o.items->0->>'n',''), '\s*\((SAB|MM2)[^)]*\)\s*$', ''))
  on conflict (ref) do update set rating = excluded.rating, body = excluded.body, created_at = now();
  insert into messages(ref, sender, body, internal) values (p_ref, 'system', 'Customer left a ' || p_rating || '-star review' ||
    case when coalesce(trim(p_body),'') <> '' then ': ' || left(trim(p_body), 400) else '.' end, true);
end $$;

create or replace function my_review(p_ref text, p_user text) returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(r) - 'hidden' - 'id' from reviews r join orders o using(ref)
  where r.ref = p_ref and lower(o.username) = lower(trim(p_user));
$$;

-- public numbers for the shop (all computed from real data)
create or replace function shop_stats() returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'delivered', (select count(*) from orders where status = 'fulfilled'),
    'avg_min', (select round(avg(extract(epoch from (delivered_at - paid_at)) / 60))
                from orders where status = 'fulfilled' and paid_at is not null and delivered_at > paid_at
                  and delivered_at > now() - interval '60 days' and delivered_at - paid_at < interval '2 days'),
    'online', (select count(*) from staff where last_seen > now() - interval '45 seconds'),
    'rating', (select round(avg(rating)::numeric, 1) from reviews where not hidden),
    'reviews', (select count(*) from reviews where not hidden),
    'recent', (select coalesce(jsonb_agg(x order by x.at desc), '[]') from (
        select regexp_replace(coalesce(items->0->>'n',''), '\s*\((SAB|MM2)[^)]*\)\s*$', '') as item,
               coalesce(pay_country, ip_country) as country, paid_at as at
        from orders where paid_at > now() - interval '14 days' and status <> 'cancelled'
        order by paid_at desc limit 12) x),
    'top', (select coalesce(jsonb_agg(jsonb_build_object('name', r.username, 'rating', r.rating, 'body', r.body, 'item', r.item, 'at', r.created_at) order by r.rating desc, r.created_at desc), '[]')
            from (select left(username, 2) || '***' as username, rating, body, item, created_at from reviews
                  where not hidden order by created_at desc limit 12) r)
  );
$$;

revoke all on function customer_review(text,text,int,text), my_review(text,text), shop_stats() from public;
grant execute on function customer_review(text,text,int,text), my_review(text,text), shop_stats() to anon, authenticated;
select 'Premium features ready' as result;
