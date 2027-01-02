-- =====================================================================
-- 3DSTL: النقاط الربحية على الطلبات
-- • الزبون يكسب نقاطاً عندما يصبح الطلب «تم التسليم» (أي بعد الدفع)، وتُسحب إذا تغيّرت الحالة أو أُلغي الطلب.
-- • النقاط المكتسبة تصلح للتحميل من الاستوديو وللخصم على الطلب القادم.
-- • النقاط الترحيبية والمشحونة تصلح للتحميل فقط (عمود earned يحفظ الجزء الصالح للخصم من الرصيد).
-- • التحميل يستهلك النقاط غير المكتسبة أولاً.
-- • النسب والحد الأقصى للخصم من Admin → Credits.
--
-- Run once in Supabase → SQL Editor, BEFORE deploying the new site (after studio_credits.sql, welcome_credits.sql,
-- filament_orders.sql, filament_delivery.sql). Safe to run again.
-- If you ever re-run studio_credits.sql, run this file again after it.
-- =====================================================================

-- ١) الإعدادات (سطر واحد)
create table if not exists public.loyalty_settings (
  id                  integer primary key default 1 check (id = 1),
  enabled             boolean not null default true,
  earn_rate           numeric(8,2) not null default 10 check (earn_rate >= 0),           -- نقاط لكل 1$ (استوديو ومتجر)
  earn_rate_filament  numeric(8,2) not null default 3 check (earn_rate_filament >= 0),   -- نقاط لكل 1$ (فيلامنت)
  points_per_dollar   integer not null default 200 check (points_per_dollar > 0),        -- كم نقطة = 1$ خصم (1000 = 5$)
  max_discount_pct    numeric(5,2) not null default 20 check (max_discount_pct between 0 and 100),
  updated_at          timestamptz not null default now()
);
insert into public.loyalty_settings (id) values (1) on conflict (id) do nothing;
alter table public.loyalty_settings enable row level security;

-- ٢) الأعمدة الجديدة
alter table public.credit_balances add column if not exists earned integer not null default 0;

alter table public.studio_orders add column if not exists final_price     numeric(10,2);   -- المبلغ النهائي قبل الخصم (يكتبه الأدمن)
alter table public.studio_orders add column if not exists use_points      boolean not null default false;
alter table public.studio_orders add column if not exists points_used     integer not null default 0;
alter table public.studio_orders add column if not exists points_discount numeric(10,2) not null default 0;
alter table public.studio_orders add column if not exists points_earned   integer not null default 0;

alter table public.filament_orders add column if not exists points_used     integer not null default 0;
alter table public.filament_orders add column if not exists points_discount numeric(10,2) not null default 0;
alter table public.filament_orders add column if not exists points_earned   integer not null default 0;

alter table public.orders add column if not exists points_earned integer not null default 0;

-- ٣) أنواع الحركات: order = نقاط طلب، discount = خصم على طلب، reward = نقاط من الإدارة تصلح للخصم
alter table public.credit_ledger drop constraint if exists credit_ledger_kind_check;
alter table public.credit_ledger add constraint credit_ledger_kind_check
  check (kind in ('topup', 'download', 'admin', 'refund', 'welcome', 'order', 'discount', 'reward'));

-- ٤) نفس الدالة القديمة، وتحدّث أيضاً الجزء الصالح للخصم (earned)
create or replace function public.credit_apply(
  p_user uuid, p_delta integer, p_kind text,
  p_tool text default null, p_hash text default null, p_ref text default null,
  p_note text default null, p_by uuid default null
) returns integer
language plpgsql security definer set search_path = public as $$
declare nb integer;
begin
  insert into credit_balances (user_id, balance) values (p_user, 0) on conflict (user_id) do nothing;
  update credit_balances
     set balance = balance + p_delta,
         earned = greatest(0, least(balance + p_delta,
                    earned + case when p_kind in ('order', 'discount', 'reward') then p_delta else 0 end)),
         updated_at = now()
   where user_id = p_user and balance + p_delta >= 0
  returning balance into nb;
  if nb is null then
    raise exception 'insufficient_credits';
  end if;
  insert into credit_ledger (user_id, delta, balance_after, kind, tool_id, design_hash, ref, note, created_by)
  values (p_user, p_delta, nb, p_kind, p_tool, p_hash, p_ref, p_note, p_by);
  return nb;
end $$;

-- ٥) دوال مساعدة
-- حركة نقاط لا توقف الطلب أبداً: لا تفعل شيئاً إذا حُذف الحساب، ولا تسحب أكثر من الرصيد
create or replace function public.loyalty_move(p_user uuid, p_delta integer, p_kind text, p_ref text, p_note text)
returns void language plpgsql security definer set search_path = public as $$
declare v_bal integer; v_delta integer := p_delta;
begin
  if p_user is null or coalesce(p_delta, 0) = 0 then return; end if;
  if not exists (select 1 from auth.users where id = p_user) then return; end if;
  if v_delta < 0 then
    select balance into v_bal from credit_balances where user_id = p_user for update;
    v_delta := greatest(v_delta, -coalesce(v_bal, 0));
    if v_delta = 0 then return; end if;
  end if;
  perform credit_apply(p_user, v_delta, p_kind, null, null, p_ref, p_note, null);
end $$;

-- كم نقطة تُكسب على هذا المبلغ
create or replace function public.loyalty_earn(p_amount numeric, p_filament boolean)
returns integer language sql stable security definer set search_path = public as $$
  select coalesce((select case when enabled
           then floor(greatest(coalesce(p_amount, 0), 0) * case when p_filament then earn_rate_filament else earn_rate end)::integer
           else 0 end from loyalty_settings where id = 1), 0);
$$;

-- يخصم نقاطاً من الزبون مقابل خصم على مبلغ، ضمن الحد الأقصى. يعيد النقاط المستعملة وقيمة الخصم
create or replace function public.loyalty_redeem(p_user uuid, p_amount numeric, p_ref text, out points integer, out discount numeric)
language plpgsql security definer set search_path = public as $$
declare s loyalty_settings%rowtype; v_earned integer;
begin
  points := 0; discount := 0;
  select * into s from loyalty_settings where id = 1;
  if p_user is null or not coalesce(s.enabled, false) or coalesce(p_amount, 0) <= 0 then return; end if;
  select earned into v_earned from credit_balances where user_id = p_user for update;
  discount := least(trunc(p_amount * s.max_discount_pct / 100, 2), trunc(coalesce(v_earned, 0)::numeric / s.points_per_dollar, 2));
  points := ceil(discount * s.points_per_dollar)::integer;
  if points <= 0 then points := 0; discount := 0; return; end if;
  perform credit_apply(p_user, -points, 'discount', null, null, p_ref, null, null);
end $$;

-- ٦) طلبات الاستوديو
create or replace function public.studio_orders_points()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'delivered' then perform loyalty_move(old.user_id, old.points_used, 'discount', old.id, 'إرجاع نقاط الخصم'); end if;
    return old;
  end if;

  if tg_op = 'UPDATE' then
    -- إرجاع نقاط الخصم: أُلغي الطلب، أو تغيّر الحساب المرتبط به
    if new.points_used > 0 and new.points_used = old.points_used
       and (new.status = 'cancelled' or new.user_id is distinct from old.user_id) then
      perform loyalty_move(old.user_id, old.points_used, 'discount', old.id, 'إرجاع نقاط الخصم');
      new.points_used := 0; new.points_discount := 0;
    end if;
    -- سحب النقاط المكتسبة: لم يعد الطلب مسلَّماً، أو تغيّر الحساب أو المبلغ
    if old.points_earned > 0
       and (new.status <> 'delivered' or new.user_id is distinct from old.user_id
            or new.final_price is distinct from old.final_price or new.points_discount <> old.points_discount) then
      perform loyalty_move(old.user_id, -old.points_earned, 'order', old.id, 'سحب نقاط الطلب');
      new.points_earned := 0;
    end if;
  end if;

  if new.status = 'delivered' and new.user_id is not null and new.final_price > 0 and new.points_earned = 0 then
    new.points_earned := loyalty_earn(new.final_price - new.points_discount, false);
    perform loyalty_move(new.user_id, new.points_earned, 'order', new.id, null);
  end if;
  return new;
end $$;
drop trigger if exists studio_orders_points_trg on public.studio_orders;
create trigger studio_orders_points_trg before update or delete on public.studio_orders
  for each row execute function public.studio_orders_points();

-- الأدمن يحفظ المبلغ النهائي (قبل الخصم)، وهل تُستعمل نقاط الزبون. الخصم يُحسب هنا، لا في المتصفح
create or replace function public.studio_set_final_price(p_id text, p_price numeric, p_use boolean)
returns void language plpgsql security definer set search_path = public as $$
declare o studio_orders%rowtype; v_points integer := 0; v_disc numeric := 0;
begin
  select * into o from studio_orders where id = p_id for update;
  if not found then raise exception 'not_found'; end if;
  if o.status = 'cancelled' then raise exception 'closed'; end if;
  -- لا تغيير
  if o.final_price is not distinct from p_price and o.use_points = p_use and (not p_use or o.points_used > 0) then return; end if;

  -- نبدأ من الصفر: نعيد نقاط الخصم السابق، ونسحب نقاط هذا الطلب إن سبق تسليمه (حتى لا تُستعمل خصماً عليه)
  if o.final_price is not null then
    perform loyalty_move(o.user_id, o.points_used, 'discount', o.id, 'إرجاع نقاط الخصم');
    update studio_orders set final_price = null, points_used = 0, points_discount = 0 where id = p_id;
  end if;
  if p_use then select r.points, r.discount into v_points, v_disc from loyalty_redeem(o.user_id, p_price, o.id) r; end if;
  update studio_orders
     set final_price = p_price, use_points = p_use, points_used = v_points, points_discount = v_disc, updated_at = now()
   where id = p_id;
end $$;

-- ٧) طلبات الفيلامنت
create or replace function public.filament_orders_points()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.points_used > 0 and new.status = 'cancelled' and old.status <> 'cancelled' then
    perform loyalty_move(old.user_id, old.points_used, 'discount', '#' || old.id, 'إرجاع نقاط الخصم');
    new.total := new.total + new.points_discount;
    new.points_used := 0; new.points_discount := 0;
  end if;
  if old.points_earned > 0 and new.status <> 'delivered' then
    perform loyalty_move(old.user_id, -old.points_earned, 'order', '#' || old.id, 'سحب نقاط الطلب');
    new.points_earned := 0;
  end if;
  -- النقاط على ثمن البكرات بعد الخصم، بدون التوصيل
  if new.status = 'delivered' and old.status <> 'delivered' and new.user_id is not null and new.points_earned = 0 then
    new.points_earned := loyalty_earn(coalesce(new.subtotal, new.total) - new.points_discount, true);
    perform loyalty_move(new.user_id, new.points_earned, 'order', '#' || new.id, null);
  end if;
  return new;
end $$;
drop trigger if exists filament_orders_points_trg on public.filament_orders;
create trigger filament_orders_points_trg before update on public.filament_orders
  for each row execute function public.filament_orders_points();

-- طلب فيلامنت مع خصم النقاط: الطلب والخصم معاً، أو لا شيء
create or replace function public.filament_place_order_points(p_user uuid, p_info jsonb, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r jsonb; v_points integer; v_disc numeric; v_id bigint;
begin
  r := filament_place_order(p_user, p_info, p_items);
  v_id := (r->>'id')::bigint;
  select x.points, x.discount into v_points, v_disc from loyalty_redeem(p_user, (r->>'subtotal')::numeric, '#' || v_id) x;
  if v_points > 0 then
    update filament_orders set points_used = v_points, points_discount = v_disc, total = total - v_disc where id = v_id;
    r := r || jsonb_build_object('total', (r->>'total')::numeric - v_disc);
  end if;
  return r || jsonb_build_object('points_used', v_points, 'points_discount', v_disc);
end $$;

-- ٨) طلبات المتجر (السلة متوقفة حالياً؛ النقاط جاهزة عندما تعود)
create or replace function public.shop_orders_points()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.points_earned > 0 and new.status <> 'delivered' then
    perform loyalty_move(old.user_id, -old.points_earned, 'order', left(old.id::text, 8), 'سحب نقاط الطلب');
    new.points_earned := 0;
  end if;
  if new.status = 'delivered' and old.status <> 'delivered' and new.user_id is not null and new.points_earned = 0 then
    new.points_earned := loyalty_earn(new.total_amount, false);
    perform loyalty_move(new.user_id, new.points_earned, 'order', left(new.id::text, 8), null);
  end if;
  return new;
end $$;
drop trigger if exists shop_orders_points_trg on public.orders;
create trigger shop_orders_points_trg before update on public.orders
  for each row execute function public.shop_orders_points();

-- ٩) الخادم وحده يستدعي هذه الدوال
revoke execute on function public.credit_apply(uuid, integer, text, text, text, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.loyalty_move(uuid, integer, text, text, text) from public, anon, authenticated;
revoke execute on function public.loyalty_earn(numeric, boolean) from public, anon, authenticated;
revoke execute on function public.loyalty_redeem(uuid, numeric, text) from public, anon, authenticated;
revoke execute on function public.studio_set_final_price(text, numeric, boolean) from public, anon, authenticated;
revoke execute on function public.filament_place_order_points(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.credit_apply(uuid, integer, text, text, text, text, text, uuid) to service_role;
grant execute on function public.studio_set_final_price(text, numeric, boolean) to service_role;
grant execute on function public.filament_place_order_points(uuid, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';
