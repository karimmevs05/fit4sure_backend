const { test } = require('node:test');
const assert = require('node:assert/strict');
const { missingFields, isLabelReady, REQUIRED_FIELDS } = require('../src/services/labelData');

function fullRow(overrides = {}) {
  const row = { ingredients: 'chicken, rice' };
  for (const f of REQUIRED_FIELDS) row[f] = row[f] ?? 1;
  return { ...row, ...overrides };
}

test('isLabelReady is true only when every required field is present', () => {
  assert.equal(isLabelReady(fullRow()), true);
});

test('a zero value counts as present (0 trans fat is valid, not missing)', () => {
  assert.equal(isLabelReady(fullRow({ trans_fat_g: 0 })), true);
});

test('missingFields lists every null/undefined required field', () => {
  const row = fullRow({ sodium_mg: null, net_weight_g: undefined });
  const missing = missingFields(row);
  assert.deepEqual(missing.sort(), ['net_weight_g', 'sodium_mg']);
  assert.equal(isLabelReady(row), false);
});

test('an empty row is missing every required field', () => {
  assert.deepEqual(missingFields({}).sort(), [...REQUIRED_FIELDS].sort());
});
