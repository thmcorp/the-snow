-- Approximate live location of drivers who are on the clock, for the owner's
-- "On the clock now" list. The app sends its GPS fix about once a minute while
-- the driver is on the clock and the app is open.
alter table sessions add column if not exists lat double precision;
alter table sessions add column if not exists lng double precision;
alter table sessions add column if not exists acc real;
alter table sessions add column if not exists pos_at timestamptz;

create or replace function crew_pos(p_name text, p_pin text, p_action text, p_data jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  s settings;
  d jsonb := coalesce(p_data, '{}'::jsonb);
begin
  select * into s from settings where id = 1;
  if s is null or p_pin is null then raise exception 'bad_pin'; end if;
  if not (crypt(p_pin, s.owner_pin) = s.owner_pin or crypt(p_pin, s.crew_pin) = s.crew_pin) then raise exception 'bad_pin'; end if;
  if p_action = 'set' then
    update sessions set lat = (d->>'lat')::double precision, lng = (d->>'lng')::double precision,
                        acc = (d->>'acc')::real, pos_at = now()
      where id = (d->>'session')::uuid and lower(trim(name)) = lower(trim(coalesce(p_name, '')));
  elsif p_action = 'clear' then
    update sessions set lat = null, lng = null, acc = null, pos_at = null
      where id = (d->>'session')::uuid and lower(trim(name)) = lower(trim(coalesce(p_name, '')));
  end if;
  return '{}'::jsonb;
end;
$$;

revoke all on function crew_pos(text, text, text, jsonb) from public;
grant execute on function crew_pos(text, text, text, jsonb) to anon, authenticated;
