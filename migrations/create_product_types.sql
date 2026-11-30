-- Reusable product types (Drink, Snack, etc.) -- upgrades the free-text
-- counter_products.category into a real, configurable thing: each type
-- can carry its own storage and shelf-life rule (per the original Product
-- Hub idea: "Product types are user-configurable... label template
-- variant, storage, shelf life rule, allowed sales channels"). storage and
-- shelf life are left null until staff actually set them -- nothing here
-- is invented.
CREATE TABLE IF NOT EXISTS product_types (
  id SERIAL PRIMARY KEY,
  name VARCHAR(50) UNIQUE NOT NULL,
  storage VARCHAR(20) CHECK (storage IN ('frozen', 'chilled', 'shelf')),
  default_shelf_life_days INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seeded from the real category values already in use on counter_products
-- -- nothing invented, just promoted from free text to a real row.
INSERT INTO product_types (name)
SELECT DISTINCT category FROM counter_products WHERE category IS NOT NULL
ON CONFLICT (name) DO NOTHING;

ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS product_type_id INTEGER REFERENCES product_types(id);
-- Real, per-product serving size (e.g. "12 oz", "2 oz bag") -- Hot Case
-- items don't use this, they're portioned by plate_formats instead.
ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS portion_size_label VARCHAR(50);

UPDATE counter_products cp SET product_type_id = pt.id
FROM product_types pt WHERE cp.category = pt.name AND cp.product_type_id IS NULL;

ALTER TABLE counter_products DROP COLUMN IF EXISTS category;
