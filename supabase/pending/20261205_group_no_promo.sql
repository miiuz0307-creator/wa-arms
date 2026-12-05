-- 1.34: groups that get rides WITHOUT the promo block ("🚨 ימים אחרונים לצירופים ..." to the end).
-- The production claim_target is kept untouched (renamed to claim_target_core); the new claim_target
-- calls it and only changes the text for groups listed in app_settings.no_promo_groups.
-- Additive: one new column, no data removed. Rollback: supabase/releases/1.34_rollback.sql

alter table public.app_settings add column if not exists no_promo_groups text[] not null default '{}';

alter function public.claim_target(uuid) rename to claim_target_core;

create function public.claim_target(p_arm uuid)
returns table(target_id bigint, campaign_id uuid, wa_group_id text, final_text text)
language sql security definer set search_path = public as $$
  select c.target_id, c.campaign_id, c.wa_group_id,
         case when exists (select 1
                             from public.campaign_targets t
                             join public.app_settings s on s.station_id = t.station_id
                            where t.id = c.target_id
                              and c.wa_group_id = any (s.no_promo_groups))
              then regexp_replace(c.final_text, '\s*\*?🚨 ימים אחרונים לצירופים.*$', '')
              else c.final_text end
    from public.claim_target_core(p_arm) c;
$$;

revoke all on function public.claim_target(uuid) from public, anon, authenticated;
grant execute on function public.claim_target(uuid) to service_role;

-- 8080 home station: סיירת בעל עגולה gets rides without the promo block
update public.app_settings set no_promo_groups = array['972539236511-1567164800@g.us']
 where station_id = 'b6b4d2f9-30fa-475a-86e2-de26002504de';
