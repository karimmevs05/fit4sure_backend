-- The existing counter_products_check only allowed pricing_mode IN
-- ('format', 'flat'), each with its own required column -- it predates
-- 'variant' (see migrations/create_counter_product_variants.sql), which
-- needs neither recipe_id nor flat_price_cents since its real prices live
-- in the child table. Replaced wholesale rather than widened in place,
-- since Postgres has no ALTER CONSTRAINT for a CHECK's definition.
ALTER TABLE counter_products DROP CONSTRAINT IF EXISTS counter_products_check;
ALTER TABLE counter_products ADD CONSTRAINT counter_products_check CHECK (
  (pricing_mode = 'format' AND recipe_id IS NOT NULL)
  OR (pricing_mode = 'flat' AND flat_price_cents IS NOT NULL)
  OR (pricing_mode = 'variant')
);

-- A second, separate constraint restricts pricing_mode's allowed values
-- directly -- also predates 'variant'.
ALTER TABLE counter_products DROP CONSTRAINT IF EXISTS counter_products_pricing_mode_check;
ALTER TABLE counter_products ADD CONSTRAINT counter_products_pricing_mode_check
  CHECK (pricing_mode IN ('flat', 'format', 'variant'));
