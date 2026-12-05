-- Rollback 1.34: restore the original claim_target exactly (it was only renamed). The column stays (harmless).
drop function if exists public.claim_target(uuid);
alter function public.claim_target_core(uuid) rename to claim_target;
update public.app_settings set no_promo_groups = '{}';
