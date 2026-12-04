-- A required, no-charge choice the menu itself describes for a specific
-- plate (e.g. Egg Platter's "with bacon, turkey bacon, chicken sausage or
-- regular sausage") -- distinct from product_addons (optional, priced
-- extras) and counter_product_variants (different prices per choice).
-- Nothing here changes price; it only records which option the kitchen
-- should actually prepare. Reusable across products (several plates share
-- the same "Protein" choice), so a product opts in via
-- counter_products.included_choice_group_id rather than owning its own copy.
CREATE TABLE IF NOT EXISTS product_choice_groups (
  id SERIAL PRIMARY KEY,
  name VARCHAR(50) NOT NULL
);

CREATE TABLE IF NOT EXISTS product_choice_options (
  id SERIAL PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES product_choice_groups(id) ON DELETE CASCADE,
  label VARCHAR(100) NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS included_choice_group_id INTEGER REFERENCES product_choice_groups(id);

-- Seeded from the real printed menu -- the same protein choice offered on
-- Egg Platter, Banana Protein Waffle, and Lemon Blueberry Protein Pancakes.
INSERT INTO product_choice_groups (id, name) VALUES (1, 'Protein') ON CONFLICT (id) DO NOTHING;
SELECT setval('product_choice_groups_id_seq', GREATEST((SELECT MAX(id) FROM product_choice_groups), 1));

INSERT INTO product_choice_options (group_id, label, sort_order)
SELECT 1, label, sort_order FROM (VALUES
  ('Bacon', 0), ('Turkey Bacon', 1), ('Chicken Sausage', 2), ('Regular Sausage', 3)
) AS seed(label, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM product_choice_options WHERE group_id = 1);
