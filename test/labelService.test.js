const { test } = require('node:test');
const assert = require('node:assert/strict');
const { computeMadeOn } = require('../src/services/labelService');

// The app's "this week" grouping buckets by a Sunday-starting week (see
// src/services/labelService.js's comment -- verified directly against
// production: date_trunc('week', created_at + interval '1 day') - interval
// '1 day' maps Mon 10/26, Tue 10/27, and Thu 10/29 all to Sun 10/25).
test('computeMadeOn resolves to the Monday of the order\'s week', () => {
  assert.equal(computeMadeOn(new Date('2026-10-26T12:00:00'), 'monday').toISOString().slice(0, 10), '2026-10-26');
  assert.equal(computeMadeOn(new Date('2026-10-27T12:00:00'), 'monday').toISOString().slice(0, 10), '2026-10-26');
});

test('computeMadeOn resolves to the Thursday of the order\'s week', () => {
  assert.equal(computeMadeOn(new Date('2026-10-29T12:00:00'), 'thursday').toISOString().slice(0, 10), '2026-10-29');
  assert.equal(computeMadeOn(new Date('2026-11-01T12:00:00'), 'thursday').toISOString().slice(0, 10), '2026-11-05');
});
