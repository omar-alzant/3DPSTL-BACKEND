-- 3DSTL: filament for sale (wholesale) — the "Filament" tab on the site, managed from Admin → Filament.
-- Uses the existing filament_brands and filament_materials tables (brand + type).
-- Run once in the Supabase SQL editor.
create table if not exists public.filament_products (
  id                 uuid primary key default gen_random_uuid(),
  brand_id           uuid references public.filament_brands(id) on delete set null,
  material_id        uuid references public.filament_materials(id) on delete set null,
  name               text not null,                         -- product line, e.g. "PLA Matte", "Silk PLA+"
  color_name         text not null default '',              -- e.g. "Black", "أحمر"
  hex                text not null default '#ffffff',
  price              numeric(10,2) not null default 0,      -- price for one spool
  wholesale_price    numeric(10,2),                         -- price per spool from wholesale_min_qty spools
  wholesale_min_qty  integer,
  weight_g           integer not null default 1000,         -- spool weight
  diameter           numeric(4,2) not null default 1.75,
  stock              integer not null default 0,            -- spools in hand
  active             boolean not null default true,         -- shown on the site
  notes              text,
  sort               integer not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists filament_products_active_idx on public.filament_products (active, sort);

-- only the backend (service role) reads and writes it
alter table public.filament_products enable row level security;
