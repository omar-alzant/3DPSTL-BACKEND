// src/services/notify.js — email to the shop when a customer sends an order or a credit top-up request.
//
// Railway (Hobby plan) blocks SMTP ports, so emails go over HTTPS, in one of two ways:
//  A) the simplest: your own Gmail through a small Google Apps Script (see DB/gmail_notify_script.gs)
//     GMAIL_SCRIPT_URL — the script's web-app URL
//     NOTIFY_SECRET    — the same secret written in the script
//  B) Resend: RESEND_API_KEY — from resend.com (free plan is enough)
// Other Railway variables:
//   NOTIFY_EMAIL    — who receives the notifications (default 3dstl.lb@gmail.com)
//   MAIL_FROM       — sender (default "3DSTL Studio <onboarding@resend.dev>": works without a domain,
//                     but then Resend only delivers to the email you signed up with → sign up with NOTIFY_EMAIL)
//   SITE_URL        — the website, for the admin links (default https://www.3dpstl.com)
//
// A failed email never breaks the order: it is only logged.

const TO = () => process.env.NOTIFY_EMAIL || '3dstl.lb@gmail.com';
const FROM = () => process.env.MAIL_FROM || '3DSTL Studio <onboarding@resend.dev>';
const SITE = () => (process.env.SITE_URL || 'https://www.3dpstl.com').replace(/\/$/, '');

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function send({ to, subject, html, text, replyTo }) {
  const dest = to || TO();
  // A) Gmail via Google Apps Script
  const script = process.env.GMAIL_SCRIPT_URL;
  if (script) {
    try {
      const r = await fetch(script, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ secret: process.env.NOTIFY_SECRET || '', to: dest, subject, html, text, replyTo }),
        redirect: 'follow',
        signal: AbortSignal.timeout(15_000),
      });
      const out = await r.text().catch(() => '');
      if (!r.ok || !/"ok"\s*:\s*true/.test(out)) {
        console.error('notify: gmail script failed', r.status, out.slice(0, 200));
        return false;
      }
      return true;
    } catch (err) {
      console.error('notify: gmail script error', err.message);
      return false;
    }
  }

  // B) Resend
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn('notify: GMAIL_SCRIPT_URL / RESEND_API_KEY not set — email skipped:', subject);
    return false;
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM(), to: [dest], subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      console.error('notify: email failed', r.status, await r.text().catch(() => ''));
      return false;
    }
    return true;
  } catch (err) {
    console.error('notify: email error', err.message);
    return false;
  }
}

const table = (rows) =>
  `<table cellpadding="6" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">${rows
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `<tr><td style="color:#666;white-space:nowrap;vertical-align:top">${esc(k)}</td><td><b>${v}</b></td></tr>`)
    .join('')}</table>`;

const button = (href, label) =>
  `<p><a href="${href}" style="display:inline-block;background:#6a4dff;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-family:Arial,sans-serif">${esc(label)}</a></p>`;

// إعدادات التصميم بدون الصور (data:...) — للعرض في الإيميل فقط
const designSummary = (params = {}) =>
  Object.entries(params)
    .filter(([, v]) => !(typeof v === 'string' && v.startsWith('data:')) && v !== '' && v !== null && typeof v !== 'object')
    .slice(0, 40)
    .map(([k, v]) => `${esc(k)}: ${esc(v)}`)
    .join('<br>');

/** طلب طباعة جديد من الـ Studio */
export function notifyStudioOrder(o) {
  const est = o.estimate || {};
  const hasImage = Object.values(o.params || {}).some((v) => typeof v === 'string' && v.startsWith('data:'));
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif">
    <h2 style="margin:0 0 8px">طلب طباعة جديد — ${esc(o.id)}</h2>
    ${table([
      ['الأداة', esc(o.tool_name || o.tool_id)],
      ['الاسم', esc(o.customer_name)],
      ['الهاتف', `<a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a> · <a href="https://wa.me/${esc(String(o.customer_phone).replace(/\D/g, ''))}">WhatsApp</a>`],
      ['العنوان', esc(o.customer_address)],
      ['الموقع', o.customer_location ? `<a href="${esc(o.customer_location)}">📍 افتح على الخريطة</a>` : ''],
      ['الكمية', esc(o.qty)],
      ['الوزن التقريبي', est.grams ? `${esc(est.grams)} غ` : ''],
      ['الوقت التقريبي', est.minutes ? `${esc(est.minutes)} د` : ''],
      ['السعر التقريبي', est.price ? `${esc(est.price)} ${esc(est.currency)}` : ''],
      ['المقاس', Array.isArray(o.size) ? `${o.size.map(esc).join(' × ')} مم` : ''],
      ['ملاحظات', esc(o.notes)],
      ['النقاط', o.use_points ? 'يريد استعمال نقاطه كخصم' : ''],
      ['الحساب', esc(o.email)],
    ])}
    ${hasImage ? '<p>📎 في التصميم صورة/شعار مرفوع — افتحه من لوحة الإدارة.</p>' : ''}
    ${button(`${SITE()}/admin/studio`, 'افتح الطلب في لوحة الإدارة')}
    <details><summary style="color:#666">إعدادات التصميم</summary><p style="font-size:12px;color:#444" dir="ltr">${designSummary(o.params)}</p></details>
  </div>`;
  return send({
    subject: `🖨️ طلب Studio جديد ${o.id} — ${o.customer_name} (${o.tool_name || o.tool_id})`,
    html,
    text: `طلب طباعة جديد ${o.id}\n${o.tool_name || o.tool_id}\n${o.customer_name} — ${o.customer_phone}\n${o.customer_address || ''}\n${o.customer_location || ''}\nالكمية: ${o.qty}\n${SITE()}/admin/studio`,
    replyTo: o.email || undefined,
  });
}

/** طلب شحن كريدت جديد (Whish / Neo) */
export function notifyCreditRequest(r) {
  const method = r.method === 'neo' ? 'Neo' : 'Whish Money';
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif">
    <h2 style="margin:0 0 8px">طلب شحن كريدت — ${esc(r.id)}</h2>
    ${table([
      ['الزبون', `${esc(r.full_name)} ${r.email ? `(${esc(r.email)})` : ''}`],
      ['الباقة', `${esc(Number(r.credits).toLocaleString())} كريدت`],
      ['المبلغ', `${esc(Number(r.price).toFixed(2))} ${esc(r.currency)}`],
      ['طريقة الدفع', method],
      ['رقم العملية', `<span dir="ltr">${esc(r.reference)}</span>`],
      ['المحوِّل', esc(r.sender)],
    ])}
    <p>⚠️ تأكد من وصول المبلغ في تطبيق ${method} قبل الموافقة.</p>
    ${button(`${SITE()}/admin/credits`, 'راجع الطلب ووافق')}
  </div>`;
  return send({
    subject: `💰 طلب شحن ${Number(r.credits).toLocaleString()} كريدت — ${Number(r.price).toFixed(2)} ${r.currency} عبر ${method}`,
    html,
    text: `طلب شحن ${r.id}\n${r.email}\n${r.credits} كريدت — ${r.price} ${r.currency}\n${method} — رقم العملية: ${r.reference}\n${SITE()}/admin/credits`,
    replyTo: r.email || undefined,
  });
}

// ─────────────────────────── shop orders ───────────────────────────

/** طلب جديد من المتجر — للمحل */
export function notifyShopOrder(order, items = [], email) {
  const lines = items
    .map((i) => `${esc(i.product_name)} ${i.size ? `(${esc(i.size)})` : ''} ${i.color ? `— ${esc(i.color)}` : ''} × ${esc(i.qty)} — $${esc(Number(i.price).toFixed(2))}`)
    .join('<br>');
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif">
    <h2 style="margin:0 0 8px">طلب جديد من المتجر — #${esc(order.id)}</h2>
    ${table([
      ['الاسم', esc(order.shipping_name)],
      ['الهاتف', `<a href="tel:${esc(order.shipping_phone)}">${esc(order.shipping_phone)}</a> · <a href="https://wa.me/${esc(String(order.shipping_phone || '').replace(/\D/g, ''))}">WhatsApp</a>`],
      ['العنوان', `${esc(order.shipping_address)} ${order.shipping_city ? `— ${esc(order.shipping_city)}` : ''}`],
      ['المنتجات', lines],
      ['المجموع', `$${esc(Number(order.total_amount).toFixed(2))}`],
      ['ملاحظات', esc(order.note)],
      ['الحساب', esc(email)],
    ])}
    ${button(`${SITE()}/admin/orders`, 'افتح الطلبات')}
  </div>`;
  return send({
    subject: `🛒 طلب جديد #${order.id} — ${order.shipping_name} — $${Number(order.total_amount).toFixed(2)}`,
    html,
    text: `طلب جديد #${order.id}\n${order.shipping_name} — ${order.shipping_phone}\n$${order.total_amount}\n${SITE()}/admin/orders`,
    replyTo: email || undefined,
  });
}

const PAY_AR = { cash: 'نقداً عند الاستلام', whish: 'Whish Money', neo: 'Neo' };
const filamentLines = (o) => (o.items || [])
  .map((i) => `${esc(i.qty)} × ${esc(i.label)} ${i.color_name ? `— ${esc(i.color_name)}` : ''} ${i.material ? `(${esc(i.material)})` : ''} — $${esc(Number(i.unit_price).toFixed(2))}`)
  .join('<br>');

/** طلب فيلامنت جديد — للمحل */
export function notifyFilamentOrder(o) {
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif">
    <h2 style="margin:0 0 8px">طلب فيلامنت جديد — #${esc(o.id)}</h2>
    ${table([
      ['الاسم', esc(o.name)],
      ['الهاتف', `<a href="tel:${esc(o.phone)}">${esc(o.phone)}</a> · <a href="https://wa.me/${esc(String(o.phone || '').replace(/\D/g, ''))}">WhatsApp</a>`],
      ['الاستلام', o.delivery === 'pickup' ? 'من المحل' : `توصيل — ${esc(o.address)} ${o.city ? `— ${esc(o.city)}` : ''}`],
      ['الدفع', esc(PAY_AR[o.payment] || o.payment)],
      ['البكرات', filamentLines(o)],
      ...(Number(o.delivery_fee) > 0 ? [['التوصيل', `$${esc(Number(o.delivery_fee).toFixed(2))}`]] : []),
      ...(Number(o.points_discount) > 0 ? [['خصم النقاط', `−$${esc(Number(o.points_discount).toFixed(2))} (${esc(o.points_used)} نقطة)`]] : []),
      ['المجموع', `$${esc(Number(o.total).toFixed(2))}`],
      ['ملاحظات', esc(o.note)],
      ['الحساب', esc(o.email)],
    ])}
    <p>ينقص المخزون فقط عند تأكيد الطلب.</p>
    ${button(`${SITE()}/admin/filament`, 'افتح طلبات الفيلامنت')}
  </div>`;
  return send({
    subject: `🧵 طلب فيلامنت #${o.id} — ${o.name} — $${Number(o.total).toFixed(2)}`,
    html,
    text: `طلب فيلامنت #${o.id}\n${o.name} — ${o.phone}\n$${o.total}\n${SITE()}/admin/filament`,
    replyTo: o.email || undefined,
  });
}

/** تأكيد طلب الفيلامنت للزبون (إذا عنده إيميل) */
export function confirmFilamentOrder(o) {
  return toCustomer(
    o.email,
    `✅ استلمنا طلب الفيلامنت #${o.id} — 3DSTL`,
    `شكراً ${esc(o.name)}، استلمنا طلبك!`,
    `${table([
      ['رقم الطلب', `#${esc(o.id)}`],
      ['البكرات', filamentLines(o)],
      ...(Number(o.delivery_fee) > 0 ? [['التوصيل', `$${esc(Number(o.delivery_fee).toFixed(2))}`]] : []),
      ...(Number(o.points_discount) > 0 ? [['خصم النقاط', `−$${esc(Number(o.points_discount).toFixed(2))} (${esc(o.points_used)} نقطة)`]] : []),
      ['المجموع', `$${esc(Number(o.total).toFixed(2))}`],
      ['الدفع', esc(PAY_AR[o.payment] || o.payment)],
    ])}
    <p>سنتواصل معك على ${esc(o.phone)} لتأكيد الطلب.</p>`,
    `استلمنا طلب الفيلامنت #${o.id} — المجموع $${o.total}. سنتواصل معك قريباً. 3DSTL`,
  );
}

// ─────────────────────────── to the customer ───────────────────────────

const customerShell = (title, body) => `<div dir="rtl" style="font-family:Arial,sans-serif;max-width:560px">
  <h2 style="margin:0 0 8px;color:#6a4dff">3DSTL</h2>
  <h3 style="margin:0 0 12px">${title}</h3>
  ${body}
  <p style="color:#666;font-size:13px;margin-top:20px">لأي سؤال، ردّ على هذا البريد أو راسلنا على 3dstl.lb@gmail.com<br>— فريق 3DSTL</p>
</div>`;

const toCustomer = (email, subject, title, body, text) =>
  email ? send({ to: email, subject, html: customerShell(title, body), text, replyTo: TO() }) : Promise.resolve(false);

/** تأكيد طلب المتجر للزبون */
export function confirmShopOrder(order, items = [], email) {
  const lines = items.map((i) => `${esc(i.product_name)} ${i.size ? `(${esc(i.size)})` : ''} × ${esc(i.qty)}`).join('<br>');
  return toCustomer(
    email,
    `✅ استلمنا طلبك #${order.id} — 3DSTL`,
    `شكراً ${esc(order.shipping_name)}، استلمنا طلبك!`,
    `${table([
      ['رقم الطلب', `#${esc(order.id)}`],
      ['المنتجات', lines],
      ['المجموع', `$${esc(Number(order.total_amount).toFixed(2))}`],
      ['التوصيل إلى', `${esc(order.shipping_address)} ${order.shipping_city ? `— ${esc(order.shipping_city)}` : ''}`],
    ])}
    <p>سنتواصل معك على ${esc(order.shipping_phone)} لتأكيد الطلب والتوصيل.</p>
    ${button(`${SITE()}/profile`, 'طلباتي')}`,
    `استلمنا طلبك #${order.id} — المجموع $${order.total_amount}. سنتواصل معك قريباً. 3DSTL`,
  );
}

/** تأكيد طلب الطباعة من الـ Studio للزبون */
export function confirmStudioOrder(o) {
  const est = o.estimate || {};
  return toCustomer(
    o.email,
    `✅ استلمنا طلب الطباعة ${o.id} — 3DSTL`,
    `شكراً ${esc(o.customer_name)}، استلمنا طلب الطباعة!`,
    `${table([
      ['رقم الطلب', esc(o.id)],
      ['التصميم', esc(o.tool_name || o.tool_id)],
      ['الكمية', esc(o.qty)],
      ['السعر التقريبي', est.price ? `${esc(est.price)} ${esc(est.currency)}` : ''],
    ])}
    <p>السعر تقريبي — سنتواصل معك على ${esc(o.customer_phone)} لتأكيد التفاصيل والسعر النهائي قبل الطباعة.</p>`,
    `استلمنا طلب الطباعة ${o.id}. سنتواصل معك قريباً. 3DSTL`,
  );
}

/** للزبون: طلب الطباعة جاهز (يرسله الأدمن من صفحة طلبات الاستوديو) */
export function readyStudioOrder(o, message) {
  const body = String(message || '').trim();
  return toCustomer(
    o.email,
    `🎉 طلبك ${o.id} جاهز — 3DSTL`,
    `${esc(o.customer_name)}، طلبك جاهز!`,
    `${body ? `<p style="white-space:pre-line">${esc(body)}</p>` : ''}
    ${table([
      ['رقم الطلب', esc(o.id)],
      ['التصميم', esc(o.tool_name || o.tool_id)],
      ['الكمية', esc(o.qty)],
    ])}`,
    body || `طلبك ${o.id} جاهز. 3DSTL`,
  );
}

/** تأكيد استلام طلب الشحن للزبون */
export function confirmCreditRequest(r) {
  return toCustomer(
    r.email,
    `⏳ استلمنا طلب شحن الكريدت ${r.id} — 3DSTL`,
    'استلمنا طلب الشحن ونراجعه',
    `${table([
      ['رقم الطلب', esc(r.id)],
      ['الباقة', `${esc(Number(r.credits).toLocaleString())} كريدت`],
      ['المبلغ', `${esc(Number(r.price).toFixed(2))} ${esc(r.currency)}`],
      ['رقم العملية', `<span dir="ltr">${esc(r.reference)}</span>`],
    ])}
    <p>بعد التأكد من وصول التحويل، يُضاف الرصيد إلى حسابك ويصلك بريد إلكتروني.</p>
    ${button(`${SITE()}/credits`, 'رصيدي')}`,
    `استلمنا طلب الشحن ${r.id} (${r.credits} كريدت). سنراجعه قريباً. 3DSTL`,
  );
}

/** نتيجة طلب الشحن للزبون: approved | rejected */
export function notifyCreditDecision(r, approved, balance) {
  return approved
    ? toCustomer(
        r.email,
        `🎉 أُضيف ${Number(r.credits).toLocaleString()} كريدت إلى حسابك — 3DSTL`,
        'تمّت الموافقة على طلب الشحن',
        `${table([
          ['رقم الطلب', esc(r.id)],
          ['الكريدت المضاف', `${esc(Number(r.credits).toLocaleString())}`],
          ['رصيدك الحالي', balance != null ? esc(Number(balance).toLocaleString()) : ''],
        ])}
        ${button(`${SITE()}/studio`, 'ابدأ التصميم')}`,
        `تمت الإضافة ${r.credits} كريدت إلى حسابك. رصيدك: ${balance ?? ''}. 3DSTL`,
      )
    : toCustomer(
        r.email,
        `طلب الشحن ${r.id} لم يُقبل — 3DSTL`,
        'لم نتمكن من تأكيد التحويل',
        `<p>لم نجد تحويلاً مطابقاً لطلب الشحن ${esc(r.id)} (رقم العملية <span dir="ltr">${esc(r.reference)}</span>).</p>
        ${r.admin_note ? `<p>ملاحظة: ${esc(r.admin_note)}</p>` : ''}
        <p>إذا كنت قد دفعت فعلاً، ردّ على هذا البريد مع صورة الإيصال وسنصحّح الأمر.</p>`,
        `طلب الشحن ${r.id} لم يُقبل. ردّ على هذا البريد مع الإيصال إذا كنت قد دفعت. 3DSTL`,
      );
}

// ─────────────────────────── monitoring ───────────────────────────

/** خطأ بالموقع (من متصفح زبون أو من السيرفر) */
export function notifyError(e) {
  const where = e.source === 'client' ? 'لدى الزبون (المتصفح)' : 'في الخادم';
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif">
    <h2 style="margin:0 0 8px">⚠️ حدث خطأ ${where}</h2>
    ${table([
      ['الخطأ', `<span dir="ltr">${esc(e.message)}</span>`],
      ['الصفحة', e.url ? `<span dir="ltr">${esc(e.url)}</span>` : ''],
      ['الجهاز', e.userAgent ? `<span dir="ltr" style="font-weight:normal;font-size:12px">${esc(e.userAgent)}</span>` : ''],
    ])}
    ${e.stack ? `<pre dir="ltr" style="font-size:11px;background:#f5f5f5;padding:8px;white-space:pre-wrap">${esc(String(e.stack).split('\n').slice(0, 8).join('\n'))}</pre>` : ''}
    <p style="color:#666;font-size:13px">إذا تكرّر الخطأ نفسه فلن يصلك بريد آخر إلا بعد 6 ساعات. كل التفاصيل في لوحة الإدارة.</p>
    ${button(`${SITE()}/admin/system`, 'افتح الأخطاء')}
  </div>`;
  return send({
    subject: `⚠️ خطأ في الموقع ${e.source === 'client' ? '(متصفح)' : '(خادم)'}: ${String(e.message).slice(0, 80)}`,
    html,
    text: `خطأ ${where}\n${e.message}\n${e.url || ''}\n${SITE()}/admin/system`,
  });
}

/** فشل الـ backup اليومي */
export function notifyBackupFailed(reason) {
  return send({
    subject: '❌ فشل الـ backup اليومي لقاعدة البيانات — 3DSTL',
    html: `<div dir="rtl" style="font-family:Arial,sans-serif">
      <h2 style="margin:0 0 8px">فشل الـ backup اليومي</h2>
      <p>السبب: <span dir="ltr">${esc(reason)}</span></p>
      <p>جرّب "Backup now" من لوحة الإدارة، أو نزّل نسخة يدوية بزر Backup.</p>
      ${button(`${SITE()}/admin/system`, 'افتح لوحة الإدارة')}
    </div>`,
    text: `فشل الـ backup اليومي: ${reason}`,
  });
}
