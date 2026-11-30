-- Direct link from a real order back to the exact counter_products row
-- that was sold at the POS -- without this, a POS sale is only traceable
-- by re-matching its menus row's name/category against the catalog, which
-- is exactly the kind of fragile matching the rest of this system already
-- works around elsewhere (see adminProductCatalog.js's normalizeUnicodeBold
-- fallback). Nullable: Checkout-flow orders (not from the counter) never
-- set this.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS counter_product_id INTEGER REFERENCES counter_products(id);
