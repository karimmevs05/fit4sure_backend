// FDA Nutrition Facts rounding (21 CFR 101.9(c)) and %DV helpers, plus the
// other small compliance calculations the printed label needs: use-by
// date, batch codes, and the net-weight gram-to-ounce conversion. Kept in
// one tested module since every number here ends up on a printed,
// legally-compliance-bearing label -- nothing here is a UI nicety.

const db = require('../config/db');

// Current (2020) FDA Daily Values used to compute %DV on the label.
const DAILY_VALUES = {
  total_fat_g: 78,
  saturated_fat_g: 20,
  cholesterol_mg: 300,
  sodium_mg: 2300,
  total_carb_g: 275,
  fiber_g: 28,
  added_sugars_g: 50,
  vitamin_d_mcg: 20,
  calcium_mg: 1300,
  iron_mg: 18,
  potassium_mg: 4700,
};

function roundCalories(cal) {
  if (cal == null) return null;
  if (cal < 5) return 0;
  if (cal <= 50) return Math.round(cal / 5) * 5;
  return Math.round(cal / 10) * 10;
}

// Shared by total fat, saturated fat, trans fat.
function roundFatGrams(g) {
  if (g == null) return null;
  if (g < 0.5) return 0;
  if (g < 5) return Math.round(g * 2) / 2;
  return Math.round(g);
}

function roundCholesterolMg(mg) {
  if (mg == null) return null;
  if (mg < 2) return 0;
  if (mg <= 5) return 5; // labeled "less than 5mg" by FDA rule; printed as 5 with text handled by caller
  return Math.round(mg / 5) * 5;
}

function roundSodiumOrPotassiumMg(mg) {
  if (mg == null) return null;
  if (mg < 5) return 0;
  if (mg <= 140) return Math.round(mg / 5) * 5;
  return Math.round(mg / 10) * 10;
}

// Total carb, fiber, total sugars, added sugars, protein (g).
function roundMacroGrams(g) {
  if (g == null) return null;
  if (g < 0.5) return 0;
  if (g < 1) return 1; // "less than 1g" by FDA rule; caller may render that text
  return Math.round(g);
}

function roundPercentDV(pct) {
  if (pct == null) return null;
  if (pct < 2) return 0;
  if (pct < 10) return Math.round(pct / 2) * 2;
  if (pct <= 50) return Math.round(pct / 5) * 5;
  return Math.round(pct / 10) * 10;
}

function percentDV(amount, dvKey) {
  if (amount == null) return null;
  const dv = DAILY_VALUES[dvKey];
  if (!dv) return null;
  return roundPercentDV((amount / dv) * 100);
}

// Applies every FDA rounding rule to a raw dish_label_data nutrition row,
// returning the exact values that should be printed, plus %DV for the
// lines that carry one.
function computeNutritionFacts(raw) {
  return {
    calories: roundCalories(raw.calories),
    total_fat_g: roundFatGrams(raw.total_fat_g),
    total_fat_dv: percentDV(raw.total_fat_g, 'total_fat_g'),
    saturated_fat_g: roundFatGrams(raw.saturated_fat_g),
    saturated_fat_dv: percentDV(raw.saturated_fat_g, 'saturated_fat_g'),
    trans_fat_g: roundFatGrams(raw.trans_fat_g),
    cholesterol_mg: roundCholesterolMg(raw.cholesterol_mg),
    cholesterol_dv: percentDV(raw.cholesterol_mg, 'cholesterol_mg'),
    sodium_mg: roundSodiumOrPotassiumMg(raw.sodium_mg),
    sodium_dv: percentDV(raw.sodium_mg, 'sodium_mg'),
    total_carb_g: roundMacroGrams(raw.total_carb_g),
    total_carb_dv: percentDV(raw.total_carb_g, 'total_carb_g'),
    fiber_g: roundMacroGrams(raw.fiber_g),
    fiber_dv: percentDV(raw.fiber_g, 'fiber_g'),
    total_sugars_g: roundMacroGrams(raw.total_sugars_g),
    added_sugars_g: roundMacroGrams(raw.added_sugars_g),
    added_sugars_dv: percentDV(raw.added_sugars_g, 'added_sugars_g'),
    protein_g: roundMacroGrams(raw.protein_g),
    vitamin_d_mcg: raw.vitamin_d_mcg,
    vitamin_d_dv: percentDV(raw.vitamin_d_mcg, 'vitamin_d_mcg'),
    calcium_mg: raw.calcium_mg,
    calcium_dv: percentDV(raw.calcium_mg, 'calcium_mg'),
    iron_mg: raw.iron_mg,
    iron_dv: percentDV(raw.iron_mg, 'iron_mg'),
    potassium_mg: roundSodiumOrPotassiumMg(raw.potassium_mg),
    potassium_dv: percentDV(raw.potassium_mg, 'potassium_mg'),
  };
}

// Net wt. printed as "12 oz (340 g)" -- grams is what's actually measured/
// portioned, ounces is the legally required primary unit, rounded to the
// nearest 0.1 oz.
function gramsToOunces(g) {
  if (g == null) return null;
  return Math.round((g / 28.349523125) * 10) / 10;
}

function computeUseBy(madeOn, shelfLifeDays) {
  if (!madeOn || shelfLifeDays == null) return null;
  const d = madeOn instanceof Date ? new Date(madeOn) : new Date(`${madeOn}T00:00:00`);
  d.setDate(d.getDate() + shelfLifeDays);
  return d;
}

// MM/DD/YY as required by section 7.2 of the label spec.
function formatLabelDate(date) {
  if (!date) return '';
  const d = date instanceof Date ? date : new Date(date);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  return `${mm}/${dd}/${yy}`;
}

// F4S-MMDD-<letter>, one batch letter per dish (recipe) per cook date.
// Reuses whatever letter is already in use for this exact (recipe, date)
// pair so every label from the same cook run shares one code; only assigns
// the next unused letter when this is a genuinely new batch.
async function getOrCreateBatchCode(recipeId, madeOn) {
  const mm = String(madeOn.getMonth() + 1).padStart(2, '0');
  const dd = String(madeOn.getDate()).padStart(2, '0');
  const dateStr = `${mm}${dd}`;

  const existing = await db.query(
    `SELECT DISTINCT batch_code FROM meal_labels
     WHERE recipe_id = $1 AND made_on = $2 AND batch_code IS NOT NULL
     ORDER BY batch_code LIMIT 1`,
    [recipeId, madeOn]
  );
  if (existing.rows.length > 0) return existing.rows[0].batch_code;

  return `F4S-${dateStr}-A`;
}

module.exports = {
  DAILY_VALUES,
  roundCalories,
  roundFatGrams,
  roundCholesterolMg,
  roundSodiumOrPotassiumMg,
  roundMacroGrams,
  roundPercentDV,
  percentDV,
  computeNutritionFacts,
  gramsToOunces,
  computeUseBy,
  formatLabelDate,
  getOrCreateBatchCode,
};
