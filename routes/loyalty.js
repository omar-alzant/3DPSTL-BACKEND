// src/routes/loyalty.js — reward points on orders (DB/loyalty.sql does the counting; this is only the settings)
//   GET /api/loyalty        → rates for the site ({ enabled: false } until loyalty.sql has been run)
//   PUT /api/loyalty/admin  → change them (Admin → Credits)
import express from 'express';
import { supabaseAdmin } from '../supabase.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';

const router = express.Router();
const FIELDS = 'enabled, earn_rate, earn_rate_filament, points_per_dollar, max_discount_pct';

export async function loyaltySettings() {
  const { data, error } = await supabaseAdmin.from('loyalty_settings').select(FIELDS).eq('id', 1).maybeSingle();
  if (error || !data) return { enabled: false };
  return {
    enabled: data.enabled,
    earn_rate: Number(data.earn_rate),
    earn_rate_filament: Number(data.earn_rate_filament),
    points_per_dollar: Number(data.points_per_dollar),
    max_discount_pct: Number(data.max_discount_pct),
  };
}

router.get('/', async (req, res) => {
  try {
    res.json(await loyaltySettings());
  } catch {
    res.json({ enabled: false });
  }
});

router.put('/admin', authMiddleware, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const n = (v, lo, hi) => (v !== '' && v !== null && Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : null);
    const row = {
      enabled: b.enabled === true,
      earn_rate: n(b.earn_rate, 0, 10000),
      earn_rate_filament: n(b.earn_rate_filament, 0, 10000),
      points_per_dollar: n(b.points_per_dollar, 1, 1e6),
      max_discount_pct: n(b.max_discount_pct, 0, 100),
    };
    if (Object.values(row).some((v) => v === null)) return res.status(400).json({ error: 'أرقام غير صالحة' });
    row.points_per_dollar = Math.round(row.points_per_dollar);
    const { error } = await supabaseAdmin.from('loyalty_settings').upsert({ id: 1, ...row, updated_at: new Date().toISOString() });
    if (error) throw error;
    res.json(await loyaltySettings());
  } catch (err) {
    res.status(500).json({ error: /loyalty_settings/.test(err.message) ? 'شغّل الملف DB/loyalty.sql في Supabase أولاً' : err.message });
  }
});

export default router;
