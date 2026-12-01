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
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, productTypeId, portionSizeLabel, variants } = req.body;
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

    await client.query('BEGIN');
    const result = await client.query(
      `INSERT INTO counter_products (name, section, recipe_id, pricing_mode, flat_price_cents, daypart, sort_order, product_type_id, portion_size_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [name, section, recipeId || null, pricingMode, pricingMode === 'flat' ? flatPriceCents : null, daypart || 'all', sortOrder || 0,
       section === 'hot_case' ? null : productTypeId, portionSizeLabel || null]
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
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, active, productTypeId, portionSizeLabel, variants, productId } = req.body;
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
router.get('/catalog/live', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT cp.*, r.name AS recipe_name, pt.name AS product_type_name
       FROM counter_products cp
       LEFT JOIN recipes r ON r.recipe_id = cp.recipe_id
       LEFT JOIN product_types pt ON pt.id = cp.product_type_id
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
    }));

    // Add-ons are a flat, shared list (not per-product) offered alongside
    // any flat-priced Hot Case item -- see migrations/create_product_addons.sql.
    const addonsResult = await db.query('SELECT id, name, price_cents FROM product_addons WHERE active = true ORDER BY sort_order');
    const addons = addonsResult.rows.map((row) => ({ id: row.id, name: row.name, price: row.price_cents / 100 }));

    res.json({ data: { items, addons, currentDaypart: currentDaypart() } });
  } catch (error) {
    console.error('Error fetching counter catalog:', error);
    res.status(500).json({ error: 'Failed to fetch counter catalog' });
  }
});

module.exports = router;
