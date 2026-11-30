-- The "Make it yours" add-ons list (chocolate chips, extra egg, extra
-- protein, etc.) -- a flat, shared list offered alongside any flat-priced
-- Hot Case item (the made-to-order breakfast plates), not tied to one
-- specific product the way counter_product_variants is. Seeded from the
-- real printed menu; nothing invented.
CREATE TABLE IF NOT EXISTS product_addons (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  sort_order INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO product_addons (name, price_cents, sort_order) VALUES
  ('Chocolate chips for waffles', 99, 0),
  ('Peanut or almond butter', 99, 1),
  ('Extra egg', 199, 2),
  ('Extra breakfast protein', 399, 3),
  ('Extra sourdough or potatoes', 149, 4),
  ('Extra hash brown', 299, 5),
  ('Extra pure maple syrup', 99, 6);
