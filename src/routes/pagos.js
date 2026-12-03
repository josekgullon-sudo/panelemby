const express = require('express');
const config = require('../config');
const stripePayments = require('../services/stripePayments');
const overview = require('../services/overview');
const { requireLogin } = require('../middleware/auth');

const router = express.Router();
router.use(requireLogin);

router.get('/', (req, res) => {
  const payments = stripePayments.listPayments();
  let notice = null;
  if (!config.stripeSecretKey) {
    notice = 'Falta STRIPE_SECRET_KEY en el .env del panel. Hasta que se configure no se importarán ni actualizarán los pagos.';
  } else if (payments.length === 0) {
    notice = 'Aún no hay pagos importados. El sondeo los traerá solo, en cuanto arranque con la clave configurada.';
  }
  res.render('pagos', {
    payments,
    summary: stripePayments.summary(payments),
    series: overview.paymentsSeries(),
    yoy: overview.yoy(overview.paymentsSeries()),
    formatMoney: (cents) => stripePayments.formatAmount(cents, 'eur'),
    notice,
  });
});

module.exports = router;
