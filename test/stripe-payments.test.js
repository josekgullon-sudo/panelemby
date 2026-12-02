require('./env');

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db/database');
const stripe = require('../src/services/stripePayments');

after(() => {
  stripe.setIntegrations({
    listSessions: undefined,
    sendTelegram: stripe.setIntegrations && undefined,
  });
});

const CURSOS_LINK = 'plink_1UiKseQwGkY2CRD32bMPcyDt';
const CURSOS_URL = 'https://buy.stripe.com/9B68wRa8D3aYcvv24WcjS01';

function session(overrides) {
  return {
    id: 'cs_test_cursos',
    object: 'checkout.session',
    amount_total: 100,
    currency: 'eur',
    created: 1796246268,
    status: 'complete',
    payment_status: 'paid',
    payment_intent: 'pi_test_cursos',
    payment_link: CURSOS_LINK,
    customer_email: null,
    customer_details: {
      email: 'cliente@example.com',
      name: 'Pepe Ramirez',
    },
    collected_information: { individual_name: 'Pepe Ramirez' },
    metadata: {},
    line_items: {
      data: [{ description: 'Cursos e-commerce' }],
    },
    ...overrides,
  };
}

function botSession() {
  return session({
    id: 'cs_test_bot',
    amount_total: 5999,
    created: 1793550606,
    payment_link: null,
    payment_intent: 'pi_test_bot',
    customer_details: { email: 'cliente-bot@example.com', name: 'Ana Ruiz' },
    metadata: {
      source: 'totalflix_bot',
      plan: '12m',
      connections: '2',
      new_username: 'Anuska1796',
    },
    line_items: { data: [] },
  });
}

test('formatea importe y hora en Europe/Madrid', () => {
  assert.equal(stripe.formatAmount(100, 'eur'), '1,00\u00a0€');
  assert.equal(stripe.formatAmount(5999, 'eur'), '59,99\u00a0€');
  assert.equal(stripe.formatDateTimeMadrid(1796246268), '02/12/2026 22:17:48');
});

test('distingue payment link y bot, y arma el aviso', () => {
  const linkRow = stripe.rowFromSession(session(), CURSOS_URL);
  assert.equal(linkRow.source, 'payment_link');
  assert.equal(linkRow.product_name, 'Cursos e-commerce');
  assert.equal(linkRow.customer_email, 'cliente@example.com');
  assert.equal(linkRow.customer_name, 'Pepe Ramirez');
  assert.equal(linkRow.amount_cents, 100);
  assert.equal(stripe.shouldNotify(linkRow), true);

  const notice = stripe.buildNotice(linkRow, false);
  assert.match(notice, /Pago recibido/);
  assert.doesNotMatch(notice, /PRUEBA/);
  assert.match(notice, /1,00/);
  assert.match(notice, /cliente@example.com/);
  assert.match(notice, /Cursos e-commerce/);
  assert.match(notice, /02\/12\/2026 22:17:48 \(Europe\/Madrid\)/);
  assert.match(notice, /buy\.stripe\.com/);

  const prueba = stripe.buildNotice(linkRow, true);
  assert.match(prueba, /PRUEBA/);

  const botRow = stripe.rowFromSession(botSession(), null);
  assert.equal(botRow.source, 'totalflix_bot');
  assert.match(botRow.product_name, /TotalFlix IPTV/);
  assert.match(botRow.product_name, /1 año/);
  assert.equal(stripe.shouldNotify(botRow), false);
});

test('la importación inicial guarda el histórico y no avisa', async () => {
  const sent = [];
  stripe.setIntegrations({
    paymentLinkUrl: async () => CURSOS_URL,
    listSessions: async () => [session(), botSession()],
    sendTelegram: async (chat, text) => {
      sent.push({ chat, text });
      return true;
    },
    readOwnerChat: () => '12345',
  });

  const first = await stripe.syncPayments();
  assert.equal(first.skipped, false);
  assert.equal(first.imported, true);
  assert.equal(first.inserted, 2);
  assert.equal(first.notified, 0);
  assert.equal(sent.length, 0);

  const listed = stripe.listPayments();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].session_id, 'cs_test_cursos'); // más reciente
  assert.equal(listed[0].when, '02/12/2026 22:17:48');
  assert.equal(listed[0].sourceLabel, 'Payment Link');
  assert.equal(listed[0].statusLabel, 'Pagado');
  assert.equal(stripe.summary(listed).paid, 2);
});

test('un pago nuevo de Payment Link avisa; uno del bot no se duplica', async () => {
  const sent = [];
  const nuevo = session({
    id: 'cs_test_nuevo',
    amount_total: 2500,
    created: 1796249900,
    customer_details: { email: 'nuevo@example.com', name: 'María Gómez' },
    line_items: { data: [{ description: 'Cursos e-commerce' }] },
  });

  stripe.setIntegrations({
    paymentLinkUrl: async () => CURSOS_URL,
    listSessions: async () => [nuevo, session(), botSession()],
    sendTelegram: async (chat, text) => {
      sent.push({ chat, text });
      return true;
    },
    readOwnerChat: () => '12345',
  });

  const second = await stripe.syncPayments();
  assert.equal(second.imported, false);
  assert.equal(second.inserted, 1);
  assert.equal(second.notified, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, '12345');
  assert.match(sent[0].text, /Pago recibido/);
  assert.match(sent[0].text, /nuevo@example.com/);
  assert.match(sent[0].text, /25,00/);
  assert.doesNotMatch(sent[0].text, /PRUEBA/);

  const again = await stripe.syncPayments();
  assert.equal(again.inserted, 0);
  assert.equal(again.notified, 0);
  assert.equal(sent.length, 1);

  const flagged = db.prepare('SELECT notified_at FROM stripe_payments WHERE session_id = ?').get('cs_test_nuevo');
  assert.ok(flagged.notified_at);
});
