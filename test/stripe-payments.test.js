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

test('el corte de avisos es el 2/12/2026 a las 00:00 en Europe/Madrid', () => {
  assert.equal(stripe.NOTIFY_SINCE_LOCAL, '2026-12-02T00:00:00');
  assert.equal(stripe.notifySinceUnix(), 1796166000);
  assert.equal(stripe.formatDateTimeMadrid(stripe.notifySinceUnix()), '02/12/2026 00:00:00');
  assert.equal(stripe.inNotifyWindow(stripe.rowFromSession(session(), CURSOS_URL)), true);
  const viejo = session({
    id: 'cs_test_viejo',
    amount_total: 1000,
    created: 1790374708,
    payment_link: 'plink_viejo',
    line_items: { data: [{ description: 'Ecommerce Preconstruido' }] },
  });
  assert.equal(stripe.inNotifyWindow(stripe.rowFromSession(viejo, null)), false);
});

test('la importación inicial avisa los Payment Links desde el 2/12/2026 y no los anteriores ni los del bot', async () => {
  const sent = [];
  const viejo = session({
    id: 'cs_test_viejo',
    amount_total: 1000,
    created: 1790374708,
    payment_link: 'plink_viejo',
    customer_details: { email: 'viejo@example.com', name: 'Javier' },
    line_items: { data: [{ description: 'Ecommerce Preconstruido' }] },
  });
  const estaNoche = session({
    id: 'cs_test_40',
    amount_total: 4000,
    created: 1796246655,
    customer_details: { email: 'nuevo@example.com', name: 'Alberto' },
    line_items: { data: [{ description: 'Cursos e-commerce' }] },
  });
  stripe.setIntegrations({
    paymentLinkUrl: async () => CURSOS_URL,
    listSessions: async () => [estaNoche, session(), botSession(), viejo],
    sendTelegram: async (chat, text) => {
      sent.push({ chat, text });
      return true;
    },
    readOwnerChat: () => '12345',
  });

  const first = await stripe.syncPayments();
  assert.equal(first.skipped, false);
  assert.equal(first.imported, true);
  assert.equal(first.inserted, 4);
  assert.equal(first.notified, 2);
  assert.equal(sent.length, 2);
  const texts = sent.map((s) => s.text).join('\n');
  assert.match(texts, /1,00/);
  assert.match(texts, /40,00/);
  assert.doesNotMatch(texts, /PRUEBA/);
  assert.doesNotMatch(texts, /Ecommerce Preconstruido/);
  assert.doesNotMatch(texts, /Anuska1796/);

  const listed = stripe.listPayments();
  assert.equal(listed.length, 4);
  assert.equal(listed[0].session_id, 'cs_test_40');
  assert.equal(listed[0].when, '02/12/2026 22:24:15');
  assert.equal(listed[1].session_id, 'cs_test_cursos');
  assert.equal(listed[1].when, '02/12/2026 22:17:48');
  assert.equal(listed[1].sourceLabel, 'Payment Link');
  assert.equal(listed[1].statusLabel, 'Pagado');
  const flagged = db.prepare('SELECT session_id, notified_at FROM stripe_payments ORDER BY created_at').all();
  const notifiedIds = flagged.filter((r) => r.notified_at).map((r) => r.session_id).sort();
  assert.deepEqual(notifiedIds, ['cs_test_40', 'cs_test_cursos']);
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
