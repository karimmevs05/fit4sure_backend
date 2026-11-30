const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument } = require('pdf-lib');
const { renderLabelPdf, LabelRenderError, PAGE_WIDTH, PAGE_HEIGHT } = require('../src/services/labelRenderer');

const BASE_NUTRITION = {
  net_weight_g: 397, shelf_life_days: 5, serving_size_g: 397, servings_per_container: 1,
  calories: 480, total_fat_g: 18, saturated_fat_g: 5, trans_fat_g: 0, cholesterol_mg: 95,
  sodium_mg: 420, total_carb_g: 38, fiber_g: 5, total_sugars_g: 3, added_sugars_g: 0,
  protein_g: 38, vitamin_d_mcg: 0.2, calcium_mg: 40, iron_mg: 2.5, potassium_mg: 980,
};

async function pageSizeOf(buffer) {
  const doc = await PDFDocument.load(buffer);
  const page = doc.getPage(0);
  return { width: page.getWidth(), height: page.getHeight() };
}

test('renders a short dish at exactly 144 x 432 pt (2in x 6in)', async () => {
  const dishLabelData = {
    ...BASE_NUTRITION,
    display_name: 'Pork Tenderloin, Potatoes and Green Beans',
    ingredients: 'Pork tenderloin, potatoes, green beans, olive oil, garlic, salt, black pepper, paprika, rosemary (dried)',
    allergens: [],
  };
  const buf = await renderLabelPdf({
    dishLabelData, orderDish: { name: dishLabelData.display_name }, category: 'Regular',
    madeOn: new Date('2026-10-26'), useBy: new Date('2026-10-31'), batchCode: 'F4S-1026-A', netWeightG: 397,
  });
  const size = await pageSizeOf(buf);
  assert.equal(size.width, PAGE_WIDTH);
  assert.equal(size.height, PAGE_HEIGHT);
});

test('renders a dish with a long ingredient list and allergens without overflowing', async () => {
  const dishLabelData = {
    ...BASE_NUTRITION,
    display_name: 'Marry Me Chicken Pasta',
    ingredients: 'Chicken breast, penne pasta (wheat), heavy cream, parmesan cheese, sun-dried tomatoes, garlic, shallots, chicken stock, white wine, butter, olive oil, fresh basil, salt, black pepper, red pepper flakes',
    allergens: ['milk', 'wheat'],
  };
  const buf = await renderLabelPdf({
    dishLabelData, orderDish: { name: dishLabelData.display_name }, category: 'Large',
    madeOn: new Date('2026-10-26'), useBy: new Date('2026-10-31'), batchCode: 'F4S-1026-A', netWeightG: 397,
  });
  const size = await pageSizeOf(buf);
  assert.equal(size.width, PAGE_WIDTH);
  assert.equal(size.height, PAGE_HEIGHT);
});

test('fails the render rather than truncating when ingredients cannot fit at the 6pt floor', async () => {
  const dishLabelData = {
    ...BASE_NUTRITION,
    display_name: "Chef's Special",
    ingredients: 'Chicken breast, penne pasta (durum wheat semolina, water), heavy cream, parmesan cheese, sun-dried tomatoes, garlic, shallots, chicken stock (chicken, water, carrots, celery, onion, salt), white wine, butter, olive oil, fresh basil, fresh oregano, red pepper flakes, kosher salt, black pepper, nutmeg, bay leaf, paprika, italian seasoning blend (oregano, basil, thyme, rosemary, marjoram)',
    allergens: ['milk', 'wheat'],
  };
  await assert.rejects(
    () => renderLabelPdf({
      dishLabelData, orderDish: { name: dishLabelData.display_name }, category: 'Large',
      madeOn: new Date('2026-10-26'), useBy: new Date('2026-10-31'), batchCode: 'F4S-1026-A', netWeightG: 397,
    }),
    LabelRenderError
  );
});
