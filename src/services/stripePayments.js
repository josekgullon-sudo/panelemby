// Sondeo de pagos de Stripe (Checkout Sessions) para la pestaña Pagos
// y avisos al chat de Telegram del administrador.
// No interfiere con el bot de ventas: los checkouts con
// metadata.source=totalflix_bot se guardan aquí, pero el aviso lo sigue
// enviando telegram-ai (renovación/alta). Los Payment Links y el resto
// sí se avisan desde el panel, solo cuando aparecen por primera vez
// después de la importación inicial.

const fs = require('fs');
const Database = require('better-sqlite3');

const config = require('../config');
const db = require('../db/database');

const API = 'https://api.stripe.com/v1';
const TIME_ZONE = 'Europe/Madrid';
const BOT_SOURCE = 'totalflix_bot';
const PLAN_LABELS = {
  '1m': '1 mes',
  '3m': '3 meses',
  '6m': '6 meses',
  '12m': '1 año',
};

// En la importación inicial (y en sondeos siguientes) se avisa una sola vez
// de los pagos que no son del bot y se completaron desde esta fecha (Europe/Madrid).
// Los anteriores se guardan sin aviso.
const NOTIFY_SINCE_LOCAL = '2026-12-02T00:00:00';

function zonedLocalToUnix(localIso, timeZone) {
  const want = localIso.length === 19 ? localIso : `${localIso}:00`.slice(0, 19);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  function wall(ms) {
    const bag = {};
    for (const part of fmt.formatToParts(new Date(ms))) bag[part.type] = part.value;
    return `${bag.year}-${bag.month}-${bag.day}T${bag.hour}:${bag.minute}:${bag.second}`;
  }
  let t = Date.parse(`${want}Z`);
  for (let i = 0; i < 4; i += 1) {
    const delta = Date.parse(`${want}Z`) - Date.parse(`${wall(t)}Z`);
    t += delta;
    if (delta === 0) break;
  }
  return Math.floor(t / 1000);
}

function notifySinceUnix() {
  return zonedLocalToUnix(NOTIFY_SINCE_LOCAL, TIME_ZONE);
}

function inNotifyWindow(row) {
  const ts = Number(row.paid_at || row.created_at || 0);
  return ts >= notifySinceUnix();
}

function needsNotice(row, existing) {
  if (existing && existing.notified_at) return false;
  if (!shouldNotify(row)) return false;
  return inNotifyWindow(row);
}

const INSERT_SQL = `INSERT INTO stripe_payments (
  session_id, payment_intent_id, payment_link_id, payment_link_url,
  product_name, amount_cents, currency, customer_name, customer_email,
  status, payment_status, source, paid_at, created_at, metadata_json
) VALUES (
  @session_id, @payment_intent_id, @payment_link_id, @payment_link_url,
  @product_name, @amount_cents, @currency, @customer_name, @customer_email,
  @status, @payment_status, @source, @paid_at, @created_at, @metadata_json
)`;

const UPDATE_SQL = `UPDATE stripe_payments SET
  payment_intent_id=@payment_intent_id, payment_link_id=@payment_link_id,
  payment_link_url=COALESCE(@payment_link_url, payment_link_url),
  product_name=@product_name, amount_cents=@amount_cents, currency=@currency,
  customer_name=@customer_name, customer_email=@customer_email,
  status=@status, payment_status=@payment_status, source=@source,
  paid_at=@paid_at, created_at=@created_at, metadata_json=@metadata_json
WHERE session_id=@session_id`;

let deps = {
  fetchFn: (...args) => fetch(...args),
  sendTelegram: defaultSendTelegram,
  readOwnerChat: defaultReadOwnerChat,
};

function setIntegrations(partial) {
  deps = { ...deps, ...partial };
}

function formatAmount(cents, currency) {
  const code = String(currency || 'eur').toUpperCase();
  const value = (Number(cents) || 0) / 100;
  try {
    return new Intl.NumberFormat('es-ES', { style: 'currency', currency: code }).format(value);
  } catch {
    return `${value.toFixed(2).replace('.', ',')} ${code}`;
  }
}

function formatDateTimeMadrid(unixSec) {
  if (!unixSec && unixSec !== 0) return '—';
  const date = new Date(Number(unixSec) * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  const bag = {};
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  for (const part of parts) bag[part.type] = part.value;
  return `${bag.day}/${bag.month}/${bag.year} ${bag.hour}:${bag.minute}:${bag.second}`;
}

function paymentSource(session) {
  const meta = session && session.metadata ? session.metadata : {};
  if (meta.source === BOT_SOURCE) return BOT_SOURCE;
  if (session && session.payment_link) return 'payment_link';
  return 'stripe';
}

function customerFromSession(session) {
  const details = (session && session.customer_details) || {};
  const collected = (session && session.collected_information) || {};
  const name = details.name || details.individual_name || collected.individual_name || '';
  const email = details.email || session.customer_email || '';
  return { name: String(name || '').trim(), email: String(email || '').trim() };
}

function productFromSession(session) {
  const items = (session && session.line_items && session.line_items.data) || [];
  const names = items.map((item) => item.description).filter(Boolean);
  if (names.length) return names.join(', ');
  const meta = (session && session.metadata) || {};
  if (meta.source === BOT_SOURCE) {
    const plan = PLAN_LABELS[meta.plan] || meta.plan || 'IPTV';
    const conn = meta.connections ? `${meta.connections} conexión(es)` : '';
    const user = meta.line_username || meta.new_username || '';
    return ['TotalFlix IPTV', plan, conn, user].filter(Boolean).join(' · ');
  }
  return '';
}

function rowFromSession(session, linkUrl) {
  const customer = customerFromSession(session);
  const created = Number(session.created) || 0;
  const paid = session.payment_status === 'paid' ? created : null;
  const meta = session.metadata && Object.keys(session.metadata).length ? session.metadata : null;
  return {
    session_id: session.id,
    payment_intent_id: session.payment_intent || null,
    payment_link_id: session.payment_link || null,
    payment_link_url: linkUrl || null,
    product_name: productFromSession(session) || (session.payment_link ? 'Payment Link' : 'Pago Stripe'),
    amount_cents: Number(session.amount_total != null ? session.amount_total : 0),
    currency: (session.currency || 'eur').toLowerCase(),
    customer_name: customer.name || null,
    customer_email: customer.email || null,
    status: session.status || 'complete',
    payment_status: session.payment_status || null,
    source: paymentSource(session),
    paid_at: paid,
    created_at: created,
    metadata_json: meta ? JSON.stringify(meta) : null,
  };
}

function statusLabel(row) {
  if (row.payment_status === 'paid' || row.status === 'complete') return 'Pagado';
  if (row.status === 'expired' || row.payment_status === 'unpaid') return 'No pagado';
  if (row.status === 'open') return 'Abierto';
  return row.payment_status || row.status || '—';
}

function statusBadge(row) {
  if (row.payment_status === 'paid' || (row.status === 'complete' && row.payment_status !== 'unpaid')) {
    return 'badge-ok';
  }
  if (row.status === 'expired' || row.payment_status === 'unpaid') return 'badge-err';
  return 'badge-warn';
}

function present(row) {
  return {
    ...row,
    when: formatDateTimeMadrid(row.paid_at || row.created_at),
    amountLabel: formatAmount(row.amount_cents, row.currency),
    customerLabel: [row.customer_name, row.customer_email].filter(Boolean).join(' · ') || '—',
    productLabel: row.product_name || row.payment_link_url || row.payment_link_id || '—',
    statusLabel: statusLabel(row),
    statusClass: statusBadge(row),
    sourceLabel:
      row.source === BOT_SOURCE ? 'Bot TotalFlix' : row.source === 'payment_link' ? 'Payment Link' : 'Stripe',
  };
}

async function stripeCall(path) {
  const key = config.stripeSecretKey;
  if (!key) throw new Error('Falta STRIPE_SECRET_KEY');
  const res = await deps.fetchFn(API + path, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body.error && body.error.message) || `HTTP ${res.status}`;
    throw new Error(`Stripe ${res.status}: ${msg}`);
  }
  return body;
}

const linkCache = new Map();

async function paymentLinkUrl(id) {
  if (!id) return null;
  if (linkCache.has(id)) return linkCache.get(id);
  try {
    const link = await stripeCall(`/payment_links/${encodeURIComponent(id)}`);
    const url = link && link.url ? link.url : null;
    linkCache.set(id, url);
    return url;
  } catch (err) {
    console.error('[stripe] no se pudo leer el payment link', id, err.message);
    linkCache.set(id, null);
    return null;
  }
}

async function listCompleteSessions() {
  const out = [];
  let after;
  for (let i = 0; i < 20; i += 1) {
    const params = new URLSearchParams();
    params.set('limit', '100');
    params.set('status', 'complete');
    params.append('expand[]', 'data.line_items');
    if (after) params.set('starting_after', after);
    const page = await stripeCall(`/checkout/sessions?${params.toString()}`);
    const data = page.data || [];
    out.push(...data);
    if (!page.has_more || !data.length) break;
    after = data[data.length - 1].id;
  }
  return out;
}

function defaultReadOwnerChat() {
  const file = config.telegramBotDbPath;
  if (!file || !fs.existsSync(file)) return null;
  let botDb;
  try {
    botDb = new Database(file, { readonly: true, fileMustExist: true });
    const row = botDb.prepare('SELECT v FROM kv WHERE k = ?').get('owner_chat');
    return row && row.v ? String(row.v) : null;
  } catch (err) {
    console.error('[stripe] no se pudo leer owner_chat del bot:', err.message);
    return null;
  } finally {
    if (botDb) {
      try { botDb.close(); } catch { /* ignore */ }
    }
  }
}

async function defaultSendTelegram(chatId, text) {
  const token = config.telegramBotToken;
  if (!token) {
    console.error('[stripe] hay un pago nuevo pero falta TELEGRAM_BOT_TOKEN en el .env del panel');
    return false;
  }
  if (!chatId) return false;
  const res = await deps.fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Telegram ${res.status}: ${body.slice(0, 200)}`);
  }
  return true;
}

function buildNotice(row, testLabel) {
  const lines = [
    '🔒 Aviso interno · solo administrador',
    testLabel ? '🧪 PRUEBA · no es un pago nuevo' : '💶 Pago recibido',
    `Importe: ${formatAmount(row.amount_cents, row.currency)}`,
    `Cliente: ${row.customer_name || '—'}`,
    `Email: ${row.customer_email || '—'}`,
    `Producto: ${row.product_name || '—'}`,
  ];
  if (row.payment_link_url) lines.push(`Enlace: ${row.payment_link_url}`);
  lines.push(`Hora: ${formatDateTimeMadrid(row.paid_at || row.created_at)} (Europe/Madrid)`);
  lines.push(`Estado: ${statusLabel(row)}`);
  return lines.join('\n');
}

function shouldNotify(row) {
  if (row.source === BOT_SOURCE) return false;
  if (row.payment_status !== 'paid') return false;
  return true;
}

async function notifyNew(row) {
  const chatId = await deps.readOwnerChat();
  if (!chatId) {
    console.error('[stripe] hay un pago nuevo pero no hay owner_chat; se guarda y no se avisa');
    return false;
  }
  const ok = await deps.sendTelegram(chatId, buildNotice(row, false));
  return !!ok;
}

async function upsertSession(session) {
  const resolveUrl = deps.paymentLinkUrl || paymentLinkUrl;
  const linkUrl = session.payment_link ? await resolveUrl(session.payment_link) : null;
  const row = rowFromSession(session, linkUrl);
  const existing = db.prepare('SELECT session_id, notified_at FROM stripe_payments WHERE session_id = ?').get(row.session_id);
  if (existing) {
    db.prepare(UPDATE_SQL).run(row);
  } else {
    db.prepare(INSERT_SQL).run(row);
  }
  const current = db.prepare('SELECT notified_at FROM stripe_payments WHERE session_id = ?').get(row.session_id);
  let notified = false;
  if (needsNotice(row, current)) {
    try {
      notified = await notifyNew(row);
      if (notified) {
        db.prepare('UPDATE stripe_payments SET notified_at = ? WHERE session_id = ?').run(Date.now(), row.session_id);
      }
    } catch (err) {
      console.error('[stripe] fallo al avisar por Telegram:', err.message);
    }
  }
  return { row, inserted: !existing, notified };
}

async function syncPayments() {
  if (!config.stripeSecretKey && !deps.listSessions) {
    return { skipped: true, reason: 'no-key', imported: 0, inserted: 0, notified: 0 };
  }
  const hadRows = db.prepare('SELECT COUNT(*) AS n FROM stripe_payments').get().n > 0;
  const sessions = deps.listSessions ? await deps.listSessions() : await listCompleteSessions();
  let inserted = 0;
  let notified = 0;
  for (const session of sessions) {
    const result = await upsertSession(session);
    if (result.inserted) inserted += 1;
    if (result.notified) notified += 1;
  }
  return { skipped: false, imported: !hadRows, inserted, notified, total: sessions.length };
}

function listPayments() {
  const rows = db
    .prepare(
      `SELECT * FROM stripe_payments
       ORDER BY COALESCE(paid_at, created_at) DESC, session_id DESC`
    )
    .all();
  return rows.map(present);
}

function summary(rows) {
  const paid = rows.filter((row) => row.payment_status === 'paid');
  const cents = paid.reduce((sum, row) => sum + (Number(row.amount_cents) || 0), 0);
  const currency = (paid[0] && paid[0].currency) || 'eur';
  return {
    total: rows.length,
    paid: paid.length,
    totalLabel: formatAmount(cents, currency),
  };
}

module.exports = {
  TIME_ZONE,
  BOT_SOURCE,
  formatAmount,
  formatDateTimeMadrid,
  paymentSource,
  productFromSession,
  customerFromSession,
  rowFromSession,
  statusLabel,
  present,
  buildNotice,
  shouldNotify,
  needsNotice,
  inNotifyWindow,
  notifySinceUnix,
  NOTIFY_SINCE_LOCAL,
  syncPayments,
  listPayments,
  summary,
  setIntegrations,
};
