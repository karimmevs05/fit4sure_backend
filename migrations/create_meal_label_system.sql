-- Fit4Sure Meal Label System. See the Claude Docs build spec
-- ("Fit4Sure Meal Label System -- Claude Code Spec") this implements.
--
-- "size" in the spec maps onto this app's real plate_formats.label values
-- (Regular/Large/High Protein/Low Carb/1 Pound/Breakfast), not a generic
-- regular/large pair -- nutrition and net weight genuinely differ across
-- those five formats for the same dish.

-- Per (recipe, format) label content. A dish cannot print until every
-- NOT NULL-ish field below is actually filled in -- label_ready is kept as
-- a real column (recomputed on every upsert in code, see
-- src/services/labelData.js) rather than a generated column, since the
-- required-field logic needs to live alongside the admin "missing fields"
-- UI anyway.
CREATE TABLE IF NOT EXISTS dish_label_data (
  id SERIAL PRIMARY KEY,
  recipe_id INTEGER NOT NULL REFERENCES recipes(recipe_id) ON DELETE CASCADE,
  category VARCHAR(50) NOT NULL,
  display_name TEXT,
  ingredients TEXT,
  allergens TEXT[] NOT NULL DEFAULT '{}',
  net_weight_g INTEGER,
  shelf_life_days INTEGER,
  serving_size_g INTEGER,
  servings_per_container NUMERIC(4,1) NOT NULL DEFAULT 1,
  calories INTEGER,
  total_fat_g NUMERIC(6,2),
  saturated_fat_g NUMERIC(6,2),
  trans_fat_g NUMERIC(6,2),
  cholesterol_mg NUMERIC(6,2),
  sodium_mg NUMERIC(7,2),
  total_carb_g NUMERIC(6,2),
  fiber_g NUMERIC(6,2),
  total_sugars_g NUMERIC(6,2),
  added_sugars_g NUMERIC(6,2),
  protein_g NUMERIC(6,2),
  vitamin_d_mcg NUMERIC(6,2),
  calcium_mg NUMERIC(6,2),
  iron_mg NUMERIC(6,2),
  potassium_mg NUMERIC(7,2),
  label_ready BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (recipe_id, category)
);

-- One row per physical printed label (one per container, not per order
-- line -- an order for quantity 3 makes 3 rows so each gets its own
-- batch/date pair and can be reprinted individually).
CREATE TABLE IF NOT EXISTS meal_labels (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  unit_index INTEGER NOT NULL,
  recipe_id INTEGER REFERENCES recipes(recipe_id),
  category VARCHAR(50),
  made_on DATE,
  use_by DATE,
  batch_code VARCHAR(20),
  net_weight_g INTEGER,
  -- Stored directly in Postgres, not an object-storage path -- this stack
  -- has no S3/Supabase Storage configured, and labels are small, subsetted
  -- PDFs (~10-20KB), so a bytea column is the honest fit rather than
  -- standing up a new storage dependency for one feature.
  pdf_data BYTEA,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'rendered', 'queued', 'printed', 'failed')),
  printnode_job_id VARCHAR(50),
  error TEXT,
  print_count INTEGER NOT NULL DEFAULT 0,
  printed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, unit_index)
);

CREATE INDEX IF NOT EXISTS idx_meal_labels_made_on ON meal_labels (made_on);
CREATE INDEX IF NOT EXISTS idx_meal_labels_status ON meal_labels (status);
