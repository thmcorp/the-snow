-- Trucks taken home with salt still in the sander. The driver can clock out;
-- the truck stays flagged until someone logs it emptied.
create table if not exists truck_flags (
  id uuid primary key,
  truck text not null,
  crew text not null,
  note text not null default '',
  run_id uuid,
  ts timestamptz not null default now(),
  cleared_at timestamptz,
  cleared_by text,
  empty_fill uuid
);
alter table truck_flags enable row level security;
-- Fill-ups done ahead of time for a specific truck (owner "Mark full").
alter table fills add column if not exists truck text;
-- Paused shifts: the shift stays open; paused_sec is time off the clock (left out of hours).
alter table runs add column if not exists paused_at timestamptz;
alter table runs add column if not exists paused_sec integer not null default 0;
-- Truck the driver picked at clock-in.
alter table runs add column if not exists truck text;

create or replace function truck_flag(p_name text, p_pin text, p_action text, p_data jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  s settings;
  v_name text := trim(coalesce(p_name, ''));
  d jsonb := coalesce(p_data, '{}'::jsonb);
  v_owner boolean;
begin
  select * into s from settings where id = 1;
  if s is null or p_pin is null then raise exception 'bad_pin'; end if;
  v_owner := crypt(p_pin, s.owner_pin) = s.owner_pin;
  if not (v_owner or crypt(p_pin, s.crew_pin) = s.crew_pin) then raise exception 'bad_pin'; end if;
  if v_name = '' then raise exception 'name_required'; end if;

  if p_action = 'truck_list' then
    return (select coalesce(jsonb_agg(to_jsonb(t) order by t.ts), '[]') from truck_flags t
            where t.cleared_at is null and (v_owner or lower(trim(t.crew)) = lower(v_name)));
  elsif p_action = 'trucks' then
    if not v_owner then raise exception 'owner_only'; end if;
    return jsonb_build_object(
      'runs', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'crew', r.crew, 'truck', r.truck, 'started', r.started, 'ended', r.ended,
                 'fills', (select coalesce(jsonb_agg(jsonb_build_object('kind', f.kind, 'yard', f.yard, 'bags', f.bags, 'note', f.note, 'ts', f.ts) order by f.ts), '[]') from fills f where f.run_id = r.id))
               order by r.started desc), '[]')
               from (select * from runs where truck is not null and truck <> 'none' order by started desc limit 300) r),
      'flags', (select coalesce(jsonb_agg(to_jsonb(t) order by t.ts desc), '[]') from (select * from truck_flags order by ts desc limit 200) t));
  elsif p_action = 'truck_full' then
    -- Trucks whose latest ahead-of-time fill came after the last shift that used them.
    return (select coalesce(jsonb_object_agg(f.truck, jsonb_build_object('id', f.id, 'crew', f.crew, 'kind', f.kind, 'bags', f.bags, 'yard', f.yard, 'ts', f.ts)), '{}')
            from (select distinct on (truck) * from fills where truck is not null and run_id is null order by truck, ts desc) f
            where not exists (select 1 from runs r where r.truck = f.truck and r.started > f.ts));
  elsif p_action = 'truck_fill' then
    if not v_owner then raise exception 'owner_only'; end if;
    insert into fills(id, crew, kind, bags, yard, run_id, ts, note, truck)
      values ((d->>'id')::uuid, v_name, d->>'kind', nullif(d->>'bags','')::int, d->>'yard', null,
              coalesce((d->>'ts')::timestamptz, now()), left('Filled ahead · Truck ' || coalesce(d->>'truck',''), 500), left(d->>'truck', 60))
      on conflict (id) do nothing;
  elsif p_action = 'run_fill_truck' then
    -- Tag a fill-up / empty with the truck the driver is in.
    update fills set truck = left(d->>'truck', 60)
      where id = (d->>'id')::uuid and run_id is not null and (v_owner or lower(trim(crew)) = lower(v_name));
  elsif p_action = 'run_fill_note' then
    -- Sander fill-up detail: "Full" or "Top off · 1.5 yd".
    update fills set note = left(coalesce(d->>'note',''), 500)
      where id = (d->>'id')::uuid and (v_owner or lower(trim(crew)) = lower(v_name));
  elsif p_action = 'run_pause' then
    update runs set paused_at = coalesce((d->>'ts')::timestamptz, now())
      where id = (d->>'id')::uuid and ended is null and paused_at is null and (v_owner or lower(trim(crew)) = lower(v_name));
  elsif p_action = 'run_resume' then
    update runs set paused_sec = paused_sec + greatest(0, extract(epoch from (coalesce((d->>'ts')::timestamptz, now()) - paused_at)))::int, paused_at = null
      where id = (d->>'id')::uuid and paused_at is not null and (v_owner or lower(trim(crew)) = lower(v_name));
  elsif p_action = 'run_info' then
    if not v_owner then raise exception 'owner_only'; end if;
    return (select coalesce(jsonb_object_agg(r.id::text, jsonb_build_object('truck', r.truck, 'paused_at', r.paused_at, 'paused_sec', r.paused_sec)), '{}') from runs r
            where r.ended is null and r.started > now() - interval '7 days');
  elsif p_action = 'last_shifts' then
    -- Owner Crew page: each person's latest shift in the last 30 days.
    if not v_owner then raise exception 'owner_only'; end if;
    return (select coalesce(jsonb_agg(to_jsonb(x) order by coalesce(x.ended, x.started) desc), '[]') from (
              select distinct on (lower(trim(r.crew))) r.id, r.crew, r.started, r.ended, r.paused_at, r.paused_sec, r.truck,
                     (select count(distinct e.prop_id) from salt_entries e where e.run_id = r.id) as stops
              from runs r where r.started > now() - interval '30 days' and r.crew not like '(merged%'
              order by lower(trim(r.crew)), r.started desc) x);
  elsif p_action = 'paused_secs' then
    return (select coalesce(jsonb_object_agg(r.id::text, r.paused_sec), '{}') from runs r
            where r.paused_sec > 0 and r.id::text in (select jsonb_array_elements_text(coalesce(d->'ids', '[]'::jsonb))));
  elsif p_action = 'run_trucks' then
    if not v_owner then raise exception 'owner_only'; end if;
    return (select coalesce(jsonb_object_agg(r.id::text, r.truck), '{}') from runs r
            where r.ended is null and r.truck is not null and r.started > now() - interval '24 hours');
  elsif p_action = 'run_truck' then
    update runs set truck = nullif(left(coalesce(d->>'truck',''), 60), '')
      where id = (d->>'id')::uuid and (v_owner or lower(trim(crew)) = lower(v_name));
  elsif p_action = 'truck_add' then
    insert into truck_flags(id, truck, crew, note, run_id, ts)
      values ((d->>'id')::uuid, left(d->>'truck', 60), v_name, left(coalesce(d->>'note',''), 500),
              nullif(d->>'run_id','')::uuid, coalesce((d->>'ts')::timestamptz, now()))
      on conflict (id) do nothing;
  elsif p_action = 'truck_clear' then
    update truck_flags set cleared_at = coalesce((d->>'ts')::timestamptz, now()), cleared_by = v_name,
                           empty_fill = nullif(d->>'fill_id','')::uuid
      where id = (d->>'id')::uuid and cleared_at is null and (v_owner or lower(trim(crew)) = lower(v_name));
  else
    raise exception 'bad_action';
  end if;
  return '{}'::jsonb;
end;
$$;

revoke all on function truck_flag(text, text, text, jsonb) from public;
grant execute on function truck_flag(text, text, text, jsonb) to anon, authenticated;
