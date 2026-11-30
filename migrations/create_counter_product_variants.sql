-- Variant pricing for a Grab & Go item -- the same "pick a size, see its
-- own price" idea Hot Case already gets for free from plate_formats
-- (Regular/Large/etc.), but for a product-specific set of labels (e.g.
-- "Small"/"Large", "12oz"/"20oz") rather than the fixed 5 meal-prep
-- formats. counter_products.pricing_mode gains a third value, 'variant',
-- alongside the existing 'flat' and 'format' (no CHECK constraint exists
-- on that column, so no migration needed there) -- when set, flat_price_cents
-- is ignored and these rows are the real prices instead.
CREATE TABLE IF NOT EXISTS counter_product_variants (
  id SERIAL PRIMARY KEY,
  counter_product_id INTEGER NOT NULL REFERENCES counter_products(id) ON DELETE CASCADE,
  label VARCHAR(50) NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  sort_order INTEGER NOT NULL DEFAULT 0
);
