-- Packaging/branding cost per product -- a real cost with no existing home
-- anywhere in the schema (ingredient cost already lives on recipes via
-- recipe_ingredients + inventory pricing; this is the container/label/bag
-- cost on top of that). Staff-entered, not derived -- nothing computes
-- this from existing data. Defaults to 0 (unknown cost reads as "not yet
-- counted", not a fabricated number).
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS packaging_cost_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS packaging_cost_cents INTEGER NOT NULL DEFAULT 0;
