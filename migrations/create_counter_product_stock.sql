-- Daily, per-item unit counts for the counter POS ("Egg Platter: 7 left
-- today"), opt-in per product per day -- a counter_products row with no
-- row here for today is untracked and sells without limit, exactly like
-- before this feature existed. Staff sets quantity_on_hand from the POS's
-- own Inventory tab (e.g. at the start of a shift); it decrements by the
-- sold quantity as real POS orders come in (see createPosOrders), floored
-- at 0. This is the counter's finished-goods count, distinct from the
-- existing `inventory` table (raw kitchen ingredients) and from
-- partner-location stock (a separate, not-yet-built system).
CREATE TABLE IF NOT EXISTS counter_product_stock (
  counter_product_id INTEGER NOT NULL REFERENCES counter_products(id),
  stock_date DATE NOT NULL,
  quantity_on_hand INTEGER NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (counter_product_id, stock_date)
);
