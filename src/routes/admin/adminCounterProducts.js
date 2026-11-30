// The storefront counter's standing catalog (Grab & Go hot/cold, Hot
// Case) -- separate from the rotating weekly_recipe_plan. See
// migrations/create_counter_products.sql for why.

const express = require('express');
const router = express.Router();
const db = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const plateConfig = require('../../services/plateConfig');

router.use(requireAuth, requireRole('admin'));

// Hot Case switches from Breakfast to Lunch at this hour (24h, local server
// time). One constant, easy to move if the real cutoff differs.
const LUNCH_STARTS_HOUR = 11;

function currentDaypart() {
  return new Date().getHours() < LUNCH_STARTS_HOUR ? 'breakfast' : 'lunch';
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
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error listing counter products:', error);
    res.status(500).json({ error: 'Failed to list counter products' });
  }
});

// POST /api/admin/counter-products
router.post('/', async (req, res) => {
  try {
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, productTypeId, portionSizeLabel } = req.body;
    if (!name || !section || !pricingMode) {
      return res.status(400).json({ error: 'name, section, and pricingMode are required' });
    }
    if (pricingMode === 'format' && !recipeId) {
      return res.status(400).json({ error: 'recipeId is required when pricingMode is "format"' });
    }
    if (pricingMode === 'flat' && flatPriceCents == null) {
      return res.status(400).json({ error: 'flatPriceCents is required when pricingMode is "flat"' });
    }
    if (section !== 'hot_case' && !productTypeId) {
      return res.status(400).json({ error: 'productTypeId is required for Grab & Go items' });
    }

    const result = await db.query(
      `INSERT INTO counter_products (name, section, recipe_id, pricing_mode, flat_price_cents, daypart, sort_order, product_type_id, portion_size_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [name, section, recipeId || null, pricingMode, flatPriceCents ?? null, daypart || 'all', sortOrder || 0,
       section === 'hot_case' ? null : productTypeId, portionSizeLabel || null]
    );
    res.status(201).json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error creating counter product:', error);
    res.status(400).json({ error: error.message || 'Failed to create counter product' });
  }
});

// PUT /api/admin/counter-products/:id - partial update (including
// toggling `active`, the way a product gets retired without losing history).
router.put('/:id', async (req, res) => {
  try {
    const { name, section, recipeId, pricingMode, flatPriceCents, daypart, sortOrder, active, productTypeId, portionSizeLabel } = req.body;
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

    if (fields.length === 0) return res.status(400).json({ error: 'No fields to update' });
    fields.push(`updated_at = NOW()`);
    values.push(req.params.id);

    const result = await db.query(
      `UPDATE counter_products SET ${fields.join(', ')} WHERE id = $${n} RETURNING *`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Counter product not found' });
    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error updating counter product:', error);
    res.status(400).json({ error: error.message || 'Failed to update counter product' });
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
    }));

    res.json({ data: { items, currentDaypart: currentDaypart() } });
  } catch (error) {
    console.error('Error fetching counter catalog:', error);
    res.status(500).json({ error: 'Failed to fetch counter catalog' });
  }
});

module.exports = router;
