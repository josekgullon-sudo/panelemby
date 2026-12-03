// Cifras de resumen para los paneles (KPIs y gráficos). Todo sale de las
// tablas que ya existen: no hay datos inventados ni escrituras externas.
const db = require('../db/database');

const TIME_ZONE = 'Europe/Madrid';
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function monthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}

// Últimos `count` meses terminando en el actual (hora de Madrid).
function lastMonths(count = 12, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' })
    .formatToParts(now);
  let year = Number(parts.find((p) => p.type === 'year').value);
  let month = Number(parts.find((p) => p.type === 'month').value);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.unshift({ key: monthKey(year, month), prevKey: monthKey(year - 1, month), label: MONTHS[month - 1], month, year });
    month -= 1;
    if (month === 0) { month = 12; year -= 1; }
  }
  return out;
}

function madridMonthOfUnix(sec) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' })
    .formatToParts(new Date(sec * 1000));
  return `${parts.find((p) => p.type === 'year').value}-${parts.find((p) => p.type === 'month').value}`;
}

function buildSeries(buckets, now) {
  return lastMonths(12, now).map((m) => ({
    label: m.label,
    key: m.key,
    cur: buckets[m.key] || 0,
    prev: buckets[m.prevKey] || 0,
  }));
}

// Altas por mes. Cada mes se compara con el mismo mes del año anterior.
function accountsSeries({ ownerId = null, now = new Date() } = {}) {
  const rows = db
    .prepare(
      `SELECT substr(created_at, 1, 7) AS ym, COUNT(*) AS n
       FROM emby_accounts
       WHERE status != 'deleted' ${ownerId ? 'AND owner_id = ?' : ''}
       GROUP BY ym`
    )
    .all(...(ownerId ? [ownerId] : []));
  const buckets = {};
  rows.forEach((r) => { buckets[r.ym] = r.n; });
  return buildSeries(buckets, now);
}

// Cobros de Stripe (solo pagados) por mes, en céntimos.
function paymentsSeries({ now = new Date() } = {}) {
  const rows = db
    .prepare("SELECT amount_cents, COALESCE(paid_at, created_at) AS ts FROM stripe_payments WHERE payment_status = 'paid'")
    .all();
  const buckets = {};
  rows.forEach((r) => {
    const k = madridMonthOfUnix(r.ts);
    buckets[k] = (buckets[k] || 0) + (Number(r.amount_cents) || 0);
  });
  return buildSeries(buckets, now);
}

// Variación interanual del último mes de la serie (mismo mes del año pasado).
function yoy(series) {
  const last = series[series.length - 1];
  if (!last) return { cur: 0, prev: 0, pct: null };
  const pct = last.prev > 0 ? Math.round(((last.cur - last.prev) / last.prev) * 100) : null;
  return { cur: last.cur, prev: last.prev, pct };
}

// Contadores para las pestañas del listado de cuentas.
function accountCounts({ ownerId = null } = {}) {
  const where = ownerId ? "WHERE status != 'deleted' AND owner_id = ?" : "WHERE status != 'deleted'";
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired,
              SUM(CASE WHEN is_trial = 1 THEN 1 ELSE 0 END) AS trial,
              SUM(CASE WHEN status = 'active' AND expires_at IS NOT NULL
                        AND expires_at <= datetime('now', '+7 days') THEN 1 ELSE 0 END) AS week
       FROM emby_accounts ${where}`
    )
    .get(...(ownerId ? [ownerId] : []));
  return {
    total: row.total || 0,
    active: row.active || 0,
    expired: row.expired || 0,
    trial: row.trial || 0,
    week: row.week || 0,
  };
}

module.exports = { lastMonths, accountsSeries, paymentsSeries, yoy, accountCounts };
