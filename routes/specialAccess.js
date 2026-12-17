// Private tools (Admin → Private tools): only the people the admin adds can open them.
//   GET    /api/special-access/me?feature=separators   → { allowed }   (any logged-in user)
//   GET    /api/admin/special-access                   → { features, rows }   (admin)
//   POST   /api/admin/special-access  { email, feature, note } → row   (admin)
//   DELETE /api/admin/special-access/:id               (admin)
// Access is by email, so you can add someone before they make an account: it works as soon as
// they register / log in with that email. Admins can always open every private tool.
import express from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';
import { supabaseAdmin } from '../supabase.js';

export const FEATURES = {
  separators: { en: 'Toe separator editor', ar: 'محرّر فواصل الأصابع', path: '/private/separators' },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const cleanEmail = (e) => String(e || '').trim().toLowerCase().slice(0, 254);

async function isAdmin(userId) {
  const { data } = await supabaseAdmin.from('profiles').select('is_admin').eq('id', userId).maybeSingle();
  return !!data?.is_admin;
}

async function emailOf(req) {
  if (req.email) return cleanEmail(req.email);
  const { data } = await supabaseAdmin.from('profiles').select('email').eq('id', req.id).maybeSingle();
  return cleanEmail(data?.email);
}

// ---------------------------------------------------------------- for the tool page
export const specialAccessRouter = express.Router();

specialAccessRouter.get('/me', authMiddleware, async (req, res) => {
  const feature = String(req.query.feature || '');
  if (!FEATURES[feature]) return res.status(400).json({ error: 'Unknown tool' });
  try {
    if (await isAdmin(req.id)) return res.json({ allowed: true, admin: true });
    const email = await emailOf(req);
    // two plain lookups (no string-built filter): by account, then by email
    const base = () => supabaseAdmin.from('special_access').select('id, user_id').eq('feature', feature).limit(1);
    let { data, error } = await base().eq('user_id', req.id);
    if (error) throw error;
    if (!data?.length && email) ({ data, error } = await base().eq('email', email));
    if (error) throw error;
    const row = data?.[0];
    if (!row) return res.json({ allowed: false });
    await supabaseAdmin.from('special_access')
      .update({ user_id: row.user_id || req.id, last_used_at: new Date().toISOString() })
      .eq('id', row.id);
    res.json({ allowed: true });
  } catch (err) {
    console.error('special access check:', err.message);
    res.status(500).json({ error: 'Could not check access' });
  }
});

// ---------------------------------------------------------------- admin
export const adminSpecialAccessRouter = express.Router();
adminSpecialAccessRouter.use(authMiddleware, requireAdmin);

adminSpecialAccessRouter.get('/', async (req, res) => {
  try {
    const { data: rows, error } = await supabaseAdmin
      .from('special_access')
      .select('id, feature, email, user_id, note, created_at, last_used_at')
      .order('created_at', { ascending: false })
      .limit(2000);
    if (error) throw error;
    const emails = [...new Set((rows || []).map((r) => r.email))];
    const { data: profiles } = emails.length
      ? await supabaseAdmin.from('profiles').select('id, email, full_name').in('email', emails)
      : { data: [] };
    const byEmail = new Map((profiles || []).map((p) => [cleanEmail(p.email), p]));
    res.json({
      features: FEATURES,
      rows: (rows || []).map((r) => {
        const p = byEmail.get(r.email);
        return { ...r, hasAccount: !!(r.user_id || p), name: p?.full_name || '' };
      }),
    });
  } catch (err) {
    console.error('special access list:', err.message);
    res.status(500).json({ error: err.message });
  }
});

adminSpecialAccessRouter.post('/', async (req, res) => {
  const email = cleanEmail(req.body?.email);
  const feature = String(req.body?.feature || 'separators');
  const note = String(req.body?.note || '').trim().slice(0, 200) || null;
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email' });
  if (!FEATURES[feature]) return res.status(400).json({ error: 'Unknown tool' });
  try {
    const { data: prof } = await supabaseAdmin.from('profiles').select('id').ilike('email', email).maybeSingle();
    const { data, error } = await supabaseAdmin
      .from('special_access')
      .upsert({ feature, email, note, user_id: prof?.id || null, added_by: req.id }, { onConflict: 'feature,email' })
      .select('id, feature, email, user_id, note, created_at, last_used_at')
      .single();
    if (error) throw error;
    res.json({ ...data, hasAccount: !!prof, name: '' });
  } catch (err) {
    console.error('special access add:', err.message);
    res.status(500).json({ error: err.message });
  }
});

adminSpecialAccessRouter.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad id' });
  try {
    const { error } = await supabaseAdmin.from('special_access').delete().eq('id', id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('special access remove:', err.message);
    res.status(500).json({ error: err.message });
  }
});
