-- =====================================================================
-- 3DSTL Studio: كريدت هدية لكل حساب جديد (1000 نقطة افتراضياً)
-- أول ما ينعمل حساب جديد (auth.users) بينضاف الرصيد تلقائياً، وبتنكتب حركة «هدية التسجيل» بالسجل.
-- الكمية بتتغيّر من Admin → Studio Pricing (welcomeCredits)، و 0 = بلا هدية.
-- كل حساب بياخد الهدية مرة وحدة بس.
--
-- Run once in Supabase → SQL Editor (بعد studio_credits.sql). Safe to run again.
-- =====================================================================

-- ١) نوع حركة جديد بالسجل: welcome
alter table public.credit_ledger drop constraint if exists credit_ledger_kind_check;
alter table public.credit_ledger add constraint credit_ledger_kind_check
  check (kind in ('topup', 'download', 'admin', 'refund', 'welcome', 'order', 'discount', 'reward'));

-- ما في هديتين لنفس الحساب
create unique index if not exists credit_ledger_welcome_once on public.credit_ledger (user_id) where kind = 'welcome';

-- ٢) الدالة: بتعطي الهدية لحساب واحد (إذا ما أخدها قبل)
create or replace function public.credit_welcome(p_user uuid)
returns integer
language plpgsql security definer set search_path = public as $$
declare amt integer;
begin
  select coalesce((data->>'welcomeCredits')::integer, 1000) into amt from studio_settings where id = 1;
  amt := coalesce(amt, 1000);
  if amt <= 0 then return 0; end if;
  if exists (select 1 from credit_ledger where user_id = p_user and kind = 'welcome') then return 0; end if;
  perform credit_apply(p_user, amt, 'welcome', null, null, null, 'هدية التسجيل', null);
  return amt;
end $$;

revoke execute on function public.credit_welcome(uuid) from public, anon, authenticated;
grant execute on function public.credit_welcome(uuid) to service_role;

-- ٣) التريغر على الحسابات الجديدة — أي خطأ هون ما بيوقّف التسجيل أبداً
create or replace function public.on_new_user_welcome_credits()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public.credit_welcome(new.id);
  exception when others then
    raise warning 'welcome credits failed for %: %', new.id, sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists welcome_credits_on_signup on auth.users;
create trigger welcome_credits_on_signup
  after insert on auth.users
  for each row execute function public.on_new_user_welcome_credits();

-- ٤) (اختياري) إذا بدك تعطي الهدية كمان للحسابات الموجودة هلّق، شيل الـ -- عن السطر الجاي وشغّلو مرة وحدة:
-- select public.credit_welcome(id) from auth.users;
