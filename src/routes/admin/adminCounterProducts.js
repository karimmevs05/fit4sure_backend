// The storefront counter's standing catalog (Grab & Go hot/cold, Hot
// Case) -- separate from the rotating weekly_recipe_plan. See
// migrations/create_counter_products.sql for why.

const express = require('express');
const router = express.Router();
const db = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const plateConfig = require('../../services/plateConfig');

router.use(requireAuth, requireRole('admin'));

// Hot Case switches from Breakfast to Lunch at this hour (24h), in the
// store's own real timezone -- Florida (handles EST/EDT automatically).
// The deployed server itself runs in UTC (Railway's default), so
// Date.getHours() here would silently use the wrong clock entirely --
// e.g. 8am real Florida time is already 12-13 UTC, well past any
// breakfast cutoff, so the counter would default to Lunch all morning.
// One constant, easy to move if the real cutoff differs.
const LUNCH_STARTS_HOUR = 11;
const STORE_TIMEZONE = 'America/New_York';

function currentDaypart() {
  // hourCycle: 'h23' (not hour12: false) -- some Intl implementations format
  // hour12:false's midnight as "24" rather than "0", which would wrongly
  // satisfy ">= LUNCH_STARTS_HOUR".
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: STORE_TIMEZONE, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
  return hour < LUNCH_STARTS_HOUR ? 'breakfast' : 'lunch';
}

// --- Product types (Drink, Snack, etc.) ---
// Reusable, staff-creatable categories for Grab & Go items -- see
// migrations/create_product_types.sql. Hot Case doesn't use these; its
// items are already typed by their linked recipe + plate format.

// GET /api/admin/counter-products/product-types
router.get('/product-types', async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM product_types ORDER BY name');
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error listing product types:', error);
    res.status(500).json({ error: 'Failed to list product types' });
  }
});

// POST /api/admin/counter-products/product-types { name, storage?, defaultShelfLifeDays? }
router.post('/product-types', async (req, res) => {
  try {
    const { name, storage, defaultShelfLifeDays } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    const result = await db.query(
      `INSERT INTO product_types (name, storage, default_shelf_life_days) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING *`,
      [name.trim(), storage || null, defaultShelfLifeDays || null]
    );
    res.status(201).json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error creating product type:', error);
    res.status(400).json({ error: error.message || 'Failed to create product type' });
  }
});

// PUT /api/admin/counter-products/product-types/:id { storage?, defaultShelfLifeDays? }
router.put('/product-types/:id', async (req, res) => {
  try {
    const { storage, defaultShelfLifeDays } = req.body;
    const result = await db.query(
      `UPDATE product_types SET storage = COALESCE($1, storage), default_shelf_life_days = COALESCE($2, default_shelf_life_days), updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [storage || null, defaultShelfLifeDays || null, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Product type not found' });
    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error updating product type:', error);
    res.status(500).json({ error: 'Failed to update product type' });
  }
});

// --- Add-ons (chocolate chips, extra egg, extra protein, etc.) ---
// A flat, shared list offered alongside any flat-priced Hot Case item (the
// made-to-order breakfast plates) -- see
// migrations/create_product_addons.sql. Not tied to one specific product
// the way counter_product_variants is.

// GET /api/admin/counter-products/addons
router.get('/addons', async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM product_addons ORDER BY sort_order');
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error listing product addons:', error);
    res.status(500).json({ error: 'Failed to list product addons' });
  }
});

// POST /api/admin/counter-products/addons { name, priceCents }
router.post('/addons', async (req, res) => {
  try {
    const { name, priceCents } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    if (priceCents == null || priceCents < 0) return res.status(400).json({ error: 'priceCents must be a non-negative number' });
    const sortResult = await db.query('SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM product_addons');
    const result = await db.query(
      `INSERT INTO product_addons (name, price_cents, sort_order) VALUES ($1, $2, $3) RETURNING *`,
      [name.trim(), priceCents, sortResult.rows[0].next]
    );
    res.status(201).json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error creating product addon:', error);
    res.status(400).json({ error: error.message || 'Failed to create product addon' });
  }
});

// PUT /api/admin/counter-products/addons/:id { name?, priceCents?, active? }
router.put('/addons/:id', async (req, res) => {
  try {
    const { name, priceCents, active } = req.body;
    const fields = [];
    const values = [];
    let n = 1;
    const set = (col, val) => { fields.push(`${col} = $${n++}`); values.push(val); };
    if (name !== undefined) set('name', name);
    if (priceCents !== undefined) set('price_cents', priceCents);
    if (active !== undefined) set('active', active);
    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    values.push(req.params.id);
    const result = await db.query(`UPDATE product_addons SET ${fields.join(', ')} WHERE id = $${n} RETURNING *`, values);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Product addon not found' });
    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error updating product addon:', error);
    res.status(400).json({ error: error.message || 'Failed to update product addon' });
  }
});

// --- Included choice groups (e.g. "Protein": Bacon/Turkey Bacon/Chicken
// Sausage/Regular Sausage) ---
// A required, no-charge choice a specific plate opts into (see
// migrations/create_product_choice_groups.sql) -- distinct from add-ons
// (optional, priced) and variants (different prices). Reusable across
// products; a product links in via counter_products.included_choice_group_id.

// GET /api/admin/counter-products/choice-groups -- every group with its options nested.
router.get('/choice-groups', async (req, res) => {
  try {
    const groups = await db.query('SELECT * FROM product_choice_groups ORDER BY name');
    const options = await db.query('SELECT * FROM product_choice_options ORDER BY group_id, sort_order');
    const optionsByGroup = new Map();
    for (const row of options.rows) {
      if (!optionsByGroup.has(row.group_id)) optionsByGroup.set(row.group_id, []);
      optionsByGroup.get(row.group_id).push({ id: row.id, label: row.label });
    }
    res.json({ data: groups.rows.map((g) => ({ id: g.id, name: g.name, options: optionsByGroup.get(g.id) || [] })) });
  } catch (error) {
    console.error('Error listing choice groups:', error);
    res.status(500).json({ error: 'Failed to list choice groups' });
  }
});

// POST /api/admin/counter-products/choice-groups { name, options: string[] }
router.post('/choice-groups', async (req, res) => {
  const client = await db.connect();
  try {
    const { name, options } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    if (!Array.isArray(options) || options.length < 2) return res.status(400).json({ error: 'At least 2 options are required' });

    await client.query('BEGIN');
    const groupResult = await client.query('INSERT INTO product_choice_groups (name) VALUES ($1) RETURNING id', [name.trim()]);
    const groupId = groupResult.rows[0].id;
    for (let i = 0; i < options.length; i++) {
      await client.query('INSERT INTO product_choice_options (group_id, label, sort_order) VALUES ($1, $2, $3)', [groupId, options[i].trim(), i]);
    }
    await client.query('COMMIT');
    res.status(201).json({ data: { id: groupId, name: name.trim(), options: options.map((o, i) => ({ label: o.trim(), sortOrder: i })) } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error creating choice group:', error);
    res.status(400).json({ error: error.message || 'Failed to create choice group' });
  } finally {
    client.release();
  }
});

// --- Daily counter stock ("Egg Platter: 7 left today") ---
// Opt-in per product per day -- see migrations/create_counter_product_stock.sql.
// A product with no row for the given date is untracked and sells without
// limit, same as before this feature existed.

// GET /api/admin/counter-products/stock?date=YYYY-MM-DD - every active
// counter product (both sections), LEFT JOINed so untracked items show
// quantityOnHand: null rather than being omitted.
router.get('/stock', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const result = await db.query(
      `SELECT cp.id, cp.name, cp.section, cp.active, s.quantity_on_hand
       FROM counter_products cp
       LEFT JOIN counter_product_stock s ON s.counter_product_id = cp.id AND s.stock_date = $1
       WHERE cp.active = true
       ORDER BY cp.section, cp.sort_order, cp.name`,
      [date]
    );
    res.json({ data: result.rows.map((row) => ({
      id: row.id, name: row.name, section: row.section,
      quantityOnHand: row.quantity_on_hand,
    })) });
  } catch (error) {
    console.error('Error listing counter product stock:', error);
    res.status(500).json({ error: 'Failed to list counter product stock' });
  }
});

// PUT /api/admin/counter-products/stock { counterProductId, quantityOnHand, date? } -
// staff sets (not increments) today's count, e.g. at the start of a shift.
router.put('/stock', async (req, res) => {
  try {
    const { counterProductId, quantityOnHand, date } = req.body;
    if (!counterProductId || quantityOnHand == null) {
      return res.status(400).json({ error: 'counterProductId and quantityOnHand are required' });
    }
    if (!Number.isInteger(quantityOnHand) || quantityOnHand < 0) {
      return res.status(400).json({ error: 'quantityOnHand must be a non-negative integer' });
    }
    const stockDate = date || new Date().toISOString().slice(0, 10);
    const result = await db.query(
      `INSERT INTO counter_product_stock (counter_product_id, stock_date, quantity_on_hand, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (counter_product_id, stock_date) DO UPDATE SET quantity_on_hand = EXCLUDED.quantity_on_hand, updated_at = NOW()
       RETURNING *`,
      [counterProductId, stockDate, quantityOnHand]
    );
    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error setting counter product stock:', error);
    res.status(400).json({ error: error.message || 'Failed to set counter product stock' });
  }
});

// Shared by GET / and GET /catalog/live -- one query for every variant
// row, grouped by its parent, instead of N+1 per-product lookups.
async function getVariantsByProductId() {
  const result = await db.query(`SELECT * FROM counter_product_variants ORDER BY counter_product_id, sort_order`);
  const byProductId = new Map();
  for (const row of result.rows) {
    if (!byProductId.has(row.counter_product_id)) byProductId.set(row.counter_product_id, []);
    byProductId.get(row.counter_product_id).push(row);
  }
  return byProductId;
}

function validateVariants(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return 'variants is required and must be a non-empty array when pricingMode is "variant"';
  for (const v of variants) {
    if (!v.label?.trim() || v.priceCents == null || v.priceCents < 0) return 'each variant needs a label and a non-negative priceCents';
  }
  return null;
}

async function replaceVariants(client, counterProductId, variants) {
  await client.query('DELETE FROM counter_product_variants WHERE counter_product_id = $1', [counterProductId]);
  for (let i = 0; i < variants.length; i++) {
    await client.query(
      `INSERT INTO counter_product_variants (counter_product_id, label, price_cents, sort_order) VALUES ($1, $2, $3, $4)`,
      [counterProductId, variants[i].label.trim(), variants[i].priceCents, i]
    );
  }
}

// GET /api/admin/counter-products - full catalog for the management page
// (every row, active or not).
router.get('/', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT cp.*, r.name AS recipe_name, pt.name AS product_type_name
       FROM counter_products cp
       LEFT JOIN recipes r ON r.recipe_id = cp.recipe_id
       LEFT JOIN product_types pt ON pt.id = cp.product_type_id
       ORDER BY cp.section, cp.sort_order, cp.name`
    );
    const variantsByProductId = await getVariantsByProductId();
    const rows = result.rows.map((row) => ({
      ...row,
      variants: (variantsByProductId.get(row.id) || []).map((v) => ({ id: v.id, label: v.label, priceCents: v.price_cents })),
    }));
    res.json({ data: rows });
  } catch (error) {
    console.error('Error listing counter products:', error);
    res.status(500).json({ error: 'Failed to list counter products' });
  }
});

// POST /api/admin/counter-products { ..., variants?: [{label, priceCents}] }
// Variant pricing (e.g. "Small"/"Large", each its own price) is a third
// pricingMode alongside the existing flat/format -- see
// migrations/create_counter_product_variants.sql.
router.post('/', async (req, res) => {
  const client = await db.connect();
  try {
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, productTypeId, portionSizeLabel, variants, plateRole } = req.body;
    if (!name || !section || !pricingMode) {
      return res.status(400).json({ error: 'name, section, and pricingMode are required' });
    }
    if (pricingMode === 'format' && !recipeId) {
      return res.status(400).json({ error: 'recipeId is required when pricingMode is "format"' });
    }
    if (pricingMode === 'flat' && flatPriceCents == null) {
      return res.status(400).json({ error: 'flatPriceCents is required when pricingMode is "flat"' });
    }
    if (pricingMode === 'variant') {
      const variantError = validateVariants(variants);
      if (variantError) return res.status(400).json({ error: variantError });
    }
    if (section !== 'hot_case' && !productTypeId) {
      return res.status(400).json({ error: 'productTypeId is required for Grab & Go items' });
    }
    if (plateRole && !['protein', 'side'].includes(plateRole)) {
      return res.status(400).json({ error: 'plateRole must be "protein" or "side"' });
    }

    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO counter_products (name, section, recipe_id, pricing_mode, flat_price_cents, daypart, sort_order, product_type_id, portion_size_label, plate_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [name, section, recipeId || null, pricingMode, pricingMode === 'flat' ? flatPriceCents : null, daypart || 'all', sortOrder || 0,
       section === 'hot_case' ? null : productTypeId, portionSizeLabel || null, plateRole || null]
    );
    const counterProduct = result.rows[0];
    if (pricingMode === 'variant') await replaceVariants(client, counterProduct.id, variants);
    await client.query('COMMIT');
    res.status(201).json({ data: counterProduct });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error creating counter product:', error);
    res.status(400).json({ error: error.message || 'Failed to create counter product' });
  } finally {
    client.release();
  }
});

// PUT /api/admin/counter-products/:id - partial update (including
// toggling `active`, the way a product gets retired without losing
// history). variants, when provided, replaces the whole variant list --
// same "set is edited as a whole" semantics as product_recipes.
router.put('/:id', async (req, res) => {
  const client = await db.connect();
  try {
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, active, productTypeId, portionSizeLabel, variants, productId, includedChoiceGroupId, plateRole, tagline } = req.body;
    if (plateRole !== undefined && plateRole !== null && !['protein', 'side'].includes(plateRole)) {
      return res.status(400).json({ error: 'plateRole must be "protein", "side", or null' });
    }
    if (variants !== undefined) {
      const variantError = validateVariants(variants);
      if (variantError) return res.status(400).json({ error: variantError });
    }

    const fields = [];
    const values = [];
    let n = 1;
    const set = (col, val) => { fields.push(`${col} = $${n++}`); values.push(val); };

    if (name !== undefined) set('name', name);
    if (section !== undefined) set('section', section);
    if (recipeId !== undefined) set('recipe_id', recipeId);
    if (pricingMode !== undefined) set('pricing_mode', pricingMode);
    if (flatPriceCents !== undefined) set('flat_price_cents', flatPriceCents);
    if (daypart !== undefined) set('daypart', daypart);
    if (sortOrder !== undefined) set('sort_order', sortOrder);
    if (active !== undefined) set('active', active);
    if (productTypeId !== undefined) set('product_type_id', productTypeId);
    if (portionSizeLabel !== undefined) set('portion_size_label', portionSizeLabel);
    // Links this Hot Case/Grab & Go row to a real declared Products-page
    // product (see migrations/create_products_and_product_recipes.sql) --
    // how a multi-recipe product's real POS sales get attributed back to
    // it (see adminProductCatalog.js's statsByProductId roll-up).
    if (productId !== undefined) set('product_id', productId);
    // A required, no-charge choice this plate's menu listing describes
    // (e.g. "with bacon, turkey bacon, chicken sausage or regular
    // sausage") -- see migrations/create_product_choice_groups.sql.
    if (includedChoiceGroupId !== undefined) set('included_choice_group_id', includedChoiceGroupId);
    // Build-your-own counter plates: marks this flat-priced row as a
    // selectable protein or side -- see
    // migrations/add_plate_role_to_counter_products.sql.
    if (plateRole !== undefined) set('plate_role', plateRole);
    // Short, optional selling-point line shown under the price on the
    // public /order page -- see migrations/add_tagline_to_counter_products.sql.
    if (tagline !== undefined) set('tagline', tagline?.trim() || null);

    await client.query('BEGIN');
    let counterProduct;
    if (fields.length > 0) {
      fields.push(`updated_at = NOW()`);
      values.push(req.params.id);
      const result = await client.query(`UPDATE counter_products SET ${fields.join(', ')} WHERE id = $${n} RETURNING *`, values);
      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Counter product not found' });
      }
      counterProduct = result.rows[0];
    }
    if (variants !== undefined) await replaceVariants(client, req.params.id, variants);
    await client.query('COMMIT');
    res.json({ data: counterProduct || { id: Number(req.params.id) } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating counter product:', error);
    res.status(400).json({ error: error.message || 'Failed to update counter product' });
  } finally {
    client.release();
  }
});

// GET /api/admin/counter-products/catalog - shaped for the counter POS
// screen: active items only, format-priced items carry every plate_formats
// price (the POS still shows all five sizes), flat items carry their one
// price. currentDaypart tells the POS which filter to default to; the POS
// itself keeps the manual override, so every daypart's items are still sent.
// Shared by the admin route below and the public takeout ordering page
// (publicCounterOrdering.js) -- one real source of truth for "what's
// sellable right now and at what price," so the two surfaces can never
// quote different catalogs or prices.
async function getLiveCatalog() {
  const result = await db.query(
    `SELECT cp.*, r.name AS recipe_name, pt.name AS product_type_name, pcg.name AS included_choice_group_name,
            s.quantity_on_hand
     FROM counter_products cp
     LEFT JOIN recipes r ON r.recipe_id = cp.recipe_id
     LEFT JOIN product_types pt ON pt.id = cp.product_type_id
     LEFT JOIN product_choice_groups pcg ON pcg.id = cp.included_choice_group_id
     LEFT JOIN counter_product_stock s ON s.counter_product_id = cp.id AND s.stock_date = CURRENT_DATE
     WHERE cp.active = true
     ORDER BY cp.section, cp.sort_order, cp.name`
  );
  // Only the 5 real recipe formats (Regular/Large/High Protein/Low
  // Carb/1 Pound) belong on a Hot Case dish -- getCategoryPrices() also
  // carries Breakfast and the two $0 add-on placeholders (Included
  // Side/Sauce Add-On), neither of which make sense as a format pill
  // for a recipe here. getRecipeFormatLabels() already excludes both.
  const allCategoryPrices = await plateConfig.getCategoryPrices();
  const recipeFormatLabels = await plateConfig.getRecipeFormatLabels();
  const categoryPrices = Object.fromEntries(
    Object.entries(allCategoryPrices).filter(([label]) => recipeFormatLabels.includes(label))
  );
  const variantsByProductId = await getVariantsByProductId();

  // Included choice options (e.g. Bacon/Turkey Bacon/Chicken
  // Sausage/Regular Sausage), keyed by group -- only fetched if any item
  // actually uses one.
  const choiceGroupIds = [...new Set(result.rows.map((r) => r.included_choice_group_id).filter((id) => id != null))];
  const optionsByGroupId = new Map();
  if (choiceGroupIds.length > 0) {
    const optionsResult = await db.query(
      'SELECT group_id, label FROM product_choice_options WHERE group_id = ANY($1) ORDER BY group_id, sort_order',
      [choiceGroupIds]
    );
    for (const row of optionsResult.rows) {
      if (!optionsByGroupId.has(row.group_id)) optionsByGroupId.set(row.group_id, []);
      optionsByGroupId.get(row.group_id).push(row.label);
    }
  }

  const items = result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    recipeName: row.recipe_name,
    recipeId: row.recipe_id,
    section: row.section,
    productType: row.product_type_name,
    portionSizeLabel: row.portion_size_label,
    daypart: row.daypart,
    pricingMode: row.pricing_mode,
    flatPrice: row.flat_price_cents != null ? row.flat_price_cents / 100 : null,
    formatPrices: row.pricing_mode === 'format' ? categoryPrices : null,
    variantPrices: row.pricing_mode === 'variant'
      ? (variantsByProductId.get(row.id) || []).map((v) => ({ label: v.label, price: v.price_cents / 100 }))
      : null,
    includedChoice: row.included_choice_group_id
      ? { groupName: row.included_choice_group_name, options: optionsByGroupId.get(row.included_choice_group_id) || [] }
      : null,
    // null means untracked (sells without limit, same as before this
    // feature existed) -- see migrations/create_counter_product_stock.sql.
    stockOnHand: row.quantity_on_hand,
    // Build-your-own counter plates: 'protein' | 'side' | null. See
    // migrations/add_plate_role_to_counter_products.sql.
    plateRole: row.plate_role,
    // Short, optional selling-point line shown under the price on the
    // public /order page -- see migrations/add_tagline_to_counter_products.sql.
    tagline: row.tagline,
  }));

  // Add-ons are a flat, shared list (not per-product) offered alongside
  // any flat-priced Hot Case item -- see migrations/create_product_addons.sql.
  const addonsResult = await db.query('SELECT id, name, price_cents FROM product_addons WHERE active = true ORDER BY sort_order');
  const addons = addonsResult.rows.map((row) => ({ id: row.id, name: row.name, price: row.price_cents / 100 }));

  return { items, addons, currentDaypart: currentDaypart() };
}

router.get('/catalog/live', async (req, res) => {
  try {
    res.json({ data: await getLiveCatalog() });
  } catch (error) {
    console.error('Error fetching counter catalog:', error);
    res.status(500).json({ error: 'Failed to fetch counter catalog' });
  }
});

module.exports = router;
module.exports.getLiveCatalog = getLiveCatalog;
