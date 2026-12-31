-- Multiplies the SYNTHETIC demo organization into a gym with years of history, to time pages at a
-- realistic size. Development only; needs a superuser (it switches triggers off while copying).
--   psql <db> -v eras=9 -v crowd=4 -f scripts/perf/scale.sql
-- `eras`: copies moved back in time (former families). `crowd`: copies at today's dates (current families).
-- Every copied row gets the id md5(old id || copy number), so references between copied rows still line up.
\set ON_ERROR_STOP on
set session_replication_role = replica;
create temp table cfg as select :eras::int as eras, :crowd::int as crowd;

do $$
declare
  t text; k int; c record; sel text; cols text; shift_days int; span int; eras int; crowd int; n bigint;
  uuid_cols text[]; suffix_cols text[]; tabs text[];
begin
  if (select count(*) from organizations) <> 1 or exists (select 1 from people where not is_demo) then
    raise exception 'Refusing: this only runs on a database holding nothing but the demo organization';
  end if;
  select cfg.eras, cfg.crowd into eras, crowd from cfg;
  -- Tables reachable from people and sessions through foreign keys. Logins are not copied.
  with recursive fk as (
    select distinct conrelid::regclass::text child, confrelid::regclass::text parent from pg_constraint where contype = 'f'
  ), r(tab) as (
    values ('people'), ('schedule_sessions'), ('leads'), ('invoices'), ('payer_accounts'), ('households')
    union select fk.child from fk join r on fk.parent = r.tab where fk.child not in ('users', 'organizations')
  ) select array_agg(distinct tab) into tabs from r
    where to_regclass(tab) is not null and exists (select 1 from information_schema.columns x where x.table_name = tab and x.column_name = 'id' and x.udt_name = 'uuid');
  select ceil((max(starts_at)::date - min(starts_at)::date) / 7.0)::int * 7 + 7 into span from schedule_sessions;
  raise notice '% tables, one era is % days', array_length(tabs, 1), span;

  foreach t in array tabs loop
    execute format('create temp table src on commit preserve rows as select * from %I', t);
    select array_agg(a.attname::text) into uuid_cols
      from pg_constraint x join pg_attribute a on a.attrelid = x.conrelid and a.attnum = any(x.conkey)
      where x.contype = 'f' and x.conrelid = t::regclass and x.confrelid::regclass::text = any(tabs);
    uuid_cols := array_append(coalesce(uuid_cols, '{}'), 'id');
    -- Unique text columns that no copied id already makes unique.
    select coalesce(array_agg(distinct s.col), '{}') into suffix_cols from (
      select (select a.attname::text from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any(i.indkey::int2[]) and a.atttypid in ('text'::regtype, 'varchar'::regtype) order by a.attnum desc limit 1) col
      from pg_index i where i.indrelid = t::regclass and i.indisunique
        and not exists (select 1 from pg_attribute a where a.attrelid = i.indrelid and a.attnum = any(i.indkey::int2[]) and a.attname::text = any(uuid_cols))) s where s.col is not null;
    for k in 1 .. eras + crowd loop
      continue when k > eras and t = 'schedule_sessions';
      shift_days := case when k <= eras then k * span else 0 end;
      cols := ''; sel := '';
      for c in select column_name, udt_name from information_schema.columns where table_name = t and table_schema = 'public' and is_generated = 'NEVER' and is_identity = 'NO' and coalesce(column_default, '') not like 'nextval%' order by ordinal_position loop
        cols := cols || format(', %I', c.column_name);
        sel := sel || ', ' || case
          when c.column_name = any(uuid_cols) and not (k > eras and c.column_name in ('session_id', 'schedule_session_id', 'assessment_session_id', 'series_id')) then format('md5(%I::text || %L)::uuid', c.column_name, k)
          when c.column_name = any(suffix_cols) then format('%I || %L', c.column_name, '-c' || k)
          when c.udt_name in ('date') then format('%I - %s', c.column_name, shift_days)
          when c.udt_name in ('timestamptz') then format('%I - interval ''%s days''', c.column_name, shift_days)
          when t = 'schedule_sessions' and c.column_name in ('exclusive_coach', 'exclusive_resource') then 'false'
          when t = 'people' and c.column_name = 'last_name' then format('%I || %L', c.column_name, ' ' || chr(64 + k))
          when t = 'people' and c.column_name = 'email' then format('%L || %I', 'c' || k || '.', c.column_name)
          when t = 'memberships' and c.column_name = 'status' and k <= eras then '''cancelled'''
          when t = 'athletes' and c.column_name = 'active' and k <= eras then 'false'
          when t = 'invoices' and c.column_name = 'status' and k <= eras then 'case when status in (''open'', ''past_due'', ''draft'') then ''paid'' else status end'
          else format('%I', c.column_name) end;
      end loop;
      begin
        execute format('insert into %I (%s) select %s from src', t, substr(cols, 3), substr(sel, 3));
      exception when others then
        if k = 1 or k = eras + 1 then raise notice 'skipped % copy %: %', t, k, sqlerrm; end if;
      end;
    end loop;
    execute 'drop table src';
  end loop;
  -- Former families left: close memberships that the shift alone did not.
  update memberships set end_date = coalesce(end_date, start_date + 120), next_bill_date = null where status = 'cancelled' and end_date is null;
end $$;
set session_replication_role = default;
analyze;
