// Integration coverage for label-row-creation-per-quantity and
// idempotency (section 5.3 of the label spec) -- needs a real database, so
// it's opt-in only (RUN_DB_TESTS=1) and never runs as part of a plain
// `npm test`. Run against production via:
//   railway run env RUN_DB_TESTS=1 node --test test/labelService.db.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');

if (!process.env.RUN_DB_TESTS) {
  test('label row creation + idempotency (skipped -- set RUN_DB_TESTS=1 and a real DATABASE_URL to run)', { skip: true }, () => {});
} else {
  const db = require('../src/config/db');
  const labelData = require('../src/services/labelData');
  const labelService = require('../src/services/labelService');

  const TEST_RECIPE_ID = 147; // Pork Tenderloin -- exists in production, see the backend's recipes table
  const TEST_CATEGORY = 'Regular';
  const TEST_CUSTOMER_ID = 149; // Walk-in / Counter Sale

  let orderId;
  let menuId;

  test('setup: enter test dish_label_data + a disposable order', async () => {
    await labelData.upsertDishLabelData(TEST_RECIPE_ID, TEST_CATEGORY, {
      ingredients: 'Pork tenderloin, potatoes, green beans, olive oil, garlic, salt, black pepper',
      allergens: [],
      net_weight_g: 397, shelf_life_days: 5, serving_size_g: 397, servings_per_container: 1,
      calories: 480, total_fat_g: 18, saturated_fat_g: 5, trans_fat_g: 0, cholesterol_mg: 95,
      sodium_mg: 420, total_carb_g: 38, fiber_g: 5, total_sugars_g: 3, added_sugars_g: 0,
      protein_g: 38, vitamin_d_mcg: 0.2, calcium_mg: 40, iron_mg: 2.5, potassium_mg: 980,
    });

    const menuResult = await db.query(
      `INSERT INTO menus (name, category, price, created_at, updated_at) VALUES ($1, $2, 13.79, NOW(), NOW()) RETURNING id`,
      ['TEST node:test label pipeline', TEST_CATEGORY]
    );
    menuId = menuResult.rows[0].id;
    await db.query('INSERT INTO menu_plan_recipes (menu_id, recipe_id, servings, created_at) VALUES ($1, $2, 1, NOW())', [menuId, TEST_RECIPE_ID]);

    const orderResult = await db.query(
      `INSERT INTO orders (customer_id, menu_id, quantity, day_of_week, total_price, source, notes, created_at, updated_at)
       VALUES ($1, $2, 3, 'monday', 41.37, 'manual', 'TEST node:test', NOW(), NOW()) RETURNING id`,
      [TEST_CUSTOMER_ID, menuId]
    );
    orderId = orderResult.rows[0].id;
  });

  test('creates exactly one meal_labels row per quantity unit, all rendered', async () => {
    await labelService.generateLabelsForOrder(orderId, { recipeId: TEST_RECIPE_ID });
    const result = await db.query('SELECT unit_index, status FROM meal_labels WHERE order_id = $1 ORDER BY unit_index', [orderId]);
    assert.equal(result.rows.length, 3);
    assert.deepEqual(result.rows.map((r) => r.unit_index), [1, 2, 3]);
    assert.ok(result.rows.every((r) => r.status === 'rendered'));
  });

  test('calling generateLabelsForOrder again does not duplicate rows (idempotent)', async () => {
    await labelService.generateLabelsForOrder(orderId, { recipeId: TEST_RECIPE_ID });
    const result = await db.query('SELECT COUNT(*)::int AS n FROM meal_labels WHERE order_id = $1', [orderId]);
    assert.equal(result.rows[0].n, 3);
  });

  test('cleanup', async () => {
    await db.query('DELETE FROM meal_labels WHERE order_id = $1', [orderId]);
    await db.query('DELETE FROM orders WHERE id = $1', [orderId]);
    await db.query('DELETE FROM menu_plan_recipes WHERE menu_id = $1', [menuId]);
    await db.query('DELETE FROM menus WHERE id = $1', [menuId]);
    await db.query('DELETE FROM dish_label_data WHERE recipe_id = $1 AND category = $2', [TEST_RECIPE_ID, TEST_CATEGORY]);
    await db.end();
  });
}
