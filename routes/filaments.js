// src/routes/filaments.js — filament for sale (the site's "Filament" tab + Admin → Filament)
//   GET    /api/filaments                 → what's shown on the site (active only, no stock numbers)
//   GET    /api/filaments/admin           → everything, for the admin page
//   POST   /api/filaments/admin           → add one
//   PUT    /api/filaments/admin/:id       → change one
//   DELETE /api/filaments/admin/:id       → remove one
//   POST   /api/filaments/orders          → a customer places an order (cart → checkout)
//   GET    /api/filaments/admin/orders    → orders for the admin
//   PATCH  /api/filaments/admin/orders/:id → change status (stock moves only when confirmed / cancelled)
// Brand and type are typed as text in the admin form: a new name is added to
// filament_brands / filament_materials automatically.
import express from 'express';
import jwt from 'jsonwebtoken';
import { supabaseAdmin } from '../supabase.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { notifyFilamentOrder, confirmFilamentOrder } from '../services/notify.js';

const router = express.Router();
const LOW_STOCK = 5; // at or under this many spools the site says "few left"

const SELECT = `id, name, color_name, hex, price, wholesale_price, wholesale_min_qty, weight_g, diameter,
  stock, active, notes, sort, brand_id, material_id, created_at, updated_at,
  filament_brands(name), filament_materials(name)`;

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const money = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};
const int = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

function flat(r) {
  return {
    ...r,
    brand: r.filament_brands?.name || '',
    material: r.filament_materials?.name || '',
    filament_brands: undefined,
    filament_materials: undefined,
  };
}

// find a brand / type by name (any letter case) or add it
async function idFor(table, name) {
  const n = str(name, 60);
  if (!n) return null;
  const { data: found, error } = await supabaseAdmin.from(table).select('id').ilike('name', n.replace(/[%_\\]/g, '\\$&')).limit(1);
  if (error) throw error;
  if (found?.length) return found[0].id;
  const { data, error: e2 } = await supabaseAdmin.from(table).insert({ name: n }).select('id').single();
  if (e2) throw e2;
  return data.id;
}

async function rowFrom(body = {}) {
  const name = str(body.name, 80);
  if (!name) { const e = new Error('Name is required'); e.status = 400; throw e; }
  const hex = /^#[0-9a-f]{6}$/i.test(String(body.hex || '')) ? String(body.hex).toLowerCase() : '#ffffff';
  const wholesale_price = money(body.wholesale_price);
  return {
    name,
    color_name: str(body.color_name, 60),
    hex,
    price: money(body.price) ?? 0,
    wholesale_price,
    wholesale_min_qty: wholesale_price != null ? (int(body.wholesale_min_qty) || 10) : null,
    weight_g: int(body.weight_g) || 1000,
    diameter: [1.75, 2.85, 3].includes(Number(body.diameter)) ? Number(body.diameter) : 1.75,
    stock: int(body.stock) ?? 0,
    active: body.active !== false,
    notes: str(body.notes, 300) || null,
    sort: int(body.sort) ?? 0,
    brand_id: await idFor('filament_brands', body.brand),
    material_id: await idFor('filament_materials', body.material),
    updated_at: new Date().toISOString(),
  };
}

// ─────────── delivery settings ───────────
const DELIVERY_DEFAULT = { delivery_fee: 3, free_delivery_from: null };
async function deliverySettings() {
  try {
    const { data, error } = await supabaseAdmin.from('filament_settings').select('delivery_fee, free_delivery_from').eq('id', 1).maybeSingle();
    if (error) throw error;
    return data ? { delivery_fee: Number(data.delivery_fee), free_delivery_from: data.free_delivery_from === null ? null : Number(data.free_delivery_from) } : DELIVERY_DEFAULT;
  } catch {
    return DELIVERY_DEFAULT; // filament_delivery.sql not run yet
  }
}

// GET /api/filaments/settings — public: delivery fee for the cart
router.get('/settings', async (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json(await deliverySettings());
});

// ─────────── site ───────────
router.get('/', async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin.from('filament_products').select(SELECT)
      .eq('active', true).order('sort').order('name');
    if (error) throw error;
    res.set('Cache-Control', 'public, max-age=60');
    res.json((data || []).map(flat).map(({ stock, notes, active, sort, created_at, updated_at, ...r }) => ({
      ...r,
      notes,
      availability: stock <= 0 ? 'out' : stock <= LOW_STOCK ? 'low' : 'in',
      max_qty: Math.max(0, stock), // a customer can't put more than this in the cart
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────── admin ───────────
router.get('/admin', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const [items, brands, materials] = await Promise.all([
      supabaseAdmin.from('filament_products').select(SELECT).order('sort').order('name'),
      supabaseAdmin.from('filament_brands').select('id, name').order('name'),
      supabaseAdmin.from('filament_materials').select('id, name').order('name'),
    ]);
    if (items.error) throw items.error;
    res.json({ items: (items.data || []).map(flat), brands: brands.data || [], materials: materials.data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/admin', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const row = await rowFrom(req.body);
    const { data, error } = await supabaseAdmin.from('filament_products').insert(row).select(SELECT).single();
    if (error) throw error;
    res.status(201).json(flat(data));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.put('/admin/:id', authMiddleware, requireAdmin, async (req, res) => {
  try {
    // a small change (stock / shown) can come alone; anything else is a full save
    const keys = Object.keys(req.body || {});
    let row;
    if (keys.length && keys.every((k) => ['stock', 'active'].includes(k))) {
      row = { updated_at: new Date().toISOString() };
      if ('stock' in req.body) row.stock = int(req.body.stock) ?? 0;
      if ('active' in req.body) row.active = !!req.body.active;
    } else {
      row = await rowFrom(req.body);
    }
    const { data, error } = await supabaseAdmin.from('filament_products').update(row).eq('id', req.params.id).select(SELECT).single();
    if (error) throw error;
    res.json(flat(data));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete('/admin/:id', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const { error } = await supabaseAdmin.from('filament_products').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────── orders ───────────
// logged-in customers get the order on their account; guests can order too
function optionalAuth(req, res, next) {
  const token = String(req.headers.authorization || '').split(' ')[1];
  if (!token) return next();
  jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
    if (!err && decoded?.id) { req.id = decoded.id; req.email = decoded.email; }
    next();
  });
}

const ORDER_SELECT = `*, items:filament_order_items(id, filament_id, label, material, color_name, hex, weight_g, qty, unit_price, line_total)`;

router.post('/orders', optionalAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const delivery = b.delivery === 'pickup' ? 'pickup' : 'delivery';
    const info = {
      name: str(b.name, 80),
      phone: str(b.phone, 30),
      delivery,
      city: str(b.city, 60) || null,
      address: str(b.address, 300) || null,
      payment: ['cash', 'whish', 'neo'].includes(b.payment) ? b.payment : 'cash',
      note: str(b.note, 500) || null,
      email: req.email || str(b.email, 120) || null,
    };
    if (!info.name) return res.status(400).json({ error: 'name' });
    if (String(info.phone).replace(/\D/g, '').length < 7) return res.status(400).json({ error: 'phone' });
    if (delivery === 'delivery' && !info.address) return res.status(400).json({ error: 'address' });

    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60)
      .map((i) => ({ id: String(i?.id || ''), qty: int(i?.qty) || 0 }))
      .filter((i) => /^[0-9a-f-]{36}$/i.test(i.id) && i.qty > 0 && i.qty <= 9999);
    if (!items.length) return res.status(400).json({ error: 'empty' });

    // points as a discount: only on a customer's own account (the session may have expired)
    const usePoints = b.usePoints === true;
    if (usePoints && !req.id) return res.status(401).json({ error: 'login' });
    const { data, error } = await supabaseAdmin.rpc(usePoints ? 'filament_place_order_points' : 'filament_place_order', { p_user: req.id || null, p_info: info, p_items: items });
    if (error) {
      const m = /stock:([0-9a-f-]+):(\d+)/i.exec(error.message);
      if (m) return res.status(409).json({ error: 'stock', id: m[1], available: Number(m[2]) });
      if (/not_found/.test(error.message)) return res.status(409).json({ error: 'gone' });
      throw error;
    }

    const { data: order } = await supabaseAdmin.from('filament_orders').select(ORDER_SELECT).eq('id', data.id).single();
    if (order) {
      notifyFilamentOrder(order).catch(() => {});
      confirmFilamentOrder(order).catch(() => {});
    }
    res.status(201).json({ id: data.id, total: Number(data.total), subtotal: Number(data.subtotal ?? data.total), delivery_fee: Number(data.delivery_fee || 0), points_discount: Number(data.points_discount || 0), items: order?.items || [] });
  } catch (err) {
    console.error('filament order error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/admin/settings', authMiddleware, requireAdmin, async (req, res) => res.json(await deliverySettings()));

router.put('/admin/settings', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const fee = Number(req.body?.delivery_fee);
    const freeRaw = req.body?.free_delivery_from;
    const free = freeRaw === '' || freeRaw === null || freeRaw === undefined ? null : Number(freeRaw);
    if (!Number.isFinite(fee) || fee < 0 || fee > 1000) return res.status(400).json({ error: 'Invalid delivery fee' });
    if (free !== null && (!Number.isFinite(free) || free < 0 || free > 100000)) return res.status(400).json({ error: 'Invalid free-delivery amount' });
    const { error } = await supabaseAdmin.from('filament_settings')
      .upsert({ id: 1, delivery_fee: fee, free_delivery_from: free, updated_at: new Date().toISOString() });
    if (error) throw error;
    res.json(await deliverySettings());
  } catch (err) {
    res.status(500).json({ error: /filament_settings/.test(err.message) ? 'Run DB/filament_delivery.sql in Supabase first' : err.message });
  }
});

router.get('/admin/orders', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || '');
    let q = supabaseAdmin.from('filament_orders').select(ORDER_SELECT).order('created_at', { ascending: false }).limit(200);
    if (['new', 'confirmed', 'delivered', 'cancelled'].includes(status)) q = q.eq('status', status);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.patch('/admin/orders/:id', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const status = String(req.body?.status || '');
    const { error } = await supabaseAdmin.rpc('filament_set_order_status', {
      p_id: id, p_status: status, p_note: str(req.body?.admin_note, 300) || null,
    });
    if (error) {
      const m = /stock:(.+):(\d+)/.exec(error.message);
      if (m) return res.status(409).json({ error: 'stock', label: m[1], available: Number(m[2]) });
      if (/closed/.test(error.message)) return res.status(409).json({ error: 'closed' });
      if (/not_found/.test(error.message)) return res.status(404).json({ error: 'not_found' });
      if (/bad_status/.test(error.message)) return res.status(400).json({ error: 'bad_status' });
      throw error;
    }
    const { data } = await supabaseAdmin.from('filament_orders').select(ORDER_SELECT).eq('id', id).single();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
