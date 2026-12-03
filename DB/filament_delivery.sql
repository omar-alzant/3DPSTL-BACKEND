-- =====================================================================
-- Filament shop: كلفة التوصيل
-- • إعداد واحد (id = 1): سعر التوصيل، ومن أي مجموع بيصير التوصيل مجاني (اختياري).
-- • كل طلب بيحفظ: مجموع البكرات (subtotal) + التوصيل (delivery_fee) = المجموع (total).
-- • الاستلام من المحل = توصيل مجاني.
-- Run once in Supabase → SQL Editor (بعد filament_orders.sql). Safe to run again.
-- =====================================================================

create table if not exists public.filament_settings (
  id                  integer primary key default 1 check (id = 1),
  delivery_fee        numeric(10,2) not null default 3 check (delivery_fee >= 0),
  free_delivery_from  numeric(10,2) check (free_delivery_from is null or free_delivery_from >= 0),
  updated_at          timestamptz not null default now()
);
insert into public.filament_settings (id) values (1) on conflict (id) do nothing;
alter table public.filament_settings enable row level security;

alter table public.filament_orders add column if not exists subtotal numeric(10,2);
alter table public.filament_orders add column if not exists delivery_fee numeric(10,2) not null default 0;
update public.filament_orders set subtotal = total where subtotal is null;

-- نفس الدالة القديمة، وزدنا عليها التوصيل (السعر من قاعدة البيانات، مش من المتصفح)
create or replace function public.filament_place_order(p_user uuid, p_info jsonb, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_order bigint;
  v_total numeric(10,2) := 0;
  v_fee   numeric(10,2) := 0;
  v_line  record;
  v_f     record;
  v_unit  numeric(10,2);
  v_set   filament_settings%rowtype;
begin
  if p_items is null or jsonb_array_length(p_items) = 0 then raise exception 'empty'; end if;

  insert into filament_orders (user_id, email, name, phone, delivery, city, address, payment, note)
  values (p_user, p_info->>'email', p_info->>'name', p_info->>'phone', coalesce(p_info->>'delivery', 'delivery'),
          p_info->>'city', p_info->>'address', coalesce(p_info->>'payment', 'cash'), p_info->>'note')
  returning id into v_order;

  for v_line in
    select (e->>'id')::uuid as id, sum((e->>'qty')::int)::int as qty
    from jsonb_array_elements(p_items) e group by 1
  loop
    select p.*, b.name as brand, m.name as material into v_f
    from filament_products p
    left join filament_brands b on b.id = p.brand_id
    left join filament_materials m on m.id = p.material_id
    where p.id = v_line.id and p.active;
    if not found then raise exception 'not_found:%', v_line.id; end if;
    if v_line.qty < 1 or v_line.qty > v_f.stock then raise exception 'stock:%:%', v_line.id, greatest(v_f.stock, 0); end if;

    v_unit := case when v_f.wholesale_price is not null and v_line.qty >= coalesce(v_f.wholesale_min_qty, 10)
                   then v_f.wholesale_price else v_f.price end;
    insert into filament_order_items (order_id, filament_id, label, material, color_name, hex, weight_g, qty, unit_price, line_total)
    values (v_order, v_f.id, trim(concat_ws(' ', v_f.brand, v_f.name)), v_f.material, v_f.color_name, v_f.hex, v_f.weight_g,
            v_line.qty, v_unit, v_unit * v_line.qty);
    v_total := v_total + v_unit * v_line.qty;
  end loop;

  -- التوصيل
  if coalesce(p_info->>'delivery', 'delivery') = 'delivery' then
    select * into v_set from filament_settings where id = 1;
    v_fee := coalesce(v_set.delivery_fee, 0);
    if v_set.free_delivery_from is not null and v_total >= v_set.free_delivery_from then v_fee := 0; end if;
  end if;

  update filament_orders set subtotal = v_total, delivery_fee = v_fee, total = v_total + v_fee where id = v_order;
  return jsonb_build_object('id', v_order, 'subtotal', v_total, 'delivery_fee', v_fee, 'total', v_total + v_fee);
end $$;
revoke all on function public.filament_place_order(uuid, jsonb, jsonb) from public, anon, authenticated;
