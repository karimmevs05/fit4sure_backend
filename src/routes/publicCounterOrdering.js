// Real, unauthenticated customer takeout ordering for the counter's Hot
// Case / Grab & Go / build-your-own-plate catalog -- the flyer's QR code
// lands at /order, which calls these two routes. Distinct from
// publicOrdering.js, which is the older weekly meal-prep self-checkout
// flow (now at /weekly-menu). Shares the exact same live catalog
// (adminCounterProducts.js's getLiveCatalog) and order-creation path
// (orderingService.js's createPosTicket/createPosOrders) the staff POS
// uses, so a remote customer can never see or pay a different price than
// what's actually on the counter, and a paid takeout order shows up in
// Financials/Products exactly like a counter sale does.

const express = require('express');
const router = express.Router();
const db = require('../config/db');
const { getLiveCatalog } = require('./admin/adminCounterProducts');
const { createPosTicket } = require('../services/orderingService');
const { cartTotalsCents } = require('../services/posTax');
const plateConfig = require('../services/plateConfig');
const stripeService = require('../services/stripeService');

// GET /api/public/counter-catalog - identical shape to the admin POS's
// GET /api/admin/counter-products/catalog/live, just reachable with no
// login (there's no admin session on a customer's phone).
router.get('/counter-catalog', async (req, res) => {
  try {
    res.json({ data: await getLiveCatalog() });
  } catch (error) {
    console.error('Error fetching public counter catalog:', error);
    res.status(500).json({ error: 'Failed to fetch catalog' });
  }
});

// A public, unauthenticated request can never be trusted to supply its
// own price -- every line is re-priced here straight from the same
// tables the live catalog itself reads (by counterProductId + the
// variant label / format category actually chosen, or by addonId),
// never by whatever number the client happened to send. Returns null for
// anything that doesn't resolve to a real, currently-sellable price.
async function resolveServerSidePriceCents(item) {
  if (item.addonId) {
    const result = await db.query('SELECT price_cents FROM product_addons WHERE id = $1 AND active = true', [item.addonId]);
    return result.rows[0]?.price_cents ?? null;
  }
  if (!item.counterProductId) return null;
  const cp = await db.query('SELECT * FROM counter_products WHERE id = $1 AND active = true', [item.counterProductId]);
  const row = cp.rows[0];
  if (!row) return null;

  if (row.pricing_mode === 'flat') return row.flat_price_cents;

  if (row.pricing_mode === 'variant') {
    if (!item.variantLabel) return null;
    const variant = await db.query(
      'SELECT price_cents FROM counter_product_variants WHERE counter_product_id = $1 AND label = $2',
      [item.counterProductId, item.variantLabel]
    );
    return variant.rows[0]?.price_cents ?? null;
  }

  if (row.pricing_mode === 'format') {
    if (!item.category) return null;
    const categoryPrices = await plateConfig.getCategoryPrices();
    const priceDollars = categoryPrices[item.category];
    return priceDollars != null ? Math.round(priceDollars * 100) : null;
  }

  return null;
}

function validateCartShape(items) {
  if (!Array.isArray(items) || items.length === 0) return 'items is required';
  for (const item of items) {
    if (!item.mealName || !item.category || !item.quantity) {
      return 'each item needs mealName, category, and quantity';
    }
    if (!Number.isInteger(item.quantity) || item.quantity <= 0 || item.quantity > 20) {
      return 'quantity must be a real, reasonable number';
    }
  }
  return null;
}

// POST /api/public/counter-checkout { items, customerName, customerPhone }
// items: [{ mealName, category, quantity, counterProductId?, addonId?,
// variantLabel?, recipeId? }] -- no client-supplied price; every line is
// re-priced server-side above. Opens a real ticket up front (same as the
// counter's own card flow), then hands back a Stripe Checkout URL to
// redirect the customer to. No `orders` rows exist yet -- those are only
// created once the webhook sees checkout.session.completed (payments.js),
// the same "only the webhook marks money received" rule every other
// payment path in this app follows.
router.post('/counter-checkout', async (req, res) => {
  try {
    const { items, customerName, customerPhone } = req.body;
    const shapeError = validateCartShape(items);
    if (shapeError) return res.status(400).json({ error: shapeError });
    if (!customerName?.trim()) return res.status(400).json({ error: 'customerName is required' });
    if (!process.env.PUBLIC_SITE_URL) return res.status(500).json({ error: 'PUBLIC_SITE_URL is not configured' });

    const resolvedItems = [];
    for (const item of items) {
      const priceCents = await resolveServerSidePriceCents(item);
      if (priceCents == null) {
        return res.status(400).json({ error: `"${item.mealName}" is no longer available at that price -- please refresh and try again` });
      }
      resolvedItems.push({ ...item, priceCents, price: priceCents / 100 });
    }

    const { subtotalCents, taxCents, totalCents } = cartTotalsCents(resolvedItems);
    if (totalCents <= 0) return res.status(400).json({ error: 'cart total must be greater than zero' });

    const ticket = await createPosTicket({ customerName, customerPhone });

    const lineItems = resolvedItems.map((item) => ({
      price_data: {
        currency: 'usd',
        product_data: { name: item.mealName },
        unit_amount: item.priceCents,
      },
      quantity: item.quantity,
    }));
    lineItems.push({
      price_data: { currency: 'usd', product_data: { name: 'Sales Tax (7%)' }, unit_amount: taxCents },
      quantity: 1,
    });

    const cartMetadata = JSON.stringify(resolvedItems.map((i) => ({
      n: i.mealName, c: i.category, q: i.quantity, p: i.price, r: i.recipeId || null, i: i.counterProductId || null, a: i.addonId || null,
    })));
    if (cartMetadata.length > 480) {
      return res.status(400).json({ error: 'Order is too large for one checkout -- please split into two orders' });
    }

    // Built here, never accepted from the client -- a payment redirect
    // target must never be an open redirect to wherever the caller says.
    const successUrl = `${process.env.PUBLIC_SITE_URL}/order?paid=1&ticket=${ticket.ticketNumber}`;
    const cancelUrl = `${process.env.PUBLIC_SITE_URL}/order?cancelled=1`;

    const session = await stripeService.createTakeoutCheckoutSession({
      lineItems,
      ticketId: ticket.id,
      customerId: ticket.customerId,
      cartMetadata,
      successUrl,
      cancelUrl,
    });

    res.json({ data: { checkoutUrl: session.url, ticketNumber: ticket.ticketNumber, totalCents } });
  } catch (error) {
    console.error('Error creating counter takeout checkout:', error);
    res.status(500).json({ error: error.message || 'Failed to start checkout' });
  }
});

module.exports = router;
