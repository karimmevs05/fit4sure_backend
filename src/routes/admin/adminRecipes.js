const express = require('express')
const pool = require('../../config/db')
const { requireAuth, requireRole } = require('../../middleware/auth')
const { getReceiptFallbackPriceCents } = require('../../utils/recipeCost')

const router = express.Router()

// Calculate cost in cents from inventory.unit_price_cents (price per POUND, in cents)
// Matches the formula already used in adminPrep.js so cost figures agree app-wide.
function calculateIngredientCost(unitPriceCents, quantityG) {
  if (!unitPriceCents || !quantityG) return 0
  const priceCentsPerGram = unitPriceCents / 453.592
  return Math.round(priceCentsPerGram * quantityG)
}

const GRAMS_PER_POUND = 455 // matches this app's stated "1 lb (455g)" convention

// Join structured steps into the legacy plain-text `instructions` column so
// anything still reading that column (kiosk display, older UI) keeps working.
function stepsToInstructionsText(steps) {
  if (!steps || steps.length === 0) return null
  return steps
    .map((s, i) => `${i + 1}. ${s.title ? s.title + ': ' : ''}${s.description}`)
    .join('\n')
}

// Calculate recipe macros from ingredients
//
// Cooking changes an ingredient's WEIGHT (water loss/gain) but not the
// nutrients actually in it -- a grilled chicken breast has the same total
// protein as the raw breast it came from, just less water. So nutrient
// totals here are always computed from the raw quantity_g on file, exactly
// as before. What changes is totalWeightG (returned and used downstream
// for "per pound of the recipe" and cost-per-pound): it's now the sum of
// each ingredient's *cooked* weight, via the cooking_methods/
// ingredient_cooking_yields tables (same effective-yield lookup as
// computeYieldCorrectedRecipe in adminCookingMethods.js -- per-ingredient
// override > cooking method's typical yield % > 0/no change). Any
// ingredient with no cooking_method_id set (every recipe as of this
// writing) gets 0% yield, i.e. identical to the old raw-weight behavior --
// this only changes anything once a recipe's ingredients are actually
// tagged with a cooking method in the builder.
async function calculateRecipeMacros(recipeId, servings) {
  const ingredientsResult = await pool.query(
    `SELECT ri.quantity_g, ri.cooking_method_id, i.protein_per_100g, i.carbs_per_100g, i.fat_per_100g, i.calories_per_100g,
            cm.typical_yield_pct, icy.yield_pct AS override_yield_pct
     FROM recipe_ingredients ri
     LEFT JOIN inventory i ON ri.inventory_id = i.id
     LEFT JOIN cooking_methods cm ON ri.cooking_method_id = cm.id
     LEFT JOIN ingredient_cooking_yields icy
       ON icy.inventory_id = ri.inventory_id AND icy.cooking_method_id = ri.cooking_method_id
     WHERE ri.recipe_id = $1`,
    [recipeId]
  )

  const emptyPerPound = { calories: 0, protein_g: '0.0', carbs_g: '0.0', fat_g: '0.0' }
  if (ingredientsResult.rows.length === 0) {
    return { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0, per_pound: emptyPerPound, totalWeightG: 0 }
  }

  // Sum macros for all ingredients
  let totalCalories = 0
  let totalProtein = 0
  let totalCarbs = 0
  let totalFat = 0
  let totalCookedWeightG = 0

  for (const ing of ingredientsResult.rows) {
    // pg returns numeric columns as strings -- plain += would silently
    // string-concatenate instead of add (e.g. "3000.00" + "10.00" ->
    // "03000.0010.00"), unlike the multiplication below which coerces fine.
    const rawG = parseFloat(ing.quantity_g) || 0
    const yieldPct = ing.override_yield_pct != null
      ? parseFloat(ing.override_yield_pct)
      : (ing.typical_yield_pct != null ? parseFloat(ing.typical_yield_pct) : 0)
    totalCookedWeightG += rawG * (1 + yieldPct / 100)
    if (ing.quantity_g && ing.calories_per_100g) {
      totalCalories += (ing.calories_per_100g * rawG) / 100
      totalProtein += (ing.protein_per_100g * rawG) / 100
      totalCarbs += (ing.carbs_per_100g * rawG) / 100
      totalFat += (ing.fat_per_100g * rawG) / 100
    }
  }

  // Divide by servings to get per-serving macros
  const divisor = servings || 1

  // Also express as "per pound (453.6g) of the finished recipe" -- a unit
  // that lets you compare recipes regardless of how many servings each one
  // claims, since "per serving" is only as meaningful as that number is
  // accurate. Uses cooked weight, since a pound bought/forecasted for a
  // block is a pound of the finished dish, not a pound of raw inputs.
  const perPound = totalCookedWeightG > 0
    ? {
        calories: Math.round((totalCalories * GRAMS_PER_POUND) / totalCookedWeightG),
        protein_g: ((totalProtein * GRAMS_PER_POUND) / totalCookedWeightG).toFixed(1),
        carbs_g: ((totalCarbs * GRAMS_PER_POUND) / totalCookedWeightG).toFixed(1),
        fat_g: ((totalFat * GRAMS_PER_POUND) / totalCookedWeightG).toFixed(1),
      }
    : emptyPerPound

  return {
    calories: Math.round(totalCalories / divisor),
    protein_g: (totalProtein / divisor).toFixed(1),
    carbs_g: (totalCarbs / divisor).toFixed(1),
    fat_g: (totalFat / divisor).toFixed(1),
    per_pound: perPound,
    totalWeightG: totalCookedWeightG,
  }
}

function costPerPoundCents(totalCostCents, totalWeightG) {
  return totalWeightG > 0 ? Math.round((totalCostCents * GRAMS_PER_POUND) / totalWeightG) : 0
}

// GET /api/admin/recipes/lightweight - just id/name/category, no per-recipe
// cost/macro computation. For dropdowns and search pickers (Counter
// Products' recipe linker, etc.) that only need a name to pick from --
// the full GET / below recomputes real cost/macros for every recipe on
// every call, which is correct for the Recipes page itself but far too
// slow to run just to populate a <select>. Registered before GET /:recipe_id
// so "/lightweight" isn't swallowed by that param route.
router.get('/lightweight', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const result = await pool.query('SELECT recipe_id, name, category FROM recipes ORDER BY name')
    res.json({ data: result.rows })
  } catch (err) {
    console.error('Error listing lightweight recipes:', err)
    res.status(500).json({ error: err.message })
  }
})

// GET /api/admin/recipes - List all recipes with calculated costs and macros from ingredients
router.get('/', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM recipes ORDER BY name')

    // For each recipe, calculate cost and macros from ingredients
    const recipesWithCosts = await Promise.all(
      result.rows.map(async (recipe) => {
        try {
          const ingredientsResult = await pool.query(
            `SELECT ri.quantity_g, ri.prep_section, i.name, i.unit_price_cents, i.suggested_serving_g, i.store, i.allergens
             FROM recipe_ingredients ri
             LEFT JOIN inventory i ON ri.inventory_id = i.id
             WHERE ri.recipe_id = $1`,
            [recipe.recipe_id]
          )

          // Union of every ingredient's tagged allergens (see allergenTagger.js) --
          // recomputed live here rather than stored on the recipe so it always
          // reflects the current ingredient list/inventory tags, the same way
          // cost and macros do below.
          const allergens = [...new Set(ingredientsResult.rows.flatMap((ing) => ing.allergens || []))]

          // Calculate total cost from ingredients -- falls back to the real
          // last-paid receipt price when nothing's on file in inventory.
          let totalCostCents = 0
          for (const ing of ingredientsResult.rows) {
            const unitPriceCents = ing.unit_price_cents ?? (ing.name ? await getReceiptFallbackPriceCents(ing.name) : null)
            totalCostCents += calculateIngredientCost(unitPriceCents, ing.quantity_g)
          }

          const costPerServingCents = recipe.servings ? Math.round(totalCostCents / recipe.servings) : 0

          // Calculate macros from ingredients
          const { totalWeightG, ...macros } = await calculateRecipeMacros(recipe.recipe_id, recipe.servings)

          // Reference-only "suggested serving size" for the plate builder --
          // taken from the recipe's largest-by-weight ingredient (its main
          // component, e.g. the protein/carb/veg itself rather than a
          // seasoning), when that ingredient has one set.
          const mainIngredient = ingredientsResult.rows
            .filter((ing) => ing.suggested_serving_g != null)
            .sort((a, b) => (b.quantity_g || 0) - (a.quantity_g || 0))[0]

          return {
            ...recipe,
            ...macros,
            cost_per_serving_cents: costPerServingCents,
            cost_per_pound_cents: costPerPoundCents(totalCostCents, totalWeightG),
            total_weight_g: totalWeightG,
            total_recipe_cost_cents: totalCostCents,
            suggested_serving_g: mainIngredient ? mainIngredient.suggested_serving_g : null,
            main_ingredient_store: mainIngredient ? mainIngredient.store : null,
            allergens,
          }
        } catch (err) {
          console.error(`Error calculating cost for recipe ${recipe.recipe_id}:`, err)
          return recipe
        }
      })
    )

    res.json({ data: recipesWithCosts })
  } catch (err) {
    console.error('Recipe list error:', err)
    res.status(500).json({ error: err.message })
  }
})

// POST /api/admin/recipes - Create recipe
// NOTE: cost_per_serving_cents stored here is a starting value only -- every
// GET recalculates it live from recipe_ingredients + current inventory pricing,
// so it will always reflect the latest inventory prices regardless of what's
// stored at creation time.
// Expected `ingredients` shape: [{ inventory_id: number, quantity_g: number, prep_section?: 'dry' | 'wet' }]
router.post('/', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, category, prep_time_minutes, servings, instructions, calories, protein_g, carbs_g, fat_g, tags, image, ingredients, steps } = req.body

  if (!name) return res.status(400).json({ error: 'name is required' })

  try {
    const recipeResult = await pool.query(
      `INSERT INTO recipes (
        name, category, prep_time_minutes, servings, instructions,
        calories, protein_g, carbs_g, fat_g, cost_per_serving_cents, tags,
        image, created_by_user_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING *`,
      [name, category || null, prep_time_minutes || null, servings || 1, stepsToInstructionsText(steps) || instructions || null,
       calories || 0, protein_g || 0, carbs_g || 0, fat_g || 0, 0, tags || [], image || null, req.userId]
    )

    const recipe = recipeResult.rows[0]

    // Insert ingredients (linked to real inventory items so cost/macros stay live)
    if (ingredients && ingredients.length > 0) {
      for (const ing of ingredients) {
        if (!ing.inventory_id || !ing.quantity_g) continue
        await pool.query(
          `INSERT INTO recipe_ingredients (recipe_id, inventory_id, quantity_g, prep_section, cooking_method_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [recipe.recipe_id, ing.inventory_id, ing.quantity_g, ing.prep_section || 'dry', ing.cooking_method_id || null]
        )
      }
    }

    // Insert prep steps, in the order they were submitted
    if (steps && steps.length > 0) {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        if (!step.description) continue
        await pool.query(
          `INSERT INTO recipe_steps (recipe_id, step_number, title, description, time_estimate_minutes, step_type)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [recipe.recipe_id, i + 1, step.title || null, step.description, step.time_estimate_minutes || null, step.step_type || null]
        )
      }
    }

    res.status(201).json(recipe)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/admin/recipes/:recipe_id - Get single recipe with ingredients, pricing, and macros
router.get('/:recipe_id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const recipeResult = await pool.query(
      'SELECT * FROM recipes WHERE recipe_id = $1',
      [req.params.recipe_id]
    )

    if (!recipeResult.rows[0]) return res.status(404).json({ error: 'Recipe not found' })

    const ingredientsResult = await pool.query(
      `SELECT ri.id, ri.inventory_id, i.name, i.category, ri.quantity_g, ri.prep_section, ri.cooking_method_id, cm.name AS cooking_method_name, i.unit_price_cents, i.protein_per_100g, i.carbs_per_100g, i.fat_per_100g, i.calories_per_100g, i.allergens
       FROM recipe_ingredients ri
       LEFT JOIN cooking_methods cm ON ri.cooking_method_id = cm.id
       LEFT JOIN inventory i ON ri.inventory_id = i.id
       WHERE ri.recipe_id = $1
       ORDER BY i.name`,
      [req.params.recipe_id]
    )

    // Union of every ingredient's tagged allergens -- see allergenTagger.js.
    const allergens = [...new Set(ingredientsResult.rows.flatMap((ing) => ing.allergens || []))]

    const stepsResult = await pool.query(
      `SELECT id, step_number, title, description, time_estimate_minutes, step_type
       FROM recipe_steps
       WHERE recipe_id = $1
       ORDER BY step_number`,
      [req.params.recipe_id]
    )

    // Calculate costs for each ingredient -- falls back to the real
    // last-paid receipt price when nothing's on file in inventory, flagged
    // so the UI can show it's an estimate rather than a set price.
    const ingredientsWithCosts = await Promise.all(
      ingredientsResult.rows.map(async (ing) => {
        const fallbackCents = ing.unit_price_cents == null && ing.name ? await getReceiptFallbackPriceCents(ing.name) : null
        const resolvedPriceCents = ing.unit_price_cents ?? fallbackCents
        return {
          ...ing,
          unit_price_cents: resolvedPriceCents,
          priced_from_receipt: fallbackCents != null,
          ingredient_cost_cents: calculateIngredientCost(resolvedPriceCents, ing.quantity_g),
        }
      })
    )

    // Calculate total cost from ingredients
    const totalCostCents = ingredientsWithCosts.reduce((sum, ing) => sum + (ing.ingredient_cost_cents || 0), 0)
    const costPerServingCents = recipeResult.rows[0].servings ? Math.round(totalCostCents / recipeResult.rows[0].servings) : 0

    // Calculate macros from ingredients
    const { totalWeightG, ...macros } = await calculateRecipeMacros(req.params.recipe_id, recipeResult.rows[0].servings)

    res.json({
      data: {
        ...recipeResult.rows[0],
        ...macros,
        cost_per_serving_cents: costPerServingCents,
        cost_per_pound_cents: costPerPoundCents(totalCostCents, totalWeightG),
        total_weight_g: totalWeightG,
        total_recipe_cost_cents: totalCostCents,
        ingredients: ingredientsWithCosts,
        steps: stepsResult.rows,
        allergens,
      }
    })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /api/admin/recipes/:recipe_id - Update recipe
// If `ingredients` is provided, it fully replaces the recipe's ingredient list
// (delete-then-recreate, same pattern used on create).
router.put('/:recipe_id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, category, prep_time_minutes, servings, instructions, calories, protein_g, carbs_g, fat_g, image, ingredients, steps } = req.body

  if (!name) return res.status(400).json({ error: 'name is required' })

  try {
    const result = await pool.query(
      `UPDATE recipes SET
        name = $1, category = $2, prep_time_minutes = $3, servings = $4,
        instructions = $5, calories = $6, protein_g = $7, carbs_g = $8,
        fat_g = $9, image = $10, updated_at = NOW()
       WHERE recipe_id = $11
       RETURNING *`,
      [name, category || null, prep_time_minutes || null, servings || 1, stepsToInstructionsText(steps) || instructions || null,
       calories || 0, protein_g || 0, carbs_g || 0, fat_g || 0, image || null, req.params.recipe_id]
    )

    if (!result.rows[0]) return res.status(404).json({ error: 'Recipe not found' })

    if (Array.isArray(ingredients)) {
      await pool.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [req.params.recipe_id])
      for (const ing of ingredients) {
        if (!ing.inventory_id || !ing.quantity_g) continue
        await pool.query(
          `INSERT INTO recipe_ingredients (recipe_id, inventory_id, quantity_g, prep_section, cooking_method_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [req.params.recipe_id, ing.inventory_id, ing.quantity_g, ing.prep_section || 'dry', ing.cooking_method_id || null]
        )
      }
    }

    if (Array.isArray(steps)) {
      await pool.query('DELETE FROM recipe_steps WHERE recipe_id = $1', [req.params.recipe_id])
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]
        if (!step.description) continue
        await pool.query(
          `INSERT INTO recipe_steps (recipe_id, step_number, title, description, time_estimate_minutes, step_type)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [req.params.recipe_id, i + 1, step.title || null, step.description, step.time_estimate_minutes || null, step.step_type || null]
        )
      }
    }

    res.json({ data: result.rows[0] })
  } catch (err) {
    console.error('Recipe update error:', err)
    res.status(500).json({ error: err.message })
  }
})

// DELETE /api/admin/recipes/:recipe_id - Delete recipe
router.delete('/:recipe_id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    await pool.query('DELETE FROM recipe_ingredients WHERE recipe_id = $1', [req.params.recipe_id])
    const result = await pool.query('DELETE FROM recipes WHERE recipe_id = $1 RETURNING recipe_id', [req.params.recipe_id])

    if (!result.rows[0]) return res.status(404).json({ error: 'Recipe not found' })

    res.json({ message: 'Recipe deleted' })
  } catch (err) {
    console.error('Recipe delete error:', err)
    res.status(500).json({ error: err.message })
  }
})

module.exports = router
module.exports.calculateRecipeMacros = calculateRecipeMacros
module.exports.calculateIngredientCost = calculateIngredientCost
module.exports.costPerPoundCents = costPerPoundCents
