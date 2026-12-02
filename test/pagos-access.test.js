require('./env');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('path');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const ejs = require('ejs');

const db = require('../src/db/database');
const { requireLogin } = require('../src/middleware/auth');
const pagosRouter = require('../src/routes/pagos');

const hash = bcrypt.hashSync('secret', 4);

db.prepare("INSERT INTO panel_users (username, password_hash, role, credits) VALUES ('admin', ?, 'admin', 0)").run(hash);
db.prepare("INSERT INTO panel_users (username, password_hash, role, credits, is_active) VALUES ('resi', ?, 'reseller', 10, 1)").run(hash);
db.prepare("INSERT INTO panel_users (username, password_hash, role, credits, is_active) VALUES ('baja', ?, 'reseller', 0, 0)").run(hash);
const admin = db.prepare("SELECT * FROM panel_users WHERE username = 'admin'").get();
const reseller = db.prepare("SELECT * FROM panel_users WHERE username = 'resi'").get();
const inactive = db.prepare("SELECT * FROM panel_users WHERE username = 'baja'").get();

db.prepare(
  `INSERT INTO emby_accounts (username, password_hash, owner_id, status, has_emby)
   VALUES ('cliente1', ?, ?, 'active', 1)`
).run(hash, admin.id);
const client = db.prepare("SELECT * FROM emby_accounts WHERE username = 'cliente1'").get();

db.prepare(
  `INSERT INTO stripe_payments (
     session_id, product_name, amount_cents, currency, customer_name, customer_email,
     status, payment_status, source, paid_at, created_at
   ) VALUES (?, ?, ?, 'eur', ?, ?, 'complete', 'paid', 'payment_link', ?, ?)`
).run('cs_test_visible', 'Cursos e-commerce', 4000, 'Alberto', 'alberto@example.com', 1796246655, 1796246655);

function makeApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '../src/views'));
  app.use(
    session({
      secret: 'test-session-secret-value',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use((req, res, next) => {
    res.locals.flash = null;
    if (req.headers['x-test-session']) {
      req.session.user = JSON.parse(req.headers['x-test-session']);
    }
    next();
  });
  app.get('/admin/pagos', requireLogin, (req, res) => res.redirect('/pagos'));
  app.use('/pagos', pagosRouter);
  return app;
}

function request(app, urlPath, sessionUser) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const headers = { Accept: 'text/html' };
      if (sessionUser) headers['x-test-session'] = JSON.stringify(sessionUser);
      const req = http.request(
        { hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            server.close();
            resolve({
              status: res.statusCode,
              location: res.headers.location || '',
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        }
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

const app = makeApp();
const headerPath = path.join(__dirname, '../src/views/partials/header.ejs');
const headerSrc = require('fs').readFileSync(headerPath, 'utf8');

function renderHeader(currentUser) {
  return ejs.render(
    headerSrc,
    { title: 'Prueba', nav: 'pagos', currentUser, flash: null },
    { filename: headerPath }
  );
}

test('sin login, /pagos redirige a /login', async () => {
  const res = await request(app, '/pagos');
  assert.equal(res.status, 302);
  assert.equal(res.location, '/login');
  assert.doesNotMatch(res.body, /Cursos e-commerce/);
});

test('el admin ve /pagos y el listado', async () => {
  const res = await request(app, '/pagos', { kind: 'panel', id: admin.id, role: 'admin' });
  assert.equal(res.status, 200);
  assert.match(res.body, /Cursos e-commerce/);
  assert.match(res.body, /40,00/);
  assert.match(res.body, /href="\/pagos"/);
});

test('el reseller ve /pagos y el listado', async () => {
  const res = await request(app, '/pagos', { kind: 'panel', id: reseller.id, role: 'reseller' });
  assert.equal(res.status, 200);
  assert.match(res.body, /Cursos e-commerce/);
  assert.match(res.body, /40,00/);
  assert.match(res.body, /href="\/pagos"/);
});

test('el cliente ve /pagos y el listado', async () => {
  const res = await request(app, '/pagos', { kind: 'client', id: client.id });
  assert.equal(res.status, 200);
  assert.match(res.body, /Cursos e-commerce/);
  assert.match(res.body, /40,00/);
  assert.match(res.body, /href="\/pagos"/);
});

test('un reseller inactivo no entra', async () => {
  const res = await request(app, '/pagos', { kind: 'panel', id: inactive.id, role: 'reseller' });
  assert.equal(res.status, 302);
  assert.equal(res.location, '/login');
});

test('/admin/pagos redirige a /pagos si hay sesión, y a /login si no', async () => {
  const anon = await request(app, '/admin/pagos');
  assert.equal(anon.status, 302);
  assert.equal(anon.location, '/login');

  const asReseller = await request(app, '/admin/pagos', { kind: 'panel', id: reseller.id, role: 'reseller' });
  assert.equal(asReseller.status, 302);
  assert.equal(asReseller.location, '/pagos');
});

test('el menú muestra Pagos a admin, reseller y cliente', () => {
  for (const user of [
    { username: 'admin', role: 'admin', credits: 0 },
    { username: 'resi', role: 'reseller', credits: 10 },
    { username: 'cliente1', role: 'client' },
  ]) {
    const html = renderHeader(user);
    assert.match(html, /href="\/pagos"/, `falta /pagos en el menú de ${user.role}`);
    assert.match(html, />\s*Pagos\s*</, `falta el texto Pagos para ${user.role}`);
    assert.doesNotMatch(html, /href="\/admin\/pagos"/);
  }
  const resellerHtml = renderHeader({ username: 'resi', role: 'reseller', credits: 10 });
  assert.doesNotMatch(resellerHtml, /Conversaciones/);
  const clientHtml = renderHeader({ username: 'cliente1', role: 'client' });
  assert.match(clientHtml, /href="\/mi-cuenta"/);
  assert.doesNotMatch(clientHtml, /Conversaciones/);
});
