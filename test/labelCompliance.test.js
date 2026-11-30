const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  roundCalories, roundFatGrams, roundCholesterolMg, roundSodiumOrPotassiumMg,
  roundMacroGrams, roundPercentDV, percentDV, computeNutritionFacts,
  gramsToOunces, computeUseBy, formatLabelDate,
} = require('../src/utils/labelCompliance');

test('FDA calorie rounding (21 CFR 101.9(c))', () => {
  assert.equal(roundCalories(3), 0);
  assert.equal(roundCalories(22), 20);
  assert.equal(roundCalories(48), 50);
  assert.equal(roundCalories(480), 480);
  assert.equal(roundCalories(484), 480);
  assert.equal(roundCalories(486), 490);
});

test('fat-gram rounding (shared by total/saturated/trans fat)', () => {
  assert.equal(roundFatGrams(0.4), 0);
  assert.equal(roundFatGrams(0.5), 0.5);
  assert.equal(roundFatGrams(4.7), 4.5);
  assert.equal(roundFatGrams(5), 5);
  assert.equal(roundFatGrams(18.2), 18);
});

test('cholesterol rounding', () => {
  assert.equal(roundCholesterolMg(1.5), 0);
  assert.equal(roundCholesterolMg(4), 5); // "less than 5mg" bucket
  assert.equal(roundCholesterolMg(95), 95);
  assert.equal(roundCholesterolMg(93), 95);
});

test('sodium/potassium rounding', () => {
  assert.equal(roundSodiumOrPotassiumMg(3), 0);
  assert.equal(roundSodiumOrPotassiumMg(42), 40);
  assert.equal(roundSodiumOrPotassiumMg(420), 420);
  assert.equal(roundSodiumOrPotassiumMg(423), 420);
  assert.equal(roundSodiumOrPotassiumMg(145), 150);
});

test('macro-gram rounding (carb/fiber/sugars/protein)', () => {
  assert.equal(roundMacroGrams(0.3), 0);
  assert.equal(roundMacroGrams(0.7), 1);
  assert.equal(roundMacroGrams(38.4), 38);
  assert.equal(roundMacroGrams(38.6), 39);
});

test('%DV rounding buckets (<2 -> 0, <10 -> nearest 2, <=50 -> nearest 5, >50 -> nearest 10)', () => {
  assert.equal(roundPercentDV(1), 0);
  assert.equal(roundPercentDV(7), 8);
  assert.equal(roundPercentDV(23), 25);
  assert.equal(roundPercentDV(65), 70);
});

test('percentDV computes against the real FDA daily values', () => {
  assert.equal(percentDV(2300, 'sodium_mg'), 100);
  assert.equal(percentDV(39, 'total_fat_g'), 50);
  assert.equal(percentDV(null, 'sodium_mg'), null);
});

test('computeNutritionFacts applies rounding across every printed line', () => {
  const facts = computeNutritionFacts({
    calories: 484, total_fat_g: 18.2, saturated_fat_g: 4.7, trans_fat_g: 0,
    cholesterol_mg: 95, sodium_mg: 423, total_carb_g: 38.4, fiber_g: 5,
    total_sugars_g: 3, added_sugars_g: 0, protein_g: 38.4,
    vitamin_d_mcg: 0.2, calcium_mg: 40, iron_mg: 2.5, potassium_mg: 980,
  });
  assert.equal(facts.calories, 480);
  assert.equal(facts.total_fat_g, 18);
  assert.equal(facts.sodium_dv, 20);
});

test('gramsToOunces rounds to the nearest 0.1oz', () => {
  assert.equal(gramsToOunces(397), 14);
  assert.equal(gramsToOunces(28.3495), 1);
  assert.equal(gramsToOunces(0), 0);
});

test('computeUseBy adds shelf_life_days to made_on', () => {
  const useBy = computeUseBy(new Date('2026-10-26T00:00:00'), 5);
  assert.equal(useBy.toISOString().slice(0, 10), '2026-10-31');
  assert.equal(computeUseBy(null, 5), null);
  assert.equal(computeUseBy(new Date(), null), null);
});

test('formatLabelDate prints MM/DD/YY per section 7.2', () => {
  assert.equal(formatLabelDate(new Date('2026-10-31T00:00:00')), '10/31/26');
});
