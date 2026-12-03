// src/routes/accounts.js — Admin → Accounts: كل الحسابات المسجّلة مع تفاصيلها (للأدمن فقط)
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { supabaseAdmin } from '../supabase.js';

const router = express.Router();

async function requireAdmin(req, res, next) {
  try {
    const { data } = await supabaseAdmin.from('profiles').select('is_admin').eq('id', req.id).maybeSingle();
    if (!data?.is_admin) return res.status(403).json({ error: 'Admin access only' });
    next();
  } catch {
    res.status(500).json({ error: 'Failed to verify admin status' });
  }
}
router.use(authMiddleware, requireAdmin);

/** كل مستخدمي Supabase Auth (صفحة صفحة) */
async function allAuthUsers() {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users || [];
    out.push(...users);
    if (users.length < 1000) break;
  }
  return out;
}

/** عدّاد حسب user_id من جدول (إذا الجدول مش موجود بيرجع فاضي) */
async function countBy(table, col = 'user_id') {
  try {
    const { data, error } = await supabaseAdmin.from(table).select(col).not(col, 'is', null).limit(50000);
    if (error) throw error;
    const m = new Map();
    for (const r of data || []) m.set(r[col], (m.get(r[col]) || 0) + 1);
    return m;
  } catch {
    return new Map();
  }
}

const providerOf = (u) => u.app_metadata?.provider || (u.app_metadata?.providers || [])[0] || 'email';

// GET /api/admin/accounts — القائمة كاملة مع ملخّص
let cache = { at: 0, value: null };
router.get('/', async (req, res) => {
  try {
    if (cache.value && Date.now() - cache.at < 30e3 && !req.query.fresh) return res.json(cache.value);
    const [users, profiles, balances, studio, filament, downloads] = await Promise.all([
      allAuthUsers(),
      supabaseAdmin.from('profiles').select('id, full_name, email, phone, avatar, is_admin').limit(50000).then((r) => r.data || []),
      supabaseAdmin.from('credit_balances').select('user_id, balance').limit(50000).then((r) => r.data || [], () => []),
      countBy('studio_orders'),
      countBy('filament_orders'),
      countBy('credit_downloads'),
    ]);
    const prof = new Map(profiles.map((p) => [p.id, p]));
    const bal = new Map(balances.map((b) => [b.user_id, b.balance]));
    const rows = users.map((u) => {
      const p = prof.get(u.id) || {};
      const meta = u.user_metadata || {};
      return {
        id: u.id,
        email: u.email || p.email || '',
        name: p.full_name || meta.full_name || meta.name || '',
        phone: p.phone || u.phone || '',
        avatar: p.avatar || meta.avatar_url || meta.picture || '',
        isAdmin: !!p.is_admin,
        provider: providerOf(u),
        confirmed: !!(u.email_confirmed_at || u.confirmed_at),
        createdAt: u.created_at,
        lastSignIn: u.last_sign_in_at || null,
        banned: !!(u.banned_until && new Date(u.banned_until) > new Date()),
        balance: bal.get(u.id) || 0,
        studioOrders: studio.get(u.id) || 0,
        filamentOrders: filament.get(u.id) || 0,
        downloads: downloads.get(u.id) || 0,
      };
    }).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const day = 864e5, now = Date.now();
    const summary = {
      total: rows.length,
      today: rows.filter((r) => now - new Date(r.createdAt) < day).length,
      week: rows.filter((r) => now - new Date(r.createdAt) < 7 * day).length,
      month: rows.filter((r) => now - new Date(r.createdAt) < 30 * day).length,
      confirmed: rows.filter((r) => r.confirmed).length,
      active30: rows.filter((r) => r.lastSignIn && now - new Date(r.lastSignIn) < 30 * day).length,
      withOrders: rows.filter((r) => r.studioOrders || r.filamentOrders).length,
      credits: rows.reduce((s, r) => s + r.balance, 0),
      providers: rows.reduce((m, r) => ({ ...m, [r.provider]: (m[r.provider] || 0) + 1 }), {}),
    };
    cache = { at: Date.now(), value: { summary, rows } };
    res.json(cache.value);
  } catch (err) {
    console.error('accounts list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/accounts/:id — تفاصيل حساب واحد
router.get('/:id', async (req, res) => {
  const id = String(req.params.id || '').slice(0, 60);
  try {
    const { data: au, error } = await supabaseAdmin.auth.admin.getUserById(id);
    if (error || !au?.user) return res.status(404).json({ error: 'Account not found' });
    const u = au.user;
    const safe = (p) => p.then((r) => r.data || [], () => []);
    const [profile, ledger, studio, filament, downloads, requests] = await Promise.all([
      supabaseAdmin.from('profiles').select('id, full_name, email, phone, avatar, is_admin, created_at').eq('id', id).maybeSingle().then((r) => r.data || {}),
      safe(supabaseAdmin.from('credit_ledger').select('id, delta, balance_after, kind, tool_id, ref, note, created_at').eq('user_id', id).order('created_at', { ascending: false }).limit(100)),
      safe(supabaseAdmin.from('studio_orders').select('id, status, tool_name, qty, estimate, created_at').eq('user_id', id).order('created_at', { ascending: false }).limit(100)),
      safe(supabaseAdmin.from('filament_orders').select('id, status, total, created_at').eq('user_id', id).order('created_at', { ascending: false }).limit(100)),
      safe(supabaseAdmin.from('credit_downloads').select('id, tool_name, label, charged, created_at, last_at').eq('user_id', id).order('last_at', { ascending: false }).limit(100)),
      safe(supabaseAdmin.from('credit_requests').select('id, credits, price, currency, method, status, created_at').eq('user_id', id).order('created_at', { ascending: false }).limit(50)),
    ]);
    const { data: b } = await supabaseAdmin.from('credit_balances').select('balance').eq('user_id', id).maybeSingle();
    const meta = u.user_metadata || {};
    res.json({
      id,
      email: u.email || profile.email || '',
      name: profile.full_name || meta.full_name || meta.name || '',
      phone: profile.phone || u.phone || '',
      avatar: profile.avatar || meta.avatar_url || meta.picture || '',
      isAdmin: !!profile.is_admin,
      provider: providerOf(u),
      confirmed: !!(u.email_confirmed_at || u.confirmed_at),
      createdAt: u.created_at,
      lastSignIn: u.last_sign_in_at || null,
      balance: b?.balance || 0,
      ledger, studio, filament, downloads, requests,
    });
  } catch (err) {
    console.error('account detail error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

export default router;
