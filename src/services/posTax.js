// Florida sales tax rate, set explicitly (7% -- state 6% + local
// discretionary surtax; ask before changing this). Applied to every item
// sold at the counter -- nothing here is tax-exempt, also per explicit
// instruction. Shared by both the card-charge amount sent to Stripe and the
// per-line tax recorded on each order, so what's actually charged always
// matches what's recorded -- never compute these independently.
const SALES_TAX_RATE = 0.07;

function lineSubtotalCents(priceDollars, quantity) {
  return Math.round(priceDollars * 100) * quantity;
}

function lineTaxCents(priceDollars, quantity) {
  return Math.round(lineSubtotalCents(priceDollars, quantity) * SALES_TAX_RATE);
}

// items: [{ price: number (dollars), quantity: number }]
function cartTotalsCents(items) {
  let subtotalCents = 0;
  let taxCents = 0;
  for (const item of items) {
    subtotalCents += lineSubtotalCents(item.price, item.quantity);
    taxCents += lineTaxCents(item.price, item.quantity);
  }
  return { subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

module.exports = { SALES_TAX_RATE, lineSubtotalCents, lineTaxCents, cartTotalsCents };
