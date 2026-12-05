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
                           from jsonb_array_elements(its) i where coalesce(i->>'void', 'false') = 'false'), '[]'::jsonb),
      'total', greatest(0, coalesce((select sum((i->>'price')::numeric * (i->>'qty')::numeric)
                           from jsonb_array_elements(its) i
                          where coalesce(i->>'void', 'false') = 'false'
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
