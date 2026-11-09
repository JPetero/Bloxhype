-- Live prices and stock, edited by admins in the staff desk (Catalog button).
create table if not exists catalog (
  id int primary key,
  price numeric check (price is null or price >= 0),
  was numeric check (was is null or was >= 0),
  stock text not null default 'in' check (stock in ('in','low','out')),
  hidden boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by text
);
alter table catalog enable row level security;
drop policy if exists catalog_read on catalog;
create policy catalog_read on catalog for select using (true);
drop policy if exists catalog_admin on catalog;
create policy catalog_admin on catalog for all
  using (exists (select 1 from staff where id = auth.uid() and role = 'admin'))
  with check (exists (select 1 from staff where id = auth.uid() and role = 'admin'));
grant select on catalog to anon, authenticated;
grant insert, update, delete on catalog to authenticated;
select 'Catalog setup done' as result;
