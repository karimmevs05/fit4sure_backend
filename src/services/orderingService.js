// Shared between the authenticated admin order picker (adminOrders.js) and
// the public customer-facing ordering page (publicOrdering.js) -- both need
// the exact same "what's live this week, at what price" answer, and the
// exact same customer/menu resolution logic when a real order gets saved.
// Keeping it in one place means updating a price or the weekly-menu query
// can't accidentally leave the two pickers disagreeing with each other.

const db = require('../config/db');
const plateConfig = require('./plateConfig');
const { resolveExtraIngredients } = require('./plateExtraIngredients');
const { lineSubtotalCents, lineTaxCents } = require('./posTax');

// Real prices and portion sizes live in the plate_formats / by_the_pound_prices
// / addon_rules tables now (see migrations/create_plate_config.sql and
// src/services/plateConfig.js), editable from the admin dashboard's
// Operations Hub -- not hardcoded here anymore. This file only keeps the
// stable identifiers (category/format NAME strings), never price data.
//
// Carb/veggie sides and sauces added under a selected protein are add-ons,
// each with their own free allowance before every one after costs real
// money (tracked per-group client-side, since which ones in a batch are
// "first" depends on tap order within that specific plate). Because the
// same (name, format) menu row can't hold two different prices for two
// different orders, these two formats are the one case where the client's
// submitted price is trusted (see publicOrdering.js) rather than looked up
// from plate_formats -- but only ever exactly the configured free price or
// extra price for that specific addon type, never an arbitrary
// client-supplied number (see getAddonPricing below).
const SIDE_FORMAT = 'Included Side';
const SAUCE_ADDON_FORMAT = 'Sauce Add-On';
const ADD_ON_FORMATS = [SIDE_FORMAT, SAUCE_ADDON_FORMAT];
const ADD_ON_FREE_PRICE = 0; // "free" is free by definition, not an editable config value

// Per-addon-format free/extra pricing, keyed by the format label
// (SIDE_FORMAT/SAUCE_ADDON_FORMAT) rather than the DB's internal
// included_side/sauce_addon keys, so callers that already branch on
// `category` (the format label) can look this up directly. Side and sauce
// can have genuinely different extra prices now (the old hardcoded
// ADD_ON_EXTRA_PRICE constant couldn't express that) -- always look up the
// specific addon type being validated, never assume one shared number.
async function getAddonPricing() {
  const rules = await plateConfig.getAddonRules();
  return {
    [SIDE_FORMAT]: { freePrice: ADD_ON_FREE_PRICE, freeCount: rules.included_side?.freeCount ?? 0, extraPrice: rules.included_side?.extraPrice ?? 0 },
    [SAUCE_ADDON_FORMAT]: { freePrice: ADD_ON_FREE_PRICE, freeCount: rules.sauce_addon?.freeCount ?? 0, extraPrice: rules.sauce_addon?.extraPrice ?? 0 },
  };
}

function guessByTheLbType(name) {
  const lower = (name || '').toLowerCase();
  if (/chicken|beef|pork|turkey|fish|shrimp|salmon|steak|meat|egg|tofu/.test(lower)) return 'Protein';
  if (/rice|potato|pasta|bread|oat|quinoa|bean|corn|tortilla|sweet potato/.test(lower)) return 'Carbohydrate';
  return 'Vegetable';
}

// Find an existing menu matching (name, category), or create one.
// `recipeId`, when known, is checked against recipe_format_overrides before
// falling back to the shared standard price -- but ONLY on first creation
// of this exact (name, category) menus row, same limitation the shared
// plate_formats prices already have: a menus row's price is set once and
// never recomputed afterward (see migrations/create_plate_config.sql), so
// an override set AFTER "this recipe in this format" has already been
// ordered once has no effect on that existing row, only on a genuinely new
// one.
async function findOrCreateMenu(name, category, recipeId) {
  const cleanName = (name || '').trim();
  const cleanCategory = (category || '').trim();
  if (!cleanName) return null;

  const existing = await db.query(
    `SELECT id FROM menus WHERE LOWER(name) = LOWER($1) AND LOWER(COALESCE(category, '')) = LOWER($2) LIMIT 1`,
    [cleanName, cleanCategory]
  );
  if (existing.rows.length > 0) return existing.rows[0].id;

  let price;
  if (cleanCategory === 'By The LB') {
    const byThePoundPrices = await plateConfig.getByThePoundPrices();
    price = byThePoundPrices[guessByTheLbType(cleanName)] ?? null;
  } else {
    const overridePrice = await plateConfig.getOverridePriceForRecipe(recipeId, cleanCategory);
    if (overridePrice != null) {
      price = overridePrice;
    } else {
      const categoryPrices = await plateConfig.getCategoryPrices();
      price = categoryPrices[cleanCategory] ?? null;
    }
  }

  const created = await db.query(
    `INSERT INTO menus (name, category, price, created_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW()) RETURNING id`,
    [cleanName, cleanCategory || null, price]
  );
  return created.rows[0].id;
}

// Creates the real `orders` rows for a finished POS sale -- one per cart
// line, each carrying its own fair-share sales tax (see posTax.js) and the
// exact counter_products row sold (see
// migrations/add_counter_product_id_to_orders.sql), so Products/Counter
// Products can report real revenue without any name/recipe matching.
// Shared by both payment paths: the Stripe webhook (card) and the
// synchronous cash-sale route -- a sale is recorded identically either way,
// only payment_method/stripe_payment_intent_id differ.
//
// items: [{ mealName, category, quantity, price (dollars), recipeId, counterProductId, addonId }]
async function createPosOrders({ items, customerId, paymentMethod, stripePaymentIntentId, ticketId }) {
  for (const item of items) {
    try {
      const menuId = await findOrCreateMenu(item.mealName, item.category, item.recipeId || undefined);
      if (!menuId) continue;
      const subtotalCents = lineSubtotalCents(item.price, item.quantity);
      const taxCents = lineTaxCents(item.price, item.quantity);
      await db.query(
        `INSERT INTO orders (customer_id, menu_id, counter_product_id, product_addon_id, quantity, total_price, tax_cents, source, payment_status, paid_at, payment_method, stripe_payment_intent_id, ticket_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pos', 'paid', NOW(), $8, $9, $10, NOW(), NOW())`,
        [customerId, menuId, item.counterProductId || null, item.addonId || null, item.quantity, subtotalCents / 100, taxCents, paymentMethod, stripePaymentIntentId || null, ticketId || null]
      );
      // Only touches today's row if one already exists (an item with no
      // row is untracked and sells without limit) -- see
      // migrations/create_counter_product_stock.sql.
      if (item.counterProductId) {
        await db.query(
          `UPDATE counter_product_stock SET quantity_on_hand = GREATEST(0, quantity_on_hand - $1), updated_at = NOW()
           WHERE counter_product_id = $2 AND stock_date = CURRENT_DATE`,
          [item.quantity, item.counterProductId]
        );
      }
    } catch (err) {
      console.error('Failed to create order line from POS sale:', item, err);
    }
  }
}

// A new ticket for a counter sale -- resolves/creates a real customer from
// name+phone (same matching findOrCreateCustomerByContact already uses
// for Checkout/public ordering, phone first then name) and reserves the
// next ticket number for today, so a POS sale is traceable to a real
// person instead of always falling back to the generic "Walk-in /
// Counter Sale" account. customerName is optional -- a blank ticket (no
// name given) still gets a real ticket number, just no linked customer.
// Created up front, before payment succeeds, since the number itself
// isn't a financial record -- only the orders it ends up linked to are.
async function createPosTicket({ customerName, customerPhone }) {
  const customerId = customerName?.trim()
    ? await findOrCreateCustomerByContact({ name: customerName, phone: customerPhone })
    : null;
  const todayResult = await db.query(
    `SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next FROM pos_tickets WHERE created_at::date = CURRENT_DATE`
  );
  const ticketNumber = todayResult.rows[0].next;
  const result = await db.query(
    `INSERT INTO pos_tickets (ticket_number, customer_name, customer_phone, customer_id) VALUES ($1, $2, $3, $4) RETURNING id, ticket_number`,
    [ticketNumber, customerName?.trim() || null, customerPhone?.trim() || null, customerId]
  );
  return { id: result.rows[0].id, ticketNumber: result.rows[0].ticket_number, customerId };
}

function normalizePhone(phone) {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 11 && digits[0] === '1') return digits.slice(1);
  if (digits.length === 10) return digits;
  return digits || null;
}

// Find an existing customer by phone (most reliable for repeat orders on a
// public form -- names collide, phone numbers don't), falling back to exact
// name. Split out from findOrCreateCustomerByContact below so a caller that
// needs to know "did this match an existing row or not" (e.g.
// formIntakeService's created-vs-matched_existing distinction) doesn't have
// to duplicate this matching SQL to find out.
async function matchCustomerByContact({ name, phone }) {
  const cleanName = (name || '').trim();
  const normalizedPhone = normalizePhone(phone);

  if (normalizedPhone) {
    // Compare the last 10 digits only, so "8137777369" and "+1 813-777-7369"
    // (stored inconsistently across manual entry / imports) still match.
    const byPhone = await db.query(
      `SELECT id, phone, email, address FROM customers
       WHERE phone IS NOT NULL
         AND RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = RIGHT($1, 10)
       LIMIT 1`,
      [normalizedPhone]
    );
    if (byPhone.rows.length > 0) return byPhone.rows[0];
  }
  if (cleanName) {
    const byName = await db.query(`SELECT id, phone, email, address FROM customers WHERE LOWER(name) = LOWER($1) LIMIT 1`, [cleanName]);
    if (byName.rows.length > 0) return byName.rows[0];
  }
  return null;
}

// Fills in phone/email if the matched record is missing them, same
// never-overwrite rule used everywhere else in this app. Creates a new
// prospect if nothing matches.
async function findOrCreateCustomerByContact({ name, phone, email, address, smsConsent }) {
  const cleanName = (name || '').trim();
  if (!cleanName) return null;
  const cleanEmail = (email || '').trim() || null;
  const cleanAddress = (address || '').trim() || null;

  const existing = await matchCustomerByContact({ name, phone });

  if (existing) {
    const sets = [];
    const values = [];
    let n = 1;
    if (!existing.phone && phone) { sets.push(`phone = $${n++}`); values.push(phone); }
    if (!existing.email && cleanEmail) { sets.push(`email = $${n++}`); values.push(cleanEmail); }
    if (!existing.address && cleanAddress) { sets.push(`address = $${n++}`); values.push(cleanAddress); }
    // A2P 10DLC compliance -- checking the order page's consent box is a
    // real, explicit opt-in event, so it's allowed to both set
    // sms_consent_at the first time and clear a prior sms_opt_out (e.g. a
    // customer who texted STOP once but is now knowingly opting back in by
    // placing a new order and checking the box again).
    if (smsConsent) {
      sets.push(`sms_consent_at = NOW()`, `sms_opt_out = false`);
    }
    if (sets.length > 0) {
      sets.push(`updated_at = NOW()`);
      values.push(existing.id);
      await db.query(`UPDATE customers SET ${sets.join(', ')} WHERE id = $${n}`, values);
    }
    return existing.id;
  }

  const created = await db.query(
    `INSERT INTO customers (name, phone, email, address, status, sales_pipeline_stage, sms_consent_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'prospect', 'prospect', $5, NOW(), NOW()) RETURNING id`,
    [cleanName, phone || null, cleanEmail, cleanAddress, smsConsent ? new Date() : null]
  );
  return created.rows[0].id;
}

// The real menu clients are ordering from THIS delivery week: every recipe
// the chef marked live per block in the Weekly Recipe Plan, each offered in
// all 5 standing formats, priced from CATEGORY_PRICES -- plus standing
// Breakfast items that have actually been ordered before (keeps stale/test
// menu entries with no real order history out of the Breakfast list).
//
// Sourced from `weekly_recipe_plan`, not the old plate-builder `menus`
// table -- same planned_week_start formula Menu Planner itself uses, so
// this always reflects whatever the chef most recently marked live there.
const GRAMS_PER_POUND = 455; // matches this app's stated "1 lb (455g)" convention everywhere else

// One aggregate query for every recipe on the plan at once, rather than one
// query per recipe -- same N+1 lesson learned earlier this session in
// /menu-planner/plates. Returns real per-pound macros, not a fabricated
// per-format estimate; there's no established weight-per-format mapping to
// scale against, so this is shown as one reference figure per recipe.
async function getPerPoundMacrosByRecipe(recipeIds) {
  if (recipeIds.length === 0) return {};
  const result = await db.query(
    `SELECT ri.recipe_id,
       SUM(COALESCE(ri.quantity_g, 0)) AS total_weight_g,
       SUM(COALESCE(ri.quantity_g, 0) * COALESCE(i.calories_per_100g, 0) / 100) AS total_calories,
       SUM(COALESCE(ri.quantity_g, 0) * COALESCE(i.protein_per_100g, 0) / 100) AS total_protein,
       SUM(COALESCE(ri.quantity_g, 0) * COALESCE(i.carbs_per_100g, 0) / 100) AS total_carbs,
       SUM(COALESCE(ri.quantity_g, 0) * COALESCE(i.fat_per_100g, 0) / 100) AS total_fat
     FROM recipe_ingredients ri
     LEFT JOIN inventory i ON ri.inventory_id = i.id
     WHERE ri.recipe_id = ANY($1)
     GROUP BY ri.recipe_id`,
    [recipeIds]
  );
  const byRecipe = {};
  for (const row of result.rows) {
    const totalWeightG = parseFloat(row.total_weight_g) || 0;
    byRecipe[row.recipe_id] = totalWeightG > 0
      ? {
          calories: Math.round((parseFloat(row.total_calories) * GRAMS_PER_POUND) / totalWeightG),
          protein_g: ((parseFloat(row.total_protein) * GRAMS_PER_POUND) / totalWeightG).toFixed(1),
          carbs_g: ((parseFloat(row.total_carbs) * GRAMS_PER_POUND) / totalWeightG).toFixed(1),
          fat_g: ((parseFloat(row.total_fat) * GRAMS_PER_POUND) / totalWeightG).toFixed(1),
        }
      : null;
  }
  return byRecipe;
}

// Resolves the delivery week to actually show customers: the soonest
// explicitly-published week on or after the week that's currently live
// (today's own delivery week) -- not a rigid "always exactly 7 days from
// today" formula. That formula only matched reality when a chef published
// on schedule exactly one week ahead; it silently ignored a week published
// late (e.g. covering THIS week) or pre-published further out, since
// /menu-planner/publish now accepts an explicit week_start for either case.
// Falls back to the plain next-week formula (unpublished) when nothing is
// published yet, so the existing "menuReady: false" empty state is unchanged.
async function resolveCustomerFacingWeekStart() {
  const currentWeekResult = await db.query(`
    SELECT (date_trunc('week', NOW() + interval '1 day') - interval '1 day')::date AS sunday
  `);
  const currentWeekStart = currentWeekResult.rows[0].sunday.toISOString().slice(0, 10);

  const publishedResult = await db.query(
    `SELECT planned_week_start FROM weekly_menu_publish_state
     WHERE planned_week_start >= $1
     ORDER BY planned_week_start ASC
     LIMIT 1`,
    [currentWeekStart]
  );
  if (publishedResult.rows.length > 0) {
    return publishedResult.rows[0].planned_week_start.toISOString().slice(0, 10);
  }

  const nextWeekResult = await db.query(`
    SELECT (date_trunc('week', NOW() + interval '1 day') - interval '1 day' + interval '7 days')::date AS sunday
  `);
  return nextWeekResult.rows[0].sunday.toISOString().slice(0, 10);
}

async function getWeeklyMenu() {
  const weekStart = await resolveCustomerFacingWeekStart();

  const planResult = await db.query(
    `SELECT wrp.block, r.recipe_id, r.name, r.category
     FROM weekly_recipe_plan wrp
     JOIN recipes r ON r.recipe_id = wrp.recipe_id
     WHERE wrp.planned_week_start = $1
     ORDER BY r.name`,
    [weekStart]
  );

  const breakfastResult = await db.query(`
    SELECT DISTINCT m.id, m.name, m.price
    FROM menus m
    JOIN orders o ON o.menu_id = m.id
    WHERE m.category = 'Breakfast'
    ORDER BY m.name
  `);

  const macrosByRecipe = await getPerPoundMacrosByRecipe(planResult.rows.map((r) => r.recipe_id));
  const recipeFormatLabels = await plateConfig.getRecipeFormatLabels();
  const categoryPrices = await plateConfig.getCategoryPrices();
  // Per-recipe price overrides (recipe_format_overrides) -- "mostly comes
  // as standard unless checked and changed" in the admin panel. Only
  // affects price here; portion sizes for recipe-servings math are
  // overridden separately, at the point a specific recipe is being edited
  // (see adminRecipes.js / Recipes.tsx), not in this shared weekly-menu view.
  const overridesByRecipe = await plateConfig.getOverridesForRecipes(planResult.rows.map((r) => r.recipe_id));

  // Staff-curated plate combos (see POST /api/admin/menu-planner/plate-options)
  // -- a protein's featured plate, if any, pre-selects its default sides on
  // the ordering page without taking away the customer's ability to swap
  // format or any individual side.
  const plateOptionsResult = await db.query(
    `SELECT po.protein_recipe_id, po.block, po.name, po.side_recipe_ids, po.extra_ingredients,
            ARRAY(SELECT r.name FROM recipes r WHERE r.recipe_id = ANY(po.side_recipe_ids)) AS side_names
     FROM weekly_plate_options po
     WHERE po.planned_week_start = $1`,
    [weekStart]
  );
  const featuredByRecipeAndBlock = {};
  for (const po of plateOptionsResult.rows) {
    // Flat extras (e.g. maple syrup on a breakfast plate, parmesan on a
    // pasta plate) -- always included as curated, never a swappable side
    // or a separate customer-facing add-on charge, so their macros/cost
    // are resolved once here and just added into the plate's totals.
    const extraIngredients = await resolveExtraIngredients(po.extra_ingredients);
    featuredByRecipeAndBlock[`${po.protein_recipe_id}:${po.block}`] = {
      name: po.name,
      defaultSideRecipeIds: po.side_recipe_ids,
      defaultSideNames: po.side_names,
      extraIngredients: extraIngredients.map((i) => ({
        name: i.name,
        grams: i.grams,
        calories: i.calories,
        protein_g: i.protein_g,
        carbs_g: i.carbs_g,
        fat_g: i.fat_g,
      })),
    };
  }

  const buildBlock = (block) =>
    planResult.rows
      .filter((r) => r.block === block)
      .map((r) => {
        // A breakfast-category recipe added straight to a block (vs. the
        // separate standing Breakfast list above) still only ever sells as
        // one flat-priced plate, never the 5 protein formats -- same
        // Breakfast plate_formats row the admin panel prices it from.
        const formatLabels = (r.category || '').toLowerCase() === 'breakfast' ? ['Breakfast'] : recipeFormatLabels;
        return {
          recipeId: r.recipe_id,
          name: r.name,
          category: r.category,
          perPound: macrosByRecipe[r.recipe_id] || null,
          formats: formatLabels.map((label) => {
            const override = overridesByRecipe[`${r.recipe_id}:${label}`];
            return {
              id: label.toLowerCase().replace(/\s+/g, ''),
              label,
              price: override ? override.priceCents / 100 : categoryPrices[label],
            };
          }),
          featuredPlate: featuredByRecipeAndBlock[`${r.recipe_id}:${block}`] || null,
        };
      });

  const monday = buildBlock('monday');
  const thursday = buildBlock('thursday');

  // Ready means "the chef explicitly published this week" -- not just
  // "a block happens to have a recipe in it". Without this, every in-
  // progress edit while building the week (Save Block, Add to Block) would
  // go instantly live to real customers before the plan was finished.
  const publishResult = await db.query(
    'SELECT 1 FROM weekly_menu_publish_state WHERE planned_week_start = $1',
    [weekStart]
  );

  return {
    weekStart,
    monday,
    thursday,
    breakfast: breakfastResult.rows,
    menuReady: publishResult.rows.length > 0,
  };
}

module.exports = {
  SIDE_FORMAT,
  SAUCE_ADDON_FORMAT,
  ADD_ON_FORMATS,
  getAddonPricing,
  guessByTheLbType,
  findOrCreateMenu,
  createPosOrders,
  createPosTicket,
  matchCustomerByContact,
  findOrCreateCustomerByContact,
  getWeeklyMenu,
};
