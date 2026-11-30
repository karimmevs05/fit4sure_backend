// Creates and renders meal_labels for an order. Called fire-and-forget from
// every order-creation path (never awaited there -- see section 5.1 of the
// label spec: "Never slow down checkout").
//
// made_on is reconstructed from the order's created_at week + day_of_week,
// the same convention adminOrders.js's "this week" views already use --
// orders have no explicit delivery-date column, only day_of_week, so this
// is the one source of truth already in use elsewhere in the app, not a
// new assumption introduced here. A manual order placed now for a future
// delivery week (rare) will get its made_on wrong in the same way "this
// week" grouping already would -- a pre-existing limitation of the orders
// schema, not something this feature can fix on its own.

const db = require('../config/db');
const labelData = require('./labelData');
const { renderLabelPdf, LabelRenderError } = require('./labelRenderer');
const { computeUseBy, getOrCreateBatchCode } = require('../utils/labelCompliance');

// The rest of the app buckets "this week" with
// `date_trunc('week', created_at + interval '1 day') - interval '1 day'`,
// which is Postgres's roundabout way of computing a SUNDAY-starting week
// (verified directly against production: Mon 10/26, Tue 10/27, and Thu
// 10/29 all bucket to Sun 10/25). So the Monday delivery date is that
// Sunday + 1 day, and Thursday is Sunday + 4 -- not +3 from a Monday base.
function sundayOfOrderWeek(createdAt) {
  const d = new Date(createdAt);
  const sunday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
  return sunday;
}

function computeMadeOn(createdAt, dayOfWeek) {
  const sunday = sundayOfOrderWeek(createdAt);
  const offset = (dayOfWeek || '').toLowerCase() === 'thursday' ? 4 : 1;
  const result = new Date(sunday);
  result.setDate(sunday.getDate() + offset);
  return result;
}

// Resolves which recipe an order's menu item actually is, for dishes that
// weren't ordered with an explicit recipeId already in hand (e.g. the
// Google Sheets import path). menu_plan_recipes can link more than one
// recipe to a combo menu item -- labels print one dish name, so the first
// link is treated as the primary one, consistent with adminOrders.js's
// existing "linked" check.
async function resolveRecipeIdForMenu(menuId) {
  const result = await db.query(
    `SELECT recipe_id FROM menu_plan_recipes WHERE menu_id = $1 ORDER BY id LIMIT 1`,
    [menuId]
  );
  return result.rows[0]?.recipe_id || null;
}

async function renderAndSaveLabel(label, dishLabelDataRow, orderDish) {
  try {
    const pdfBytes = await renderLabelPdf({
      dishLabelData: dishLabelDataRow,
      orderDish,
      category: label.category,
      madeOn: label.made_on,
      useBy: label.use_by,
      batchCode: label.batch_code,
      netWeightG: label.net_weight_g,
    });
    await db.query(
      `UPDATE meal_labels SET status = 'rendered', pdf_data = $1, error = NULL, updated_at = NOW() WHERE id = $2`,
      [pdfBytes, label.id]
    );
  } catch (err) {
    const message = err instanceof LabelRenderError ? err.message : `Render failed: ${err.message}`;
    await db.query(
      `UPDATE meal_labels SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2`,
      [message, label.id]
    );
  }
}

// Creates one meal_labels row per physical unit (quantity) for an order,
// and renders each that's actually label_ready. Safe to call more than
// once for the same order (e.g. a retried request) -- the (order_id,
// unit_index) unique constraint means a second call just hits a conflict
// per row, which is caught and skipped rather than erroring the caller.
async function generateLabelsForOrder(orderId, { recipeId } = {}) {
  const orderResult = await db.query(
    `SELECT o.id, o.quantity, o.day_of_week, o.created_at, o.menu_id, m.name AS dish_name, m.category
     FROM orders o LEFT JOIN menus m ON m.id = o.menu_id
     WHERE o.id = $1`,
    [orderId]
  );
  const order = orderResult.rows[0];
  if (!order || !order.quantity || order.quantity <= 0) return;

  // By The LB and Custom Meal Plan items have no standard nutrition/portion
  // data and are out of scope for this label system (same carve-out Menu
  // Planner's servings feature already makes for sauces/custom combos).
  if (order.category === 'By The LB' || order.category === 'Custom Meal Plan') return;

  const resolvedRecipeId = recipeId || (order.menu_id ? await resolveRecipeIdForMenu(order.menu_id) : null);
  const madeOn = computeMadeOn(order.created_at, order.day_of_week);

  const dishLabelDataRow = resolvedRecipeId
    ? await labelData.getDishLabelData(resolvedRecipeId, order.category)
    : null;
  const ready = dishLabelDataRow && labelData.isLabelReady(dishLabelDataRow);
  const useBy = dishLabelDataRow?.shelf_life_days != null
    ? computeUseBy(madeOn, dishLabelDataRow.shelf_life_days)
    : null;

  const batchCode = resolvedRecipeId ? await getOrCreateBatchCode(resolvedRecipeId, madeOn) : null;

  const quantity = Math.max(1, Math.round(order.quantity));
  for (let unitIndex = 1; unitIndex <= quantity; unitIndex++) {
    let label;
    try {
      const inserted = await db.query(
        `INSERT INTO meal_labels (order_id, unit_index, recipe_id, category, made_on, use_by, batch_code, net_weight_g, status, error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
         ON CONFLICT (order_id, unit_index) DO NOTHING
         RETURNING *`,
        [
          orderId, unitIndex, resolvedRecipeId, order.category, madeOn, useBy, batchCode,
          dishLabelDataRow?.net_weight_g ?? null,
          resolvedRecipeId
            ? (ready ? null : `Dish not label_ready: missing ${labelData.missingFields(dishLabelDataRow || {}).join(', ') || 'label data'}`)
            : 'Order item is not linked to a recipe',
        ]
      );
      label = inserted.rows[0];
    } catch (err) {
      console.error(`Error creating meal_labels row for order ${orderId} unit ${unitIndex}:`, err);
      continue;
    }
    if (!label) continue; // already existed (ON CONFLICT DO NOTHING)

    if (ready) {
      await renderAndSaveLabel(label, dishLabelDataRow, { name: dishLabelDataRow.display_name || order.dish_name });
    }
  }
}

module.exports = { generateLabelsForOrder, computeMadeOn };
