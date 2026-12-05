-- Bait Al Muhajir Restaurant – Driver app update (safe to run again)
-- Each driver gets a private link. On it he sees only his own deliveries
-- and taps "Delivered". The POS then closes the order and counts the cash as "with driver".

-- 1) "Delivered" taps from drivers wait here until a POS screen picks them up
create table if not exists public.driver_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  driver_id text not null,
  order_id text not null,
  kind text not null default 'delivered',
  processed boolean not null default false
);
create index if not exists driver_events_waiting on public.driver_events (created_at) where processed = false;
create index if not exists driver_events_driver on public.driver_events (driver_id, created_at);
alter table public.driver_events enable row level security;
drop policy if exists "staff read driver events" on public.driver_events;
drop policy if exists "staff update driver events" on public.driver_events;
create policy "staff read driver events" on public.driver_events for select to authenticated using ((select public.is_staff()));
create policy "staff update driver events" on public.driver_events for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));
revoke all on public.driver_events from anon;
grant select, update on public.driver_events to authenticated;
do $$ begin
  begin alter publication supabase_realtime add table public.driver_events; exception when duplicate_object then null; when undefined_object then null; end;
end $$;

-- 2) order total, the same way the POS counts it (dishes not removed, minus discount)
create or replace function public.order_total(d jsonb) returns numeric
language sql immutable set search_path = public as $$
  select greatest(0, coalesce((select sum((i->>'price')::numeric * (i->>'qty')::numeric)
                                 from jsonb_array_elements(case when jsonb_typeof(d->'items') = 'array' then d->'items' else '[]'::jsonb end) i
                                where jsonb_typeof(i) = 'object' and coalesce(i->>'void', 'false') = 'false'
                                  and i->>'price' ~ '^-?[0-9.]+$' and i->>'qty' ~ '^-?[0-9.]+$'), 0)
              - case when d->>'disc' ~ '^[0-9.]+$' then (d->>'disc')::numeric else 0 end)
$$;

-- 3) what the driver sees: his name, his open deliveries, today's count and the cash he holds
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

-- 4) the driver taps "Delivered"
create or replace function public.driver_done(k text, o text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  drv record; d jsonb;
begin
  if k is null or k !~ '^[A-Za-z0-9_-]{24,64}$' or o is null or length(o) > 80 then return jsonb_build_object('ok', false, 'msg', 'bad'); end if;
  select id, data into drv from public.pos_docs where kind = 'driver' and data->>'key' = k limit 1;
  if not found or coalesce(drv.data->>'active', 'true') = 'false' then return jsonb_build_object('ok', false, 'msg', 'link'); end if;
  select data into d from public.pos_docs where kind = 'order' and id = o;
  if d is null or d->>'driver' is distinct from drv.id then return jsonb_build_object('ok', false, 'msg', 'not yours'); end if;
  if d->>'status' not in ('ready', 'out') then return jsonb_build_object('ok', false, 'msg', 'status', 'status', d->>'status'); end if;
  if exists (select 1 from public.driver_events where order_id = o and driver_id = drv.id and not processed) then return jsonb_build_object('ok', true); end if;
  if (select count(*) from public.driver_events where driver_id = drv.id and created_at > now() - interval '1 minute') >= 20 then
    return jsonb_build_object('ok', false, 'msg', 'slow down');
  end if;
  insert into public.driver_events (driver_id, order_id) values (drv.id, o);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.driver_done(text, text) from public;
grant execute on function public.driver_done(text, text) to anon, authenticated;

select 'Driver app update done ✅' as result;
