-- Categories (Drinks/Snacks/etc.) were a fixed enum -- Karim wants staff
-- able to create new ones from the admin UI, not file a dev request every
-- time a new kind of Grab & Go item shows up. Drops the fixed-list CHECK;
-- application code still requires a non-empty category for non-Hot-Case
-- items (see adminCounterProducts.js), just no longer off a hardcoded list.
ALTER TABLE counter_products DROP CONSTRAINT IF EXISTS counter_products_category_check;
