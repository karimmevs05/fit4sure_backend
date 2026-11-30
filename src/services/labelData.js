// dish_label_data CRUD + the label_ready gate: a dish cannot print until
// every field a printed label actually needs is filled in. Shared between
// the admin entry routes and the label-generation trigger (which needs to
// know, honestly, whether a dish is ready -- not assume it is).

const db = require('../config/db');
const plateConfig = require('./plateConfig');

const ALLOWED_ALLERGENS = [
  'milk', 'eggs', 'fish', 'shellfish', 'tree nuts', 'peanuts', 'wheat', 'soy', 'sesame',
];

// Fields a label cannot legally print without. Nutrition numbers are
// allowed to be 0 (e.g. trans_fat_g) so they're checked for "not null",
// not "truthy".
const REQUIRED_FIELDS = [
  'ingredients', 'net_weight_g', 'shelf_life_days', 'serving_size_g',
  'calories', 'total_fat_g', 'saturated_fat_g', 'trans_fat_g', 'cholesterol_mg',
  'sodium_mg', 'total_carb_g', 'fiber_g', 'total_sugars_g', 'added_sugars_g',
  'protein_g', 'vitamin_d_mcg', 'calcium_mg', 'iron_mg', 'potassium_mg',
];

function missingFields(row) {
  return REQUIRED_FIELDS.filter((f) => row[f] === null || row[f] === undefined);
}

function isLabelReady(row) {
  return missingFields(row).length === 0;
}

async function getDishLabelData(recipeId, category) {
  const result = await db.query(
    `SELECT * FROM dish_label_data WHERE recipe_id = $1 AND category = $2`,
    [recipeId, category]
  );
  return result.rows[0] || null;
}

async function listDishLabelData() {
  const result = await db.query(
    `SELECT d.*, r.name AS recipe_name
     FROM dish_label_data d
     JOIN recipes r ON r.recipe_id = d.recipe_id
     ORDER BY r.name, d.category`
  );
  return result.rows.map((row) => ({ ...row, missing_fields: missingFields(row) }));
}

// Suggested net weight for a (recipe, category) pair before any manual
// override: protein_oz converted to grams plus the format's carb/veggie
// grams, straight from plate_formats -- the same portion sizes Menu
// Planner's serving-based entry already relies on. Null for formats with
// no standard portion sizing (By The LB, Custom Meal Plan, addons).
async function suggestedNetWeightG(category) {
  const formats = await plateConfig.getPlateFormats();
  const format = formats.find((f) => f.label === category);
  if (!format) return null;
  return Math.round(format.proteinOz * 28.349523125 + format.carbsG + format.veggiesG);
}

const UPSERT_COLUMNS = [
  'display_name', 'ingredients', 'allergens', 'net_weight_g', 'shelf_life_days',
  'serving_size_g', 'servings_per_container', 'calories', 'total_fat_g',
  'saturated_fat_g', 'trans_fat_g', 'cholesterol_mg', 'sodium_mg', 'total_carb_g',
  'fiber_g', 'total_sugars_g', 'added_sugars_g', 'protein_g', 'vitamin_d_mcg',
  'calcium_mg', 'iron_mg', 'potassium_mg',
];

async function upsertDishLabelData(recipeId, category, fields) {
  const allergens = fields.allergens || [];
  const invalid = allergens.filter((a) => !ALLOWED_ALLERGENS.includes(a));
  if (invalid.length > 0) {
    throw new Error(`Invalid allergen(s): ${invalid.join(', ')}. Allowed: ${ALLOWED_ALLERGENS.join(', ')}`);
  }

  const existing = await getDishLabelData(recipeId, category);
  const merged = { ...(existing || {}), ...fields, allergens };
  const ready = isLabelReady(merged);

  const values = UPSERT_COLUMNS.map((col) => (col === 'allergens' ? allergens : merged[col] ?? null));

  const result = await db.query(
    `INSERT INTO dish_label_data (recipe_id, category, ${UPSERT_COLUMNS.join(', ')}, label_ready, updated_at)
     VALUES ($1, $2, ${UPSERT_COLUMNS.map((_, i) => `$${i + 3}`).join(', ')}, $${UPSERT_COLUMNS.length + 3}, NOW())
     ON CONFLICT (recipe_id, category) DO UPDATE SET
       ${UPSERT_COLUMNS.map((col) => `${col} = EXCLUDED.${col}`).join(', ')},
       label_ready = EXCLUDED.label_ready,
       updated_at = NOW()
     RETURNING *`,
    [recipeId, category, ...values, ready]
  );
  return result.rows[0];
}

module.exports = {
  ALLOWED_ALLERGENS,
  REQUIRED_FIELDS,
  missingFields,
  isLabelReady,
  getDishLabelData,
  listDishLabelData,
  suggestedNetWeightG,
  upsertDishLabelData,
};
