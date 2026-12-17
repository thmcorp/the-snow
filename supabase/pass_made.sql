-- "Pass Made": during an ongoing storm, crews can mark that a pass was made at a
-- property part (not fully cleared yet). Stored as clears/clear_log.pass = true.
alter table clears add column if not exists pass boolean not null default false;
alter table clear_log add column if not exists pass boolean not null default false;

-- api(): save d.pass on the 'clear' action.
do $m$
declare v_def text; v_new text;
begin
  select pg_get_functiondef('public.api'::regproc) into v_def;
  if position('pass = excluded.pass' in v_def) = 0 then
    v_new := replace(v_def,
      $a$insert into clears(storm_id, prop_id, part, crew, ts, note)
        values (v_storm.id, d->>'prop_id', d->>'part', v_name, coalesce((d->>'ts')::timestamptz, now()), coalesce(d->>'note',''))
        on conflict (storm_id, prop_id, part) do update set note = excluded.note, crew = excluded.crew, ts = excluded.ts;$a$,
      $a$insert into clears(storm_id, prop_id, part, crew, ts, note, pass)
        values (v_storm.id, d->>'prop_id', d->>'part', v_name, coalesce((d->>'ts')::timestamptz, now()), coalesce(d->>'note',''), coalesce((d->>'pass')::boolean, false))
        on conflict (storm_id, prop_id, part) do update set note = excluded.note, crew = excluded.crew, ts = excluded.ts, pass = excluded.pass;$a$);
    v_new := replace(v_new,
      $a$insert into clear_log(storm_id, storm_name, prop_id, part, checked, crew, ts, note)
      values (v_storm.id, v_storm.name, d->>'prop_id', d->>'part', (d->>'checked')::boolean, v_name, coalesce((d->>'ts')::timestamptz, now()), coalesce(d->>'note',''));$a$,
      $a$insert into clear_log(storm_id, storm_name, prop_id, part, checked, crew, ts, note, pass)
      values (v_storm.id, v_storm.name, d->>'prop_id', d->>'part', (d->>'checked')::boolean, v_name, coalesce((d->>'ts')::timestamptz, now()), coalesce(d->>'note',''), coalesce((d->>'pass')::boolean, false) and (d->>'checked')::boolean);$a$);
    if v_new = v_def or position('pass = excluded.pass' in v_new) = 0 or position('note, pass)' in v_new) = 0 then raise exception 'api clear clause not found'; end if;
    execute v_new;
  end if;
end $m$;

-- crew_history() / my_logs(): include pass in each clearing row.
do $m$
declare f text; v_def text; v_new text;
begin
  foreach f in array array['public.crew_history', 'public.my_logs'] loop
    select pg_get_functiondef(f::regproc) into v_def;
    if position('''pass'', c.pass' in v_def) = 0 then
      v_new := replace(v_def, $a$'note', c.note,$a$, $a$'note', c.note, 'pass', c.pass,$a$);
      if v_new = v_def then raise exception '% clears clause not found', f; end if;
      execute v_new;
    end if;
  end loop;
end $m$;

-- Return trips: a pass is not a "couldn't fully clear", and a pass row itself is never a return trip.
create or replace function clear_return_trip() returns trigger
language plpgsql
set search_path = public
as $$
declare
  prev record;
begin
  if tg_table_name = 'clear_log' then
    if not coalesce(new.checked, false) then return new; end if;
  end if;
  if coalesce(new.note, '') <> '' or coalesce(new.pass, false) then new.was_note := ''; new.was_ts := null; new.was_crew := ''; return new; end if;
  select l.note, l.ts, l.crew into prev from clear_log l
    where l.storm_id = new.storm_id and l.prop_id = new.prop_id and l.part = new.part
      and l.checked and l.note <> '' and l.ts <= coalesce(new.ts, now())
    order by l.ts desc limit 1;
  if found then new.was_note := prev.note; new.was_ts := prev.ts; new.was_crew := prev.crew; else new.was_note := ''; new.was_ts := null; new.was_crew := ''; end if;
  return new;
end;
$$;
