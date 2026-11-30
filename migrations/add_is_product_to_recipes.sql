-- A recipe becomes a real Product by an explicit decision, not by being
-- inferred from order history. Before this, the Products page listed
-- whatever (recipe, format) pairs happened to have past orders -- a
-- recipe nobody has ordered yet (or one sold only through a one-off
-- import) never showed up at all, even if it's a real, sellable dish.
-- Recipes already linked via counter_products (Hot Case) are treated as
-- products too without needing this flag set separately -- see the
-- adminProductCatalog.js query for the OR condition.
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS is_product BOOLEAN NOT NULL DEFAULT false;
