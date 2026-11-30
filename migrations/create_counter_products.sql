-- The storefront counter's own standing catalog -- deliberately separate
-- from weekly_recipe_plan (the rotating meal-prep menu). Grab & Go and Hot
-- Case items don't come and go week to week the way meal-prep recipes do;
-- staff turn them on/off here once and the counter POS just reads this.
--
-- recipe_id links back to a real recipe when one exists, so a counter item
-- can still get real cost/nutrition data and, later, a meal label (see
-- dish_label_data) -- optional for Grab & Go (not every burrito/bowl is a
-- modeled recipe yet), required for Hot Case (format pricing needs a real
-- dish to price per plate_formats).
CREATE TABLE IF NOT EXISTS counter_products (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  section VARCHAR(20) NOT NULL CHECK (section IN ('grab_go_hot', 'grab_go_cold', 'hot_case')),
  recipe_id INTEGER REFERENCES recipes(recipe_id),
  -- 'format': priced per plate_formats (Regular/Large/etc.), same as the
  -- weekly meal-prep catalog -- the Hot Case's whole point per Karim is
  -- "customer pays based on the plate format selected."
  -- 'flat': one fixed price, for grab-and-go items that aren't sold in
  -- multiple plate sizes.
  pricing_mode VARCHAR(10) NOT NULL CHECK (pricing_mode IN ('flat', 'format')),
  flat_price_cents INTEGER,
  -- Hot Case shows Breakfast items in the morning, Lunch items later,
  -- switching automatically by time of day (see adminCounterProducts.js) --
  -- 'all' opts an item out of that filter (always shown).
  daypart VARCHAR(10) NOT NULL DEFAULT 'all' CHECK (daypart IN ('breakfast', 'lunch', 'all')),
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (pricing_mode = 'format' AND recipe_id IS NOT NULL) OR
    (pricing_mode = 'flat' AND flat_price_cents IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_counter_products_section ON counter_products (section, active, sort_order);
