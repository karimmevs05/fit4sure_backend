-- expected_volume was INTEGER, but every reader already treats it as a
-- float (parseFloat/Number throughout adminMenuPlanner.js) and the admin
-- dashboard's servings-based entry (RecipePlanSection.tsx) computes a real
-- fractional lb value (servings * serving_grams / 453.592) -- never a
-- whole number in practice. Saving any such row failed with "invalid
-- input syntax for type integer", and because POST /recipe-plan deletes
-- the block's existing rows before re-inserting, that failure wiped the
-- week's plan instead of just rejecting one row.
ALTER TABLE weekly_recipe_plan
  ALTER COLUMN expected_volume TYPE NUMERIC(10,2) USING expected_volume::numeric;
