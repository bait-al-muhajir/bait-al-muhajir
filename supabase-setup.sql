-- Bait Al Muhajir POS · Supabase setup
-- Paste all of this into Supabase → SQL Editor → New query → Run. Safe to run more than once.

-- 1. Who counts as staff: a login ending in @muhajir.staff AND marked as staff by you (step 6 below).
--    Someone who signs up by themselves is never staff, even with a look-alike email.
create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public, auth as $$
  select exists (
    select 1 from auth.users u
    where u.id = auth.uid()
      and u.email like '%@muhajir.staff'
      and coalesce(u.raw_app_meta_data ->> 'staff', '') = 'true'
  )
$$;
revoke all on function public.is_staff() from public, anon;
grant execute on function public.is_staff() to authenticated;

-- 2. All POS data (orders, menu, drivers, purchases, log...) as one row per item
create table if not exists public.pos_docs (
  kind text not null,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);
create index if not exists pos_docs_updated on public.pos_docs (updated_at);

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
drop trigger if exists pos_docs_touch on public.pos_docs;
create trigger pos_docs_touch before insert or update on public.pos_docs
for each row execute function public.touch_updated_at();

alter table public.pos_docs enable row level security;
drop policy if exists "staff read" on public.pos_docs;
drop policy if exists "staff write" on public.pos_docs;
drop policy if exists "staff update" on public.pos_docs;
drop policy if exists "staff delete" on public.pos_docs;
drop policy if exists "public menu" on public.pos_docs;
create policy "staff read"   on public.pos_docs for select to authenticated using ((select public.is_staff()));
create policy "staff write"  on public.pos_docs for insert to authenticated with check ((select public.is_staff()));
create policy "staff update" on public.pos_docs for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));
create policy "staff delete" on public.pos_docs for delete to authenticated using ((select public.is_staff()));
-- the website may read ONLY the menu (prices and sold-out), nothing else
create policy "public menu"  on public.pos_docs for select to anon using (kind = 'menu');

revoke all on public.pos_docs from anon;
grant select on public.pos_docs to anon;
grant select, insert, update, delete on public.pos_docs to authenticated;

-- 3. Orders from the website (customers can only add, never read)
create table if not exists public.web_orders (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  data jsonb not null check (octet_length(data::text) < 20000),
  processed boolean not null default false
);
alter table public.web_orders enable row level security;
drop policy if exists "anyone can order" on public.web_orders;
drop policy if exists "staff read web" on public.web_orders;
drop policy if exists "staff update web" on public.web_orders;
create policy "anyone can order" on public.web_orders for insert to anon, authenticated with check (processed = false);
create policy "staff read web"   on public.web_orders for select to authenticated using ((select public.is_staff()));
create policy "staff update web" on public.web_orders for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));

-- the server sets the time and id itself, and stops floods (max 20 website orders per minute)
create or replace function public.web_order_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from public.web_orders where created_at > now() - interval '1 minute') >= 20 then
    raise exception 'Too many orders right now, please try again in a minute';
  end if;
  new.id := gen_random_uuid();
  new.created_at := now();
  new.processed := false;
  return new;
end $$;
drop trigger if exists web_orders_guard on public.web_orders;
create trigger web_orders_guard before insert on public.web_orders
for each row execute function public.web_order_guard();

revoke all on public.web_orders from anon;
grant insert on public.web_orders to anon;
grant select, insert, update on public.web_orders to authenticated;

-- 4. Order numbers shared by all devices
create sequence if not exists public.order_no_seq start 1001;

create or replace function public.next_order_no() returns bigint
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff() then raise exception 'not allowed'; end if;
  return nextval('public.order_no_seq');
end $$;

create or replace function public.ensure_min_order_no(n bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_staff() then raise exception 'not allowed'; end if;
  if n > (select last_value from public.order_no_seq) + 100000 then raise exception 'number too large'; end if;
  if (select last_value from public.order_no_seq) < n then
    perform setval('public.order_no_seq', n);
  end if;
end $$;

revoke all on function public.next_order_no() from public, anon;
revoke all on function public.ensure_min_order_no(bigint) from public, anon;
grant execute on function public.next_order_no() to authenticated;
grant execute on function public.ensure_min_order_no(bigint) to authenticated;

-- 5. Live updates between devices
do $$ begin
  begin alter publication supabase_realtime add table public.pos_docs; exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.web_orders; exception when duplicate_object then null; end;
end $$;

-- 6. Mark the POS login as staff (run again whenever you add another @muhajir.staff login)
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"staff": true}'::jsonb
where email like '%@muhajir.staff';


-- ===== included update: tracking + indexes =====
-- Bait Al Muhajir – update: customer order tracking + speed for years of data
-- Run once in Supabase → SQL Editor. Safe to run again.

-- 1) Keep the database fast after years of orders
create index if not exists web_orders_created on public.web_orders (created_at);
create index if not exists web_orders_waiting on public.web_orders (created_at) where processed = false;
create index if not exists web_orders_track   on public.web_orders ((data->>'track'));
create index if not exists pos_docs_track     on public.pos_docs ((data->>'track')) where kind = 'order';
create index if not exists pos_docs_kind_time on public.pos_docs (kind, updated_at);

-- 2) Website orders: same limit of 20 per minute, and no oversized orders
create or replace function public.web_order_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if octet_length(coalesce(new.data::text, '')) > 20000 then
    raise exception 'Order is too large';
  end if;
  if (select count(*) from public.web_orders where created_at > now() - interval '1 minute') >= 20 then
    raise exception 'Too many orders right now, please try again in a minute';
  end if;
  new.id := gen_random_uuid();
  new.created_at := now();
  new.processed := false;
  return new;
end $$;

-- 3) Order tracking for customers (no login).
--    The website gives every order a long secret code. Only someone with that code sees the order,
--    and only: number, status, dishes, total, times, driver first name and the reason if rejected.
--    No phone numbers, names or addresses are ever returned.
create or replace function public.track_order(t text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  d jsonb; its jsonb; dn text; w record;
begin
  if t is null or t !~ '^[A-Za-z0-9_-]{20,64}$' then return null; end if;

  select data into d from public.pos_docs
   where kind = 'order' and data->>'track' = t
   order by updated_at desc limit 1;

  if d is not null then
    its := case when jsonb_typeof(d->'items') = 'array' then d->'items' else '[]'::jsonb end;
    if coalesce(d->>'driver', '') <> '' then
      select split_part(coalesce(data->>'name', ''), ' ', 1) into dn
        from public.pos_docs where kind = 'driver' and id = d->>'driver';
    end if;
    return jsonb_build_object(
      'no', d->'no', 'status', d->>'status', 'type', d->>'type', 'table', d->'table',
      'items', coalesce((select jsonb_agg(jsonb_build_object('n', i->>'name', 'o', i->>'opt', 'q', i->'qty'))
                           from jsonb_array_elements(its) i where coalesce(i->>'void', 'false') <> 'true'), '[]'::jsonb),
      'total', greatest(0, coalesce((select sum((i->>'price')::numeric * (i->>'qty')::numeric)
                           from jsonb_array_elements(its) i
                          where coalesce(i->>'void', 'false') <> 'true'
                            and i->>'price' ~ '^-?[0-9.]+$' and i->>'qty' ~ '^-?[0-9.]+$'), 0)
                        - case when d->>'disc' ~ '^[0-9.]+$' then (d->>'disc')::numeric else 0 end),
      'created', d->'created', 'accepted', d->'accepted', 'readyAt', d->'readyAt', 'outAt', d->'outAt',
      'closed', d->'closed', 'eta', d->'eta', 'schedAt', d->'schedAt',
      'driver', dn, 'reason', d->'cancel'->>'reason', 'cancelAt', d->'cancel'->'at');
  end if;

  -- sent from the website but not yet opened by the cashier
  select created_at, data into w from public.web_orders
   where data->>'track' = t order by created_at desc limit 1;
  if found then
    return jsonb_build_object(
      'status', 'sent',
      'type', case w.data->>'mode' when 'Delivery' then 'delivery' when 'Dine-in' then 'table' else 'takeaway' end,
      'created', (extract(epoch from w.created_at) * 1000)::bigint,
      'total', w.data->'total',
      'items', coalesce((select jsonb_agg(jsonb_build_object('n', i->>'name', 'o', i->>'opt', 'q', i->'qty'))
                           from jsonb_array_elements(case when jsonb_typeof(w.data->'items') = 'array' then w.data->'items' else '[]'::jsonb end) i
                          where jsonb_typeof(i) = 'object'), '[]'::jsonb));
  end if;
  return null;
end $$;
revoke all on function public.track_order(text) from public;
grant execute on function public.track_order(text) to anon, authenticated;

select 'Tracking update done ✅' as result;
