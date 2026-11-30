// Stripe Terminal (in-person counter payments via the Stripe Reader S700).
// Client-driven integration: the POS page's own Terminal JS SDK pairs with
// the reader using a connection token from here, then calls
// collectPaymentMethod/processPayment directly against Stripe -- this
// backend only mints tokens, creates PaymentIntents, and (via the webhook
// in payments.js) turns a succeeded payment into real `orders` rows. It
// never talks to the reader itself.

const express = require('express');
const router = express.Router();
const db = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const stripeService = require('../../services/stripeService');
const { getWeeklyMenu, createPosOrders, createPosTicket } = require('../../services/orderingService');
const { cartTotalsCents } = require('../../services/posTax');

router.use(requireAuth, requireRole('admin'));

// Default to the standing "Walk-in / Counter Sale" customer when the
// cashier doesn't have a name to attach -- same account used for
// anonymous counter orders elsewhere in this system. Shared by both
// payment paths (card charge and cash sale).
async function resolveCustomerId(customerId) {
  if (customerId) return customerId;
  const walkIn = await db.query(`SELECT id FROM customers WHERE LOWER(name) = LOWER('Walk-in / Counter Sale') LIMIT 1`);
  return walkIn.rows[0]?.id || null;
}

function validateCartItems(items) {
  if (!Array.isArray(items) || items.length === 0) return 'items is required';
  for (const item of items) {
    if (!item.mealName || !item.category || !item.quantity || item.price == null) {
      return 'each item needs mealName, category, quantity, and price';
    }
  }
  return null;
}

// GET /api/admin/terminal/catalog - same live weekly menu the admin order
// picker uses (src/routes/admin/adminOrders.js's /weekly-menu), so day-one
// counter sales never drift from what's actually being cooked this week.
router.get('/catalog', async (req, res) => {
  try {
    res.json({ data: await getWeeklyMenu() });
  } catch (error) {
    console.error('Error fetching POS catalog:', error);
    res.status(500).json({ error: 'Failed to fetch catalog' });
  }
});

// --- One-time setup (run once per location/reader, not part of normal use) ---

// POST /api/admin/terminal/locations { displayName, address: { line1, city, state, postal_code, country } }
router.post('/locations', async (req, res) => {
  try {
    const { displayName, address } = req.body;
    if (!displayName || !address?.line1 || !address?.city || !address?.state || !address?.postal_code || !address?.country) {
      return res.status(400).json({ error: 'displayName and a full address (line1, city, state, postal_code, country) are required' });
    }
    const location = await stripeService.createTerminalLocation({ displayName, address });
    res.status(201).json({ data: location });
  } catch (error) {
    console.error('Error creating terminal location:', error);
    res.status(500).json({ error: error.message || 'Failed to create location' });
  }
});

router.get('/locations', async (req, res) => {
  try {
    res.json({ data: await stripeService.listTerminalLocations() });
  } catch (error) {
    console.error('Error listing terminal locations:', error);
    res.status(500).json({ error: error.message || 'Failed to list locations' });
  }
});

// POST /api/admin/terminal/readers { registrationCode, label, locationId }
// registrationCode is the 4-word code shown on the S700's own screen when
// it's powered on, connected to WiFi, and not yet registered.
router.post('/readers', async (req, res) => {
  try {
    const { registrationCode, label, locationId } = req.body;
    if (!registrationCode || !locationId) {
      return res.status(400).json({ error: 'registrationCode and locationId are required' });
    }
    const reader = await stripeService.registerTerminalReader({ registrationCode, label: label || 'Counter S700', locationId });
    res.status(201).json({ data: reader });
  } catch (error) {
    console.error('Error registering terminal reader:', error);
    res.status(500).json({ error: error.message || 'Failed to register reader' });
  }
});

router.get('/readers', async (req, res) => {
  try {
    res.json({ data: await stripeService.listTerminalReaders() });
  } catch (error) {
    console.error('Error listing terminal readers:', error);
    res.status(500).json({ error: error.message || 'Failed to list readers' });
  }
});

// --- Normal POS flow ---

// POST /api/admin/terminal/connection-token - the POS page calls this once
// per session to pair the browser with the physical reader.
router.post('/connection-token', async (req, res) => {
  try {
    const token = await stripeService.createTerminalConnectionToken();
    res.json({ data: { secret: token.secret } });
  } catch (error) {
    console.error('Error creating terminal connection token:', error);
    res.status(500).json({ error: error.message || 'Failed to create connection token' });
  }
});

// POST /api/admin/terminal/charge { items: [{ menuId?, mealName, category, quantity, price }], customerName?, customerPhone? }
// Opens a real ticket (name/phone resolved to a real customer, same
// matching Checkout/public ordering already uses) before ever touching
// Stripe, then creates the PaymentIntent for the cart's full tax-inclusive
// total -- no `orders` rows exist yet at this point; they're created from
// this same cart data (plus the same tax calculation, recomputed
// identically) once the webhook sees the PaymentIntent succeed (see
// payments.js and posTax.js), the same "only the webhook marks money
// received" rule the Checkout flow uses. The ticket itself isn't a
// financial record, so it's safe to create even if the charge that
// follows never succeeds.
router.post('/charge', async (req, res) => {
  try {
    const { items, customerName, customerPhone } = req.body;
    const validationError = validateCartItems(items);
    if (validationError) return res.status(400).json({ error: validationError });

    const { subtotalCents, taxCents, totalCents } = cartTotalsCents(items);
    if (totalCents <= 0) return res.status(400).json({ error: 'cart total must be greater than zero' });

    const ticket = await createPosTicket({ customerName, customerPhone });
    const resolvedCustomerId = await resolveCustomerId(ticket.customerId);
    if (!resolvedCustomerId) {
      return res.status(400).json({ error: 'No customer name given and no "Walk-in / Counter Sale" customer exists to default to' });
    }

    const cartMetadata = JSON.stringify(items.map((i) => ({
      n: i.mealName, c: i.category, q: i.quantity, p: i.price, r: i.recipeId || null, i: i.counterProductId || null, a: i.addonId || null,
    })));
    if (cartMetadata.length > 490) {
      return res.status(400).json({ error: 'Cart is too large for one sale (Stripe metadata limit) -- split into two sales' });
    }

    const paymentIntent = await stripeService.createTerminalPaymentIntent({
      amountCents: totalCents,
      description: `Fit4Sure counter sale #${ticket.ticketNumber} (${items.length} item${items.length === 1 ? '' : 's'})`,
      cartMetadata,
      customerId: resolvedCustomerId,
      ticketId: ticket.id,
    });

    res.json({ data: { clientSecret: paymentIntent.client_secret, paymentIntentId: paymentIntent.id, subtotalCents, taxCents, amountCents: totalCents, ticketNumber: ticket.ticketNumber } });
  } catch (error) {
    console.error('Error creating POS charge:', error);
    res.status(500).json({ error: error.message || 'Failed to create charge' });
  }
});

// POST /api/admin/terminal/cash-sale { items, customerName?, customerPhone? }
// Cash never goes through Stripe -- the cashier confirms cash was actually
// handed over, so this opens the ticket and records the sale immediately
// and synchronously (same createPosOrders the card webhook uses, just
// with no PaymentIntent behind it), rather than waiting on a webhook that
// will never arrive.
router.post('/cash-sale', async (req, res) => {
  try {
    const { items, customerName, customerPhone } = req.body;
    const validationError = validateCartItems(items);
    if (validationError) return res.status(400).json({ error: validationError });

    const { subtotalCents, taxCents, totalCents } = cartTotalsCents(items);
    if (totalCents <= 0) return res.status(400).json({ error: 'cart total must be greater than zero' });

    const ticket = await createPosTicket({ customerName, customerPhone });
    const resolvedCustomerId = await resolveCustomerId(ticket.customerId);
    if (!resolvedCustomerId) {
      return res.status(400).json({ error: 'No customer name given and no "Walk-in / Counter Sale" customer exists to default to' });
    }

    await createPosOrders({
      items: items.map((i) => ({
        mealName: i.mealName, category: i.category, quantity: i.quantity, price: i.price, recipeId: i.recipeId || null, counterProductId: i.counterProductId || null, addonId: i.addonId || null,
      })),
      customerId: resolvedCustomerId,
      paymentMethod: 'cash',
      stripePaymentIntentId: null,
      ticketId: ticket.id,
    });

    res.json({ data: { subtotalCents, taxCents, totalCents, ticketNumber: ticket.ticketNumber } });
  } catch (error) {
    console.error('Error recording POS cash sale:', error);
    res.status(500).json({ error: error.message || 'Failed to record cash sale' });
  }
});

module.exports = router;
