-- Bait Al Muhajir – update: dishes removed from an order (with a reason) were still counted by the server.
-- Fixes: the driver page's cash to collect, and the customer tracking page's dishes and total.
-- Safe: it only replaces three functions. No table or row is changed. Safe to run again.
-- Run once in Supabase → SQL Editor → New query → paste all → Run.

create or replace function public.order_total(d jsonb) returns numeric
language sql immutable set search_path = public as $$
  select greatest(0, coalesce((select sum((i->>'price')::numeric * (i->>'qty')::numeric)
                                 from jsonb_array_elements(case when jsonb_typeof(d->'items') = 'array' then d->'items' else '[]'::jsonb end) i
                                where jsonb_typeof(i) = 'object' and coalesce(i->>'void', 'false') = 'false'
                                  and i->>'price' ~ '^-?[0-9.]+$' and i->>'qty' ~ '^-?[0-9.]+$'), 0)
              - case when d->>'disc' ~ '^[0-9.]+$' then (d->>'disc')::numeric else 0 end)
$$;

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

create or replace function public.driver_me(k text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  drv record; jobs jsonb; n_today int; cash numeric; day0 bigint;
begin
  if k is null or k !~ '^[A-Za-z0-9_-]{24,64}$' then return jsonb_build_object('ok', false); end if;
  select id, data into drv from public.pos_docs where kind = 'driver' and data->>'key' = k limit 1;
  if not found or coalesce(drv.data->>'active', 'true') = 'false' then return jsonb_build_object('ok', false); end if;
  day0 := (extract(epoch from (date_trunc('day', now() at time zone 'Asia/Dubai') at time zone 'Asia/Dubai')) * 1000)::bigint;

  select coalesce(jsonb_agg(j order by (j->>'pri')::int, (j->>'sort')::bigint), '[]'::jsonb) into jobs from (
    select jsonb_build_object(
      'id', p.id, 'no', p.data->'no',
      'status', case when exists (select 1 from public.driver_events e where e.order_id = p.id and e.driver_id = drv.id and not e.processed) then 'sent' else p.data->>'status' end,
      'name', p.data->'cust'->>'name', 'phone', p.data->'cust'->>'phone',
      'addr', p.data->'cust'->>'addr', 'loc', p.data->'cust'->>'loc',
      'note', p.data->>'note', 'total', public.order_total(p.data), 'changeFor', p.data->'changeFor',
      'card', coalesce(p.data->>'dpay', '') = 'Card',
      'paid', case when p.data->'prepaid'->>'amt' ~ '^[0-9.]+$' then (p.data->'prepaid'->>'amt')::numeric else 0 end,
      'eta', p.data->'eta', 'outAt', p.data->'outAt', 'trip', p.data->'trip',
      'items', coalesce((select jsonb_agg(jsonb_build_object('n', i->>'name', 'o', i->>'opt', 'q', i->'qty'))
                           from jsonb_array_elements(case when jsonb_typeof(p.data->'items') = 'array' then p.data->'items' else '[]'::jsonb end) i
                          where jsonb_typeof(i) = 'object' and coalesce(i->>'void', 'false') = 'false'), '[]'::jsonb),
      'pri', case p.data->>'status' when 'out' then 0 when 'ready' then 1 else 2 end,
      'sort', coalesce((p.data->>'outAt')::bigint, (p.data->>'created')::bigint, 0)) j
    from public.pos_docs p
    where p.kind = 'order' and p.updated_at > now() - interval '3 days'
      and p.data->>'driver' = drv.id and p.data->>'type' = 'delivery'
      and p.data->>'status' in ('open', 'ready', 'out')
  ) x;

  select count(*) filter (where (p.data->>'closed')::bigint >= day0),
         coalesce(sum(greatest(0, public.order_total(p.data) - case when p.data->'prepaid'->>'amt' ~ '^[0-9.]+$' then (p.data->'prepaid'->>'amt')::numeric else 0 end)) filter (where coalesce(p.data->>'settled', 'false') <> 'true'), 0)
    into n_today, cash
    from public.pos_docs p
   where p.kind = 'order' and p.updated_at > now() - interval '7 days'
     and p.data->>'driver' = drv.id and p.data->>'type' = 'delivery' and p.data->>'status' = 'done'
     and p.data->>'closed' ~ '^[0-9]+$';

  return jsonb_build_object('ok', true, 'name', drv.data->>'name', 'jobs', jobs, 'today', n_today, 'cash', cash);
end $$;
revoke all on function public.driver_me(text) from public;
grant execute on function public.driver_me(text) to anon, authenticated;

select 'Removed-dishes fix done ✅' as result;
