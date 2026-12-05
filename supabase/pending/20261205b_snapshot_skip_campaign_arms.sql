-- Release backup before an update: skip campaign_arms (per-ride arm list, 160k rows) – it alone took ~9s and made
-- every backup hit the 8s limit ("הגיבוי נכשל ... statement timeout"). Everything else is still backed up as before.
create or replace function public.runner_snapshot(p_release bigint)
 returns integer language plpgsql security definer set search_path to 'public' as $function$
declare t text; n int := 0; res jsonb;
begin
  for t in select tablename from pg_tables where schemaname = 'public'
           and tablename not in ('campaign_targets', 'campaign_arms', 'processed_messages', 'activity_log', 'quote_sessions',
                                 'login_otps', 'wa_outbox', 'station_login_attempts', 'releases', 'release_live')
  loop
    if t = 'arm_auth' then
      select coalesce(jsonb_agg(to_jsonb(x)), '[]') into res from public.arm_auth x
      where x.key = 'creds' or x.key like 'app-state-sync-key-%';
    else
      execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]'') from public.%I x', t) into res;
    end if;
    insert into ops.release_backups (release_id, tbl, rows) values (p_release, t, res);
    n := n + 1;
  end loop;
  return n;
end $function$;
