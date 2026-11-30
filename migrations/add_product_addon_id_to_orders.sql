-- Direct link from a real order line back to the exact add-on sold (see
-- migrations/create_product_addons.sql) -- without this, an add-on's real
-- revenue/tax is recorded in orders but invisible everywhere else, since
-- nothing joins back to it (add-ons aren't counter_products rows). Same
-- "link the exact row sold" pattern as orders.counter_product_id.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_addon_id INTEGER REFERENCES product_addons(id);
