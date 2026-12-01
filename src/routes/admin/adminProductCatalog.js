// Cross-catalog product view. A product is a real, declared thing built
// from one or more recipes at real gram amounts (see
// migrations/create_products_and_product_recipes.sql) -- same "pick
// recipes, see live combined cost" model as the Custom Plate Builder
// (RecipePicker/PlateCostSimulator on Menu Planner), not a single recipe
// flagged true. A product's own name and price are set when it's built,
// not inferred from a recipe or an order-form row. Real order stats (when
// any exist) are joined in from menus/orders for the single-recipe case
// (a product built from exactly one recipe can still show its pre-existing
// order history); a true multi-recipe combo has no such history since it
// never existed as a declared thing before. Grab & Go flat items are
// already a real product list (counter_products), not inferred from
// anything.

const express = require('express');
const router = express.Router();
const db = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { getReceiptFallbackPriceCents } = require('../../utils/recipeCost');
const { calculateIngredientCost, costPerPoundCents, calculateRecipeMacros } = require('./adminRecipes');

router.use(requireAuth, requireRole('admin'));

const GRAMS_PER_POUND = 453.592;

async function getRecipeCostPerPoundCents(recipeId, servings) {
  const ingredientsResult = await db.query(
    `SELECT ri.quantity_g, i.name, i.unit_price_cents FROM recipe_ingredients ri
     LEFT JOIN inventory i ON ri.inventory_id = i.id WHERE ri.recipe_id = $1`,
    [recipeId]
  );
  let totalCostCents = 0;
  for (const ing of ingredientsResult.rows) {
    const unitPriceCents = ing.unit_price_cents ?? (ing.name ? await getReceiptFallbackPriceCents(ing.name) : null);
    totalCostCents += calculateIngredientCost(unitPriceCents, ing.quantity_g);
  }
  const { totalWeightG } = await calculateRecipeMacros(recipeId, servings || 1);
  return costPerPoundCents(totalCostCents, totalWeightG);
}

// Same bold-stripping as adminOrders.js's importOrderRow -- order-form meal
// names sometimes bake the delivery day in using Unicode Mathematical Bold
// styling ("Steak Bowl — 𝐓𝐡𝐮𝐫𝐬𝐝𝐚𝐲 𝐃𝐞𝐥𝐢𝐯𝐞𝐫𝐲"), which never matches a plain
// recipe name as-is.
function normalizeUnicodeBold(str) {
  return (str || '').replace(/[\u{1D400}-\u{1D433}]/gu, (ch) => {
    const cp = ch.codePointAt(0);
    if (cp <= 0x1D419) return String.fromCharCode(cp - 0x1D400 + 65);
    return String.fromCharCode(cp - 0x1D41A + 97);
  }).replace(/\s*[-—–]\s*(monday|thursday)\s+delivery\s*$/i, '').trim();
}

function margin(priceCents, ingredientCostCents, packagingCostCents) {
  if (ingredientCostCents == null) return { marginCents: null, marginPct: null };
  const cost = ingredientCostCents + (packagingCostCents || 0);
  const marginCents = priceCents - cost;
  const marginPct = priceCents > 0 ? Math.round((marginCents / priceCents) * 1000) / 10 : null;
  return { marginCents, marginPct };
}

// Real order stats, resolved back to a recipe_id the same way the label
// system and Counter Products already do: menu_plan_recipes when it's
// there, else a normalized name match -- only a small fraction of
// ever-ordered menus have the former (it's only written when a dish is
// synced through the Weekly Recipe Plan).
async function getStatsByRecipeId() {
  const soldResult = await db.query(
    `SELECT m.name, m.category, m.price,
            (SELECT recipe_id FROM menu_plan_recipes WHERE menu_id = m.id ORDER BY id DESC LIMIT 1) AS recipe_id,
            COUNT(o.id)::int AS order_count, COALESCE(SUM(o.quantity), 0)::int AS units_sold,
            COALESCE(SUM(o.total_price), 0) AS revenue
     FROM menus m
     JOIN orders o ON o.menu_id = m.id
     GROUP BY m.id, m.name, m.category, m.price`
  );
  const allRecipeNames = await db.query('SELECT recipe_id, LOWER(name) AS lname FROM recipes');
  const recipeIdByName = new Map(allRecipeNames.rows.map((r) => [r.lname, r.recipe_id]));

  const statsByRecipeId = new Map();
  for (const row of soldResult.rows) {
    const recipeId = row.recipe_id || recipeIdByName.get(normalizeUnicodeBold(row.name).toLowerCase());
    if (!recipeId) continue;
    const revenueCents = Math.round(parseFloat(row.revenue || 0) * 100);
    const existing = statsByRecipeId.get(recipeId);
    if (existing) {
      existing.orderCount += row.order_count;
      existing.unitsSold += row.units_sold;
      existing.revenueCents += revenueCents;
    } else {
      statsByRecipeId.set(recipeId, { orderCount: row.order_count, unitsSold: row.units_sold, revenueCents });
    }
  }
  return statsByRecipeId;
}

// Real POS sales, keyed by the exact counter_products row sold (see
// migrations/add_counter_product_id_to_orders.sql) -- no name/recipe
// matching involved, since the POS cart carries the catalog row's own id
// straight through to the order.
async function getStatsByCounterProductId() {
  const result = await db.query(
    `SELECT counter_product_id, COUNT(*)::int AS order_count, COALESCE(SUM(quantity), 0)::int AS units_sold,
            COALESCE(SUM(total_price), 0) AS revenue
     FROM orders WHERE counter_product_id IS NOT NULL AND payment_status = 'paid'
     GROUP BY counter_product_id`
  );
  return new Map(result.rows.map((row) => [
    row.counter_product_id,
    { orderCount: row.order_count, unitsSold: row.units_sold, revenueCents: Math.round(parseFloat(row.revenue || 0) * 100) },
  ]));
}

// Variant rows (Small/Large-style custom pricing) for every Grab & Go item
// that has any -- see migrations/create_counter_product_variants.sql.
async function getVariantsByCounterProductId() {
  const result = await db.query('SELECT * FROM counter_product_variants ORDER BY counter_product_id, sort_order');
  const byProductId = new Map();
  for (const row of result.rows) {
    if (!byProductId.has(row.counter_product_id)) byProductId.set(row.counter_product_id, []);
    byProductId.get(row.counter_product_id).push(row);
  }
  return byProductId;
}

function addStats(a, b) {
  return { orderCount: a.orderCount + b.orderCount, unitsSold: a.unitsSold + b.unitsSold, revenueCents: a.revenueCents + b.revenueCents };
}

// Real POS sales, keyed by the exact product_addons row sold (see
// migrations/add_product_addon_id_to_orders.sql) -- without this, an
// add-on's real revenue/tax would be recorded in orders but invisible
// everywhere else, since add-ons aren't counter_products rows.
async function getStatsByAddonId() {
  const result = await db.query(
    `SELECT product_addon_id, COUNT(*)::int AS order_count, COALESCE(SUM(quantity), 0)::int AS units_sold,
            COALESCE(SUM(total_price), 0) AS revenue
     FROM orders WHERE product_addon_id IS NOT NULL AND payment_status = 'paid'
     GROUP BY product_addon_id`
  );
  return new Map(result.rows.map((row) => [
    row.product_addon_id,
    { orderCount: row.order_count, unitsSold: row.units_sold, revenueCents: Math.round(parseFloat(row.revenue || 0) * 100) },
  ]));
}

// GET /api/admin/product-catalog
router.get('/', async (req, res) => {
  try {
    const productsResult = await db.query(
      `SELECT id, name, price_cents, packaging_cost_cents, active FROM products WHERE active = true ORDER BY name`
    );
    const componentsResult = await db.query(
      `SELECT pr.product_id, pr.recipe_id, pr.grams, pr.sort_order, r.name AS recipe_name, r.servings
       FROM product_recipes pr JOIN recipes r ON r.recipe_id = pr.recipe_id
       ORDER BY pr.product_id, pr.sort_order`
    );
    const componentsByProduct = new Map();
    for (const row of componentsResult.rows) {
      if (!componentsByProduct.has(row.product_id)) componentsByProduct.set(row.product_id, []);
      componentsByProduct.get(row.product_id).push(row);
    }

    // Ingredient cost per unique recipe referenced by any product,
    // computed in parallel -- several sequential DB round-trips each
    // (ingredients join, receipt fallback lookups, macro calc); running
    // them one recipe at a time is what made this endpoint take ~13s
    // before.
    const uniqueRecipes = new Map();
    for (const row of componentsResult.rows) uniqueRecipes.set(row.recipe_id, row.servings);
    const costPerPoundByRecipeId = new Map(
      await Promise.all(Array.from(uniqueRecipes.entries()).map(async ([recipeId, servings]) => {
        const val = await getRecipeCostPerPoundCents(recipeId, servings);
        return [recipeId, val];
      }))
    );

    const statsByRecipeId = await getStatsByRecipeId();
    const statsByCounterProductId = await getStatsByCounterProductId();
    // Real POS sales for a single-recipe product also come in through any
    // Hot Case counter_products row built from that same recipe -- a sale
    // rung up at the counter is a sale of this product, even though the two
    // were declared separately (Products vs. Counter Products).
    const counterProductIdsByRecipeId = new Map();
    const hotCaseLinks = await db.query(`SELECT id, recipe_id FROM counter_products WHERE recipe_id IS NOT NULL`);
    for (const row of hotCaseLinks.rows) {
      if (!counterProductIdsByRecipeId.has(row.recipe_id)) counterProductIdsByRecipeId.set(row.recipe_id, []);
      counterProductIdsByRecipeId.get(row.recipe_id).push(row.id);
    }
    // A multi-recipe product has no single recipe_id to match through, so
    // it needs a direct counter_products.product_id link instead -- set
    // explicitly (Counter Products' admin UI, or directly) when a Hot Case
    // row is actually this declared product.
    const counterProductIdsByProductId = new Map();
    const productLinks = await db.query(`SELECT id, product_id FROM counter_products WHERE product_id IS NOT NULL`);
    for (const row of productLinks.rows) {
      if (!counterProductIdsByProductId.has(row.product_id)) counterProductIdsByProductId.set(row.product_id, []);
      counterProductIdsByProductId.get(row.product_id).push(row.id);
    }

    const dishProducts = productsResult.rows.map((p) => {
      const components = componentsByProduct.get(p.id) || [];
      const ingredientCostCents = components.length > 0
        ? Math.round(components.reduce((sum, c) => {
            const costPerPound = costPerPoundByRecipeId.get(c.recipe_id) || 0;
            return sum + costPerPound * (parseFloat(c.grams) / GRAMS_PER_POUND);
          }, 0))
        : null;
      // A product built from exactly one recipe can still show that
      // recipe's pre-existing order history (legacy menus/orders) plus any
      // real POS sales rung up through a matching Hot Case counter_products
      // row found by recipe_id; any product (single or multi-recipe) also
      // picks up real POS sales through a direct counter_products.product_id
      // link. A true multi-recipe combo with no such link has neither,
      // since it never existed as a declared thing before.
      let stats = { orderCount: 0, unitsSold: 0, revenueCents: 0 };
      if (components.length === 1) {
        const recipeId = components[0].recipe_id;
        if (statsByRecipeId.has(recipeId)) stats = addStats(stats, statsByRecipeId.get(recipeId));
        for (const counterProductId of counterProductIdsByRecipeId.get(recipeId) || []) {
          if (statsByCounterProductId.has(counterProductId)) stats = addStats(stats, statsByCounterProductId.get(counterProductId));
        }
      }
      for (const counterProductId of counterProductIdsByProductId.get(p.id) || []) {
        if (statsByCounterProductId.has(counterProductId)) stats = addStats(stats, statsByCounterProductId.get(counterProductId));
      }
      return {
        type: 'dish',
        productId: p.id,
        name: p.name,
        priceCents: p.price_cents,
        ingredientCostCents,
        packagingCostCents: p.packaging_cost_cents,
        ...margin(p.price_cents, ingredientCostCents, p.packaging_cost_cents),
        components: components.map((c) => ({ recipeId: c.recipe_id, recipeName: c.recipe_name, grams: parseFloat(c.grams) })),
        orderCount: stats.orderCount,
        unitsSold: stats.unitsSold,
        revenueCents: stats.revenueCents,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));

    // Grab & Go flat + variant-priced items -- their own standalone
    // products. Real order stats come straight from
    // orders.counter_product_id, the exact row the POS cart sold -- no
    // name/recipe matching needed. Ingredient cost is left null (honest
    // "not tracked") unless a future pass links these to a product too.
    const counterResult = await db.query(
      `SELECT cp.id, cp.name, cp.section, pt.name AS product_type_name, cp.pricing_mode, cp.flat_price_cents, cp.packaging_cost_cents
       FROM counter_products cp
       LEFT JOIN product_types pt ON pt.id = cp.product_type_id
       WHERE cp.pricing_mode IN ('flat', 'variant') ORDER BY cp.section, pt.name, cp.name`
    );
    const variantsByCounterProductId = await getVariantsByCounterProductId();
    const grabGoProducts = counterResult.rows.map((row) => {
      const stats = statsByCounterProductId.get(row.id) || { orderCount: 0, unitsSold: 0, revenueCents: 0 };
      const variants = variantsByCounterProductId.get(row.id) || [];
      // A variant-priced item has no single price -- the lowest variant
      // price stands in for display/margin purposes, same "from $X"
      // convention the POS/Hot Case already use for multi-price items.
      const priceCents = row.pricing_mode === 'variant'
        ? Math.min(...variants.map((v) => v.price_cents))
        : row.flat_price_cents;
      return {
        type: 'grab_go',
        counterProductId: row.id,
        name: row.name,
        category: row.product_type_name,
        variants: row.pricing_mode === 'variant' ? variants.map((v) => ({ label: v.label, priceCents: v.price_cents })) : undefined,
        section: row.section,
        priceCents,
        ingredientCostCents: null,
        packagingCostCents: row.packaging_cost_cents,
        ...margin(priceCents, null, row.packaging_cost_cents),
        orderCount: stats.orderCount,
        unitsSold: stats.unitsSold,
        revenueCents: stats.revenueCents,
      };
    });

    // "Make it yours" add-ons -- included alongside a Hot Case item at the
    // POS, but a real sellable line in their own right with real tax and
    // real revenue, so they get their own real stats here too instead of
    // disappearing into the base item's numbers.
    const statsByAddonId = await getStatsByAddonId();
    const addonsResult = await db.query('SELECT id, name, price_cents FROM product_addons WHERE active = true ORDER BY sort_order');
    const addonProducts = addonsResult.rows.map((row) => {
      const stats = statsByAddonId.get(row.id) || { orderCount: 0, unitsSold: 0, revenueCents: 0 };
      return {
        type: 'addon',
        addonId: row.id,
        name: row.name,
        priceCents: row.price_cents,
        ingredientCostCents: null,
        packagingCostCents: null,
        ...margin(row.price_cents, null, null),
        orderCount: stats.orderCount,
        unitsSold: stats.unitsSold,
        revenueCents: stats.revenueCents,
      };
    });

    res.json({ data: { dishProducts, grabGoProducts, addonProducts } });
  } catch (error) {
    console.error('Error fetching product catalog:', error);
    res.status(500).json({ error: 'Failed to fetch product catalog' });
  }
});

// POST /api/admin/product-catalog { name, priceCents, packagingCostCents?, items: [{recipeId, grams}] }
// Builds a new product the same way the Custom Plate Builder builds a
// plate: one or more recipes at real gram amounts, named and priced once
// the combo is settled.
router.post('/', async (req, res) => {
  const client = await db.connect();
  try {
    const { name, priceCents, packagingCostCents, items } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    if (priceCents == null || priceCents < 0) return res.status(400).json({ error: 'priceCents must be a non-negative number' });
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'At least one recipe item is required' });
    for (const item of items) {
      if (!item.recipeId || !(item.grams > 0)) return res.status(400).json({ error: 'Each item needs a recipeId and grams > 0' });
    }

    await client.query('BEGIN');
    const productResult = await client.query(
      `INSERT INTO products (name, price_cents, packaging_cost_cents) VALUES ($1, $2, $3) RETURNING id`,
      [name.trim(), priceCents, packagingCostCents ?? null]
    );
    const productId = productResult.rows[0].id;
    for (let i = 0; i < items.length; i++) {
      await client.query(
        `INSERT INTO product_recipes (product_id, recipe_id, grams, sort_order) VALUES ($1, $2, $3, $4)`,
        [productId, items[i].recipeId, items[i].grams, i]
      );
    }
    await client.query('COMMIT');
    res.status(201).json({ data: { id: productId } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error creating product:', error);
    res.status(400).json({ error: error.message || 'Failed to create product' });
  } finally {
    client.release();
  }
});

// PUT /api/admin/product-catalog/:id { name?, priceCents?, packagingCostCents?, active?, items? }
// items, when provided, replaces the product's whole bill of materials --
// same "the set of items is edited as a whole" semantics as the Plate
// Builder itself (there's no concept of patching one ingredient's grams
// independent of the rest here).
router.put('/:id', async (req, res) => {
  const client = await db.connect();
  try {
    const { name, priceCents, packagingCostCents, active, items } = req.body;
    if (items !== undefined) {
      if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'At least one recipe item is required' });
      for (const item of items) {
        if (!item.recipeId || !(item.grams > 0)) return res.status(400).json({ error: 'Each item needs a recipeId and grams > 0' });
      }
    }

    const fields = [];
    const values = [];
    let n = 1;
    const set = (col, val) => { fields.push(`${col} = $${n++}`); values.push(val); };
    if (name !== undefined) set('name', name);
    if (priceCents !== undefined) set('price_cents', priceCents);
    if (packagingCostCents !== undefined) set('packaging_cost_cents', packagingCostCents);
    if (active !== undefined) set('active', active);

    await client.query('BEGIN');
    if (fields.length > 0) {
      fields.push('updated_at = NOW()');
      values.push(req.params.id);
      const result = await client.query(`UPDATE products SET ${fields.join(', ')} WHERE id = $${n} RETURNING id`, values);
      if (result.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Product not found' });
      }
    }
    if (items !== undefined) {
      await client.query('DELETE FROM product_recipes WHERE product_id = $1', [req.params.id]);
      for (let i = 0; i < items.length; i++) {
        await client.query(
          `INSERT INTO product_recipes (product_id, recipe_id, grams, sort_order) VALUES ($1, $2, $3, $4)`,
          [req.params.id, items[i].recipeId, items[i].grams, i]
        );
      }
    }
    await client.query('COMMIT');
    res.json({ data: { id: Number(req.params.id) } });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error updating product:', error);
    res.status(400).json({ error: error.message || 'Failed to update product' });
  } finally {
    client.release();
  }
});

// PUT /api/admin/product-catalog/counter/:id/packaging-cost { packagingCostCents }
router.put('/counter/:id/packaging-cost', async (req, res) => {
  try {
    const { packagingCostCents } = req.body;
    if (packagingCostCents == null || packagingCostCents < 0) {
      return res.status(400).json({ error: 'packagingCostCents must be a non-negative number' });
    }
    const result = await db.query(
      `UPDATE counter_products SET packaging_cost_cents = $1, updated_at = NOW() WHERE id = $2 RETURNING id, packaging_cost_cents`,
      [packagingCostCents, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Counter product not found' });
    res.json({ data: result.rows[0] });
  } catch (error) {
    console.error('Error updating counter product packaging cost:', error);
    res.status(500).json({ error: 'Failed to update packaging cost' });
  }
});

module.exports = router;
