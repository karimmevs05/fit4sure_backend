-- Short, subtle selling-point line shown under the price on a menu item --
-- e.g. "Hand-breaded, fried to order" -- staff-written in the admin
-- Portions & Pricing panel, optional (null just means no line shows). Kept
-- separate from recipes.description (that's internal recipe documentation,
-- not necessarily customer-facing copy for a counter item).
ALTER TABLE counter_products ADD COLUMN IF NOT EXISTS tagline VARCHAR(140);
