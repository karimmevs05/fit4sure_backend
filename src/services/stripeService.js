// Shared between the public customer checkout (publicOrdering.js) and the
// staff-triggered "Send Payment Link" action (adminOrders.js) -- both just
// need "one Checkout Session covering these order ids, at this amount."
// The webhook (payments.js) is the only place that ever marks an order
// paid; this file only ever creates sessions, never touches payment_status
// itself, so there's exactly one path that can mark money as received.

const Stripe = require('stripe');

let stripeClient = null;
function getStripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not set');
  }
  if (!stripeClient) stripeClient = Stripe(process.env.STRIPE_SECRET_KEY);
  return stripeClient;
}

// amountCents must already be a rounded integer -- callers own the
// dollars-to-cents conversion so this function never silently mis-rounds a
// real charge amount.
async function createOrderCheckoutSession({ orderIds, amountCents, customerEmail, description, successUrl, cancelUrl }) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) throw new Error('orderIds is required');
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('amountCents must be a positive integer');

  const stripe = getStripeClient();
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'usd',
          product_data: { name: description || 'Fit4Sure order' },
          unit_amount: amountCents,
        },
        quantity: 1,
      },
    ],
    customer_email: customerEmail || undefined,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { order_ids: orderIds.join(',') },
  });

  return session;
}

// Real itemized Checkout for a remote counter takeout order (the flyer's
// QR code, see publicCounterOrdering.js) -- unlike createOrderCheckoutSession
// above (one lump amount for pre-existing order rows), this is the cart
// itself as real Stripe line items, since no `orders` rows exist yet at
// checkout time. metadata.source lets the webhook (payments.js) tell this
// apart from the weekly-menu Checkout flow and create real orders from
// cart+ticket_id, the same way Terminal's payment_intent.succeeded path
// already does for an in-person card sale.
async function createTakeoutCheckoutSession({ lineItems, ticketId, customerId, cartMetadata, successUrl, cancelUrl }) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) throw new Error('lineItems is required');
  const stripe = getStripeClient();
  return stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: lineItems,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { source: 'pos_takeout', cart: cartMetadata, customer_id: String(customerId), ticket_id: String(ticketId) },
  });
}

// --- Stripe Terminal (in-person counter payments, Stripe Reader S700) ---
// Mirrors the Checkout discipline above: these functions only ever create
// Stripe objects, never touch payment_status -- the webhook
// (payment_intent.succeeded in payments.js) is the one place a POS sale
// gets recorded as paid.

// A Terminal reader must belong to a Location (a real business address).
// One-time setup call -- see POST /api/admin/terminal/locations.
async function createTerminalLocation({ displayName, address }) {
  const stripe = getStripeClient();
  return stripe.terminal.locations.create({ display_name: displayName, address });
}

async function listTerminalLocations() {
  const stripe = getStripeClient();
  const result = await stripe.terminal.locations.list({ limit: 20 });
  return result.data;
}

// Registers a physical reader using the registration code shown on its own
// screen (not the Dashboard) -- a one-time action per reader.
async function registerTerminalReader({ registrationCode, label, locationId }) {
  const stripe = getStripeClient();
  return stripe.terminal.readers.create({
    registration_code: registrationCode,
    label,
    location: locationId,
  });
}

async function listTerminalReaders() {
  const stripe = getStripeClient();
  const result = await stripe.terminal.readers.list({ limit: 20 });
  return result.data;
}

// The POS page's Terminal JS SDK needs a fresh connection token to pair
// with a reader -- short-lived, minted per browser session, never
// reused/cached server-side.
async function createTerminalConnectionToken() {
  const stripe = getStripeClient();
  return stripe.terminal.connectionTokens.create();
}

// cartMetadata carries the sale's line items as a compact JSON string
// (see adminTerminal.js) since there's no orders row yet at charge time --
// unlike Checkout, which already has orders to update, a POS sale's orders
// get created *from* this metadata once the webhook sees payment succeed.
async function createTerminalPaymentIntent({ amountCents, description, cartMetadata, customerId, ticketId }) {
  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error('amountCents must be a positive integer');
  const stripe = getStripeClient();
  return stripe.paymentIntents.create({
    amount: amountCents,
    currency: 'usd',
    payment_method_types: ['card_present'],
    capture_method: 'automatic',
    description: description || 'Fit4Sure counter sale',
    metadata: { source: 'pos', cart: cartMetadata, customer_id: String(customerId), ticket_id: ticketId != null ? String(ticketId) : '' },
  });
}

module.exports = {
  getStripeClient,
  createOrderCheckoutSession,
  createTakeoutCheckoutSession,
  createTerminalLocation,
  listTerminalLocations,
  registerTerminalReader,
  listTerminalReaders,
  createTerminalConnectionToken,
  createTerminalPaymentIntent,
};
