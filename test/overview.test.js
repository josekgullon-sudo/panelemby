require('./env');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('path');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');

const db = require('../src/db/database');
const overview = require('../src/services/overview');
const accounts = require('../src/services/accounts');
const resellerRouter = require('../src/routes/reseller');

const hash = bcrypt.hashSync('secret', 4);
db.prepare("INSERT INTO panel_users (username, password_hash, role, credits) VALUES ('adm', ?, 'admin', 0)").run(hash);
db.prepare("INSERT INTO panel_users (username, password_hash, role, credits) VALUES ('resi', ?, 'reseller', 12)").run(hash);
const admin = db.prepare("SELECT * FROM panel_users WHERE username = 'adm'").get();
const resi = db.prepare("SELECT * FROM panel_users WHERE username = 'resi'").get();

function addAccount(name, owner, { status = 'active', expires, created, trial = 0 }) {
  db.prepare(
    `INSERT INTO emby_accounts (username, password_hash, owner_id, status, has_emby, expires_at, created_at, is_trial)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`
  ).run(name, hash, owner, status, expires, created, trial);
}
addAccount('pronto', resi.id, { expires: "2999-01-01 00:00:00", created: '2026-11-05 10:00:00' });
db.prepare("UPDATE emby_accounts SET expires_at = datetime('now', '+2 days') WHERE username = 'pronto'").run();
addAccount('lejos', resi.id, { expires: '2999-01-01 00:00:00', created: '2025-11-05 10:00:00' });
addAccount('vieja', resi.id, { status: 'expired', expires: '2026-01-01 00:00:00', created: '2026-01-02 10:00:00', trial: 1 });
addAccount('ajena', admin.id, { expires: '2999-01-01 00:00:00', created: '2026-11-20 10:00:00' });

test('accountCounts cuenta por estado y respeta al reseller', () => {
  const mine = overview.accountCounts({ ownerId: resi.id });
  assert.deepEqual(mine, { total: 3, active: 2, expired: 1, trial: 1, week: 1 });
  assert.equal(overview.accountCounts({}).total, 4);
});

test('accountsSeries compara cada mes con el mismo mes del año anterior', () => {
  const series = overview.accountsSeries({ ownerId: resi.id, now: new Date('2026-12-03T12:00:00Z') });
  assert.equal(series.length, 12);
  assert.equal(series[series.length - 1].label, 'dic');
  const nov = series.find((s) => s.key === '2026-11');
  assert.equal(nov.cur, 1);
  assert.equal(nov.prev, 1); // 2025-11 tiene la cuenta «lejos»
  assert.deepEqual(overview.yoy([{ cur: 3, prev: 2 }]), { cur: 3, prev: 2, pct: 50 });
  assert.equal(overview.yoy([{ cur: 3, prev: 0 }]).pct, null);
});

test('paymentsSeries solo suma pagos pagados, por mes de Madrid', () => {
  const ts = Math.floor(new Date('2026-12-02T09:00:00Z').getTime() / 1000);
  db.prepare(
    `INSERT INTO stripe_payments (session_id, amount_cents, currency, status, payment_status, paid_at, created_at)
     VALUES ('cs_a', 4000, 'eur', 'complete', 'paid', ?, ?), ('cs_b', 9900, 'eur', 'open', 'unpaid', NULL, ?)`
  ).run(ts, ts, ts);
  const series = overview.paymentsSeries({ now: new Date('2026-12-03T12:00:00Z') });
  assert.equal(series[series.length - 1].cur, 4000);
});

test('listAccounts filtra «vencen esta semana»', () => {
  const page = accounts.listAccounts({ vence: 'semana' }, { ownerId: resi.id, base: '/reseller/cuentas' });
  assert.equal(page.vence, 'semana');
  assert.deepEqual(page.list.map((a) => a.username), ['pronto']);
  assert.match(page.href(1), /vence=semana/);
});

function request(app, urlPath, sessionUser) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const headers = { Accept: 'text/html' };
      if (sessionUser) headers['x-test-session'] = JSON.stringify(sessionUser);
      http.get({ hostname: '127.0.0.1', port, path: urlPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          server.close();
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      }).on('error', reject);
    });
  });
}

test('el reseller ve su dashboard y su historial de créditos con el nuevo diseño', async () => {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '../src/views'));
  app.use(session({ secret: 'test-session-secret-value', resave: false, saveUninitialized: false }));
  app.use((req, res, next) => {
    res.locals.flash = null;
    res.locals.currentUser = null;
    if (req.headers['x-test-session']) req.session.user = JSON.parse(req.headers['x-test-session']);
    next();
  });
  app.use('/reseller', resellerRouter);
  const user = { kind: 'panel', id: resi.id, role: 'reseller' };
  const home = await request(app, '/reseller', user);
  assert.equal(home.status, 200);
  assert.match(home.body, /Hola, resi/);
  assert.match(home.body, /Altas por mes/);
  const credits = await request(app, '/reseller/creditos', user);
  assert.equal(credits.status, 200);
  assert.match(credits.body, /Movimientos de créditos/);
  const anon = await request(app, '/reseller/creditos');
  assert.notEqual(anon.status, 200);
});
