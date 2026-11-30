-- Grab & Go items also get a category (what kind of item), separate from
-- section (which case it's physically in: hot or cold). Hot Case items
-- don't use this -- they're already typed by their linked recipe and
-- plate format. NULL is allowed for hot_case rows; required in practice
-- for grab_go_hot/grab_go_cold (enforced in adminCounterProducts.js, not
-- here, so the real category list can grow without a migration each time
-- turning into a hard blocker for existing rows).
ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS category VARCHAR(30)
  CHECK (category IN ('Drinks', 'Snacks', 'Regular Meals', 'Burrito', 'Fried Chicken', 'Healthy Shots'));
