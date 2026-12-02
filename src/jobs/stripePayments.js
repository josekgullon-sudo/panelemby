// Sondeo periódico de pagos de Stripe. Si no hay clave, no arranca.
const config = require('../config');
const stripePayments = require('../services/stripePayments');

function schedule() {
  if (!config.stripeSecretKey) {
    console.log('[stripe] STRIPE_SECRET_KEY no está en el .env; la pestaña Pagos no importará nada hasta que se configure.');
    return;
  }
  const interval = config.stripePollMs;
  const tick = () => {
    stripePayments.syncPayments().catch((err) => console.error('[stripe] Fallo inesperado:', err.message));
  };
  console.log(`[stripe] Sondeo cada ${Math.round(interval / 1000)}s; pasada inicial en 8 segundos`);
  setTimeout(tick, 8000);
  setInterval(tick, interval);
}

module.exports = { schedule };
