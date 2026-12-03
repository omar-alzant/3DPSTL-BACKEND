-- 3DSTL: filament orders (cart → checkout on the Filament tab; Admin → Filament → Orders).
-- Run once in the Supabase SQL editor, AFTER filament_shop.sql.
--
-- Stock rule: placing an order only checks that the quantity is available.
-- The stock goes down when the admin CONFIRMS the order (or marks it delivered straight away),
-- and comes back if a confirmed order is cancelled.

create table if not exists public.filament_orders (
  id           bigint generated always as identity primary key,   -- order number shown to the customer
  user_id      uuid references auth.users(id) on delete set null,
  email        text,
  name         text not null,
  phone        text not null,
  delivery     text not null default 'delivery' check (delivery in ('delivery', 'pickup')),
  city         text,
  address      text,
  payment      text not null default 'cash' check (payment in ('cash', 'whish', 'neo')),
  note         text,
  total        numeric(10,2) not null default 0,
  status       text not null default 'new' check (status in ('new', 'confirmed', 'delivered', 'cancelled')),
  stock_taken  boolean not null default false,                     -- true once the spools were taken out of stock
  admin_note   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists filament_orders_status_idx on public.filament_orders (status, created_at desc);

create table if not exists public.filament_order_items (
  id           bigint generated always as identity primary key,
  order_id     bigint not null references public.filament_orders(id) on delete cascade,
  filament_id  uuid references public.filament_products(id) on delete set null,
  label        text not null,            -- brand + name at the time of the order
  material     text,
  color_name   text,
  hex          text,
  weight_g     integer,
  qty          integer not null check (qty > 0),
  unit_price   numeric(10,2) not null,
  line_total   numeric(10,2) not null
);
create index if not exists filament_order_items_order_idx on public.filament_order_items (order_id);

alter table public.filament_orders enable row level security;
alter table public.filament_order_items enable row level security;

-- Place an order: prices come from the database, quantities are checked against stock (stock is NOT changed).
-- p_items = [{ "id": "<filament uuid>", "qty": 3 }, ...]
-- Errors: 'empty', 'not_found:<id>', 'stock:<id>:<available>'
create or replace function public.filament_place_order(p_user uuid, p_info jsonb, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_order bigint;
  v_total numeric(10,2) := 0;
  v_line  record;
  v_f     record;
  v_unit  numeric(10,2);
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

  update filament_orders set total = v_total where id = v_order;
  return jsonb_build_object('id', v_order, 'total', v_total);
end $$;

-- Change an order's status and move stock:
--   new → confirmed / delivered : spools leave the stock (fails with 'stock:<label>:<available>' if not enough)
--   confirmed / delivered → cancelled : spools come back
-- Errors: 'not_found', 'bad_status', 'closed' (a cancelled order can't be reopened)
create or replace function public.filament_set_order_status(p_id bigint, p_status text, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_o  filament_orders%rowtype;
  v_i  record;
  v_st integer;
begin
  if p_status not in ('new', 'confirmed', 'delivered', 'cancelled') then raise exception 'bad_status'; end if;
  select * into v_o from filament_orders where id = p_id for update;
  if not found then raise exception 'not_found'; end if;
  if v_o.status = 'cancelled' and p_status <> 'cancelled' then raise exception 'closed'; end if;

  -- take the spools out of stock
  if p_status in ('confirmed', 'delivered') and not v_o.stock_taken then
    for v_i in select * from filament_order_items where order_id = p_id and filament_id is not null loop
      select stock into v_st from filament_products where id = v_i.filament_id for update;
      if v_st is null or v_st < v_i.qty then
        raise exception 'stock:%:%', v_i.label || coalesce(' ' || v_i.color_name, ''), coalesce(v_st, 0);
      end if;
      update filament_products set stock = stock - v_i.qty, updated_at = now() where id = v_i.filament_id;
    end loop;
    v_o.stock_taken := true;
  end if;

  -- give them back
  if p_status in ('cancelled', 'new') and v_o.stock_taken then
    update filament_products p set stock = p.stock + i.qty, updated_at = now()
    from filament_order_items i where i.order_id = p_id and i.filament_id = p.id;
    v_o.stock_taken := false;
  end if;

  update filament_orders
     set status = p_status, stock_taken = v_o.stock_taken, updated_at = now(),
         admin_note = coalesce(p_note, admin_note)
   where id = p_id;
  return jsonb_build_object('id', p_id, 'status', p_status, 'stock_taken', v_o.stock_taken);
end $$;

-- only the backend (service role) may call these
revoke all on function public.filament_place_order(uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.filament_set_order_status(bigint, text, text) from public, anon, authenticated;
