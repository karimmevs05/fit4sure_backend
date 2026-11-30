-- Replaces recipes.is_product with a real product model: a product is a
-- named, packaged, priced thing built from one or more recipes at real
-- gram amounts -- same "build it from recipes, see live cost" pattern as
-- the Custom Plate Builder (RecipePicker/PlateCostSimulator), not a single
-- recipe flagged true. Nothing currently has is_product = true and no
-- counter_products row links a recipe_id (confirmed before writing this),
-- so there is no real data to carry over -- this is a clean cutover.
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  packaging_cost_cents INTEGER,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The product's bill of materials: which recipes it's built from and how
-- much of each, in grams -- exactly the unit the Plate Builder already
-- uses for serving size, so cost/macros are computed the same way
-- (recipe's real per-pound cost/macros * grams/453.592).
CREATE TABLE IF NOT EXISTS product_recipes (
  id SERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  recipe_id INTEGER NOT NULL REFERENCES recipes(recipe_id),
  grams NUMERIC(10, 2) NOT NULL CHECK (grams > 0),
  sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS product_id INTEGER REFERENCES products(id);
-- counter_products.recipe_id, recipes.is_product, and
-- recipes.packaging_cost_cents are superseded by the tables above (nothing
-- reads or writes them anymore -- see adminProductCatalog.js) but are left
-- in place rather than dropped here; dropping them is a separate,
-- explicitly-authorized cleanup step, not bundled into this migration.
