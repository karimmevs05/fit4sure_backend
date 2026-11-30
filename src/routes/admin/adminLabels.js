// Staff-facing label operations: generate/preview/print/reprint meal
// labels, the printer health check, and dish_label_data entry (the
// per-recipe-per-format nutrition/ingredients/allergen data a dish needs
// before it's label_ready). See the label spec's section 9/10 -- mounted
// under /api/admin/labels (this repo's existing convention; the spec's own
// bare /api/labels/* paths are adapted here, per its own section 2
// instruction to match the app's router conventions) rather than at the
// repo root.

const express = require('express');
const router = express.Router();
const db = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const labelService = require('../../services/labelService');
const labelData = require('../../services/labelData');
const { renderLabelPdf, LabelRenderError } = require('../../services/labelRenderer');
const printNodeService = require('../../services/printNodeService');
const { computeUseBy, getOrCreateBatchCode } = require('../../utils/labelCompliance');

router.use(requireAuth, requireRole('admin'));

// GET /api/admin/labels?date=YYYY-MM-DD - everything scheduled for that
// cook date, for the Labels screen's per-order/dish list.
router.get('/', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const result = await db.query(
      `SELECT ml.id, ml.order_id, ml.unit_index, ml.recipe_id, ml.category, ml.made_on, ml.use_by,
              ml.batch_code, ml.net_weight_g, ml.status, ml.error, ml.print_count, ml.printed_at,
              r.name AS recipe_name, c.name AS customer_name
       FROM meal_labels ml
       LEFT JOIN recipes r ON r.recipe_id = ml.recipe_id
       LEFT JOIN orders o ON o.id = ml.order_id
       LEFT JOIN customers c ON c.id = o.customer_id
       WHERE ml.made_on = $1
       ORDER BY r.name NULLS LAST, ml.category, c.name`,
      [date]
    );
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error listing labels:', error);
    res.status(500).json({ error: 'Failed to list labels' });
  }
});

// POST /api/admin/labels/generate { orderId } - (re)create and render
// labels for an order. Awaited here (unlike the fire-and-forget call from
// order creation) since this is an explicit staff action expecting a result.
router.post('/generate', async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    await labelService.generateLabelsForOrder(orderId);
    const result = await db.query(`SELECT * FROM meal_labels WHERE order_id = $1 ORDER BY unit_index`, [orderId]);
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error generating labels:', error);
    res.status(500).json({ error: 'Failed to generate labels' });
  }
});

// POST /api/admin/labels/print { date } | { orderId } | { labelIds } -
// sends every matching label that's actually ready (status rendered, or
// failed and successfully re-rendered here) as one merged, multi-page
// print job, grouped by dish then size per section 5.2. Idempotent in the
// sense that already-printed labels are never included here -- only the
// explicit /reprint endpoint can print a label a second time (section 5.3).
router.post('/print', async (req, res) => {
  try {
    const { date, orderId, labelIds } = req.body;
    let where;
    let params;
    if (labelIds && labelIds.length > 0) {
      where = `ml.id = ANY($1::int[])`;
      params = [labelIds];
    } else if (orderId) {
      where = `ml.order_id = $1`;
      params = [orderId];
    } else if (date) {
      where = `ml.made_on = $1`;
      params = [date];
    } else {
      return res.status(400).json({ error: 'date, orderId, or labelIds is required' });
    }

    const result = await db.query(
      `SELECT ml.*, r.name AS recipe_name
       FROM meal_labels ml LEFT JOIN recipes r ON r.recipe_id = ml.recipe_id
       WHERE ${where} AND ml.status IN ('rendered', 'failed')
       ORDER BY r.name NULLS LAST, ml.category, ml.unit_index`,
      params
    );
    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'No labels ready to print for this selection' });
    }

    // A 'failed' row (stale net-weight override, or created before the
    // dish became label_ready) gets one re-render attempt before printing.
    const pdfBuffers = [];
    const readyIds = [];
    for (const label of result.rows) {
      let pdfData = label.pdf_data;
      if (!pdfData || label.status === 'failed') {
        const dishLabelDataRow = label.recipe_id
          ? await labelData.getDishLabelData(label.recipe_id, label.category)
          : null;
        if (!dishLabelDataRow || !labelData.isLabelReady(dishLabelDataRow)) continue;
        try {
          pdfData = await renderLabelPdf({
            dishLabelData: dishLabelDataRow,
            orderDish: { name: dishLabelDataRow.display_name || label.recipe_name },
            category: label.category,
            madeOn: label.made_on,
            useBy: label.use_by,
            batchCode: label.batch_code,
            netWeightG: label.net_weight_g,
          });
          await db.query(`UPDATE meal_labels SET status = 'rendered', pdf_data = $1, error = NULL, updated_at = NOW() WHERE id = $2`, [pdfData, label.id]);
        } catch (err) {
          const message = err instanceof LabelRenderError ? err.message : `Render failed: ${err.message}`;
          await db.query(`UPDATE meal_labels SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2`, [message, label.id]);
          continue;
        }
      }
      pdfBuffers.push(pdfData);
      readyIds.push(label.id);
    }

    if (pdfBuffers.length === 0) {
      return res.status(400).json({ error: 'No labels could be rendered for this selection' });
    }

    const merged = await printNodeService.mergePdfs(pdfBuffers);
    const title = labelIds ? `F4S labels (${readyIds.length})` : orderId ? `F4S labels order #${orderId}` : `F4S labels ${date}`;

    let job;
    try {
      job = await printNodeService.sendPrintJob({ title, pdfBuffer: merged });
    } catch (err) {
      await db.query(`UPDATE meal_labels SET status = 'failed', error = $1, updated_at = NOW() WHERE id = ANY($2::int[])`, [err.message, readyIds]);
      return res.status(502).json({ error: err.message });
    }

    await db.query(
      `UPDATE meal_labels SET status = 'printed', printnode_job_id = $1, printed_at = NOW(), print_count = print_count + 1, error = NULL, updated_at = NOW()
       WHERE id = ANY($2::int[])`,
      [String(job), readyIds]
    );

    res.json({ data: { printed: readyIds.length, skipped: result.rows.length - readyIds.length, printnodeJobId: job } });
  } catch (error) {
    console.error('Error printing labels:', error);
    res.status(500).json({ error: 'Failed to print labels' });
  }
});

// POST /api/admin/labels/reprint { labelId } - the one path allowed to
// print an already-printed label again (section 5.3).
router.post('/reprint', async (req, res) => {
  try {
    const { labelId } = req.body;
    if (!labelId) return res.status(400).json({ error: 'labelId is required' });

    const result = await db.query(
      `SELECT ml.*, r.name AS recipe_name FROM meal_labels ml LEFT JOIN recipes r ON r.recipe_id = ml.recipe_id WHERE ml.id = $1`,
      [labelId]
    );
    const label = result.rows[0];
    if (!label) return res.status(404).json({ error: 'Label not found' });

    let pdfData = label.pdf_data;
    if (!pdfData) {
      const dishLabelDataRow = label.recipe_id ? await labelData.getDishLabelData(label.recipe_id, label.category) : null;
      if (!dishLabelDataRow || !labelData.isLabelReady(dishLabelDataRow)) {
        return res.status(400).json({ error: 'This dish is not label_ready yet' });
      }
      pdfData = await renderLabelPdf({
        dishLabelData: dishLabelDataRow,
        orderDish: { name: dishLabelDataRow.display_name || label.recipe_name },
        category: label.category,
        madeOn: label.made_on,
        useBy: label.use_by,
        batchCode: label.batch_code,
        netWeightG: label.net_weight_g,
      });
    }

    const job = await printNodeService.sendPrintJob({ title: `F4S reprint label #${labelId}`, pdfBuffer: pdfData });

    const updated = await db.query(
      `UPDATE meal_labels SET status = 'printed', pdf_data = $1, printnode_job_id = $2, printed_at = NOW(), print_count = print_count + 1, error = NULL, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [pdfData, String(job), labelId]
    );
    res.json({ data: updated.rows[0] });
  } catch (error) {
    console.error('Error reprinting label:', error);
    res.status(500).json({ error: 'Failed to reprint label' });
  }
});

// GET /api/admin/labels/printer-status
router.get('/printer-status', async (req, res) => {
  try {
    res.json({ data: await printNodeService.getPrinterStatus() });
  } catch (error) {
    res.json({ data: { online: false, error: error.message } });
  }
});

// GET /api/admin/labels/test - renders and prints one sample label with
// fake data, for a physical printer check (never touches real order data).
router.get('/test', async (req, res) => {
  try {
    const sample = {
      display_name: 'Test Label — Sample Dish',
      ingredients: 'Chicken breast, rice, broccoli, olive oil, garlic, salt, black pepper',
      allergens: [],
      net_weight_g: 397,
      serving_size_g: 397,
      servings_per_container: 1,
      calories: 450, total_fat_g: 15, saturated_fat_g: 3, trans_fat_g: 0, cholesterol_mg: 90,
      sodium_mg: 400, total_carb_g: 40, fiber_g: 4, total_sugars_g: 2, added_sugars_g: 0,
      protein_g: 35, vitamin_d_mcg: 0, calcium_mg: 30, iron_mg: 2, potassium_mg: 700,
    };
    const today = new Date();
    const pdfBuffer = await renderLabelPdf({
      dishLabelData: sample,
      orderDish: { name: sample.display_name },
      category: 'Regular',
      madeOn: today,
      useBy: today,
      batchCode: 'F4S-TEST',
      netWeightG: sample.net_weight_g,
    });
    const job = await printNodeService.sendPrintJob({ title: 'F4S test label', pdfBuffer });
    res.json({ data: { printnodeJobId: job } });
  } catch (error) {
    console.error('Error printing test label:', error);
    res.status(500).json({ error: error.message || 'Failed to print test label' });
  }
});

// GET /api/admin/labels/:labelId/pdf - preview, re-rendering on the fly if
// the stored PDF is stale (e.g. before the dish was ever rendered).
router.get('/:labelId/pdf', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ml.*, r.name AS recipe_name FROM meal_labels ml LEFT JOIN recipes r ON r.recipe_id = ml.recipe_id WHERE ml.id = $1`,
      [req.params.labelId]
    );
    const label = result.rows[0];
    if (!label) return res.status(404).json({ error: 'Label not found' });

    let pdfData = label.pdf_data;
    if (!pdfData) {
      const dishLabelDataRow = label.recipe_id ? await labelData.getDishLabelData(label.recipe_id, label.category) : null;
      if (!dishLabelDataRow || !labelData.isLabelReady(dishLabelDataRow)) {
        return res.status(409).json({ error: label.error || 'This dish is not label_ready yet' });
      }
      pdfData = await renderLabelPdf({
        dishLabelData: dishLabelDataRow,
        orderDish: { name: dishLabelDataRow.display_name || label.recipe_name },
        category: label.category,
        madeOn: label.made_on,
        useBy: label.use_by,
        batchCode: label.batch_code,
        netWeightG: label.net_weight_g,
      });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.send(pdfData);
  } catch (error) {
    console.error('Error fetching label PDF:', error);
    res.status(500).json({ error: 'Failed to render label PDF' });
  }
});

// --- dish_label_data entry (section 10's "missing fields" + admin form) ---

// GET /api/admin/labels/dish-data - every (recipe, category) row entered so
// far, plus missing_fields, for the admin editor table.
router.get('/dish-data', async (req, res) => {
  try {
    res.json({ data: await labelData.listDishLabelData() });
  } catch (error) {
    console.error('Error listing dish label data:', error);
    res.status(500).json({ error: 'Failed to list dish label data' });
  }
});

// GET /api/admin/labels/dish-data/:recipeId/:category
router.get('/dish-data/:recipeId/:category', async (req, res) => {
  try {
    const row = await labelData.getDishLabelData(req.params.recipeId, req.params.category);
    // No row yet means every required field is missing, not that the
    // (empty) object satisfies them -- missingFields(row) only works once
    // a row actually exists.
    const data = row
      ? { ...row, missing_fields: labelData.missingFields(row) }
      : { missing_fields: labelData.REQUIRED_FIELDS };
    const suggestedNetWeightG = await labelData.suggestedNetWeightG(req.params.category);
    res.json({ data, suggestedNetWeightG });
  } catch (error) {
    console.error('Error fetching dish label data:', error);
    res.status(500).json({ error: 'Failed to fetch dish label data' });
  }
});

// PUT /api/admin/labels/dish-data/:recipeId/:category
router.put('/dish-data/:recipeId/:category', async (req, res) => {
  try {
    const row = await labelData.upsertDishLabelData(req.params.recipeId, req.params.category, req.body);
    res.json({ data: { ...row, missing_fields: labelData.missingFields(row) } });
  } catch (error) {
    console.error('Error saving dish label data:', error);
    res.status(400).json({ error: error.message || 'Failed to save dish label data' });
  }
});

// GET /api/admin/labels/dish-data/:recipeId/:category/preview-pdf - renders
// a real label PDF straight from the entered dish_label_data, with no
// meal_labels row and no order behind it -- just "what would this dish's
// label actually look like right now." Uses today as madeOn/use-by so the
// preview always reflects the shelf life currently entered. getOrCreateBatchCode
// is read-only when a real batch for today doesn't exist yet (falls back to
// a deterministic default), so this never mutates real batch-code state.
router.get('/dish-data/:recipeId/:category/preview-pdf', async (req, res) => {
  try {
    const { recipeId, category } = req.params;
    const row = await labelData.getDishLabelData(recipeId, category);
    if (!row || !labelData.isLabelReady(row)) {
      return res.status(409).json({ error: 'This dish is not label_ready yet -- fill in every required field first' });
    }
    const recipeResult = await db.query('SELECT name FROM recipes WHERE recipe_id = $1', [recipeId]);
    if (recipeResult.rows.length === 0) return res.status(404).json({ error: 'Recipe not found' });

    const madeOn = new Date();
    const useBy = computeUseBy(madeOn, row.shelf_life_days);
    const batchCode = await getOrCreateBatchCode(Number(recipeId), madeOn);
    const pdfData = await renderLabelPdf({
      dishLabelData: row,
      orderDish: { name: row.display_name || recipeResult.rows[0].name },
      category,
      madeOn,
      useBy,
      batchCode,
      netWeightG: row.net_weight_g,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.send(pdfData);
  } catch (error) {
    console.error('Error rendering label preview:', error);
    const message = error instanceof LabelRenderError ? error.message : 'Failed to render label preview';
    res.status(error instanceof LabelRenderError ? 400 : 500).json({ error: message });
  }
});

// GET /api/admin/labels/not-ready - dishes currently blocking a label,
// grouped from real pending meal_labels rows (what's actually blocked
// right now, not a theoretical full-catalog scan).
router.get('/not-ready', async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ml.recipe_id, ml.category, r.name AS recipe_name, ml.error, COUNT(*) AS label_count
       FROM meal_labels ml LEFT JOIN recipes r ON r.recipe_id = ml.recipe_id
       WHERE ml.status = 'pending'
       GROUP BY ml.recipe_id, ml.category, r.name, ml.error
       ORDER BY r.name NULLS LAST, ml.category`
    );
    res.json({ data: result.rows });
  } catch (error) {
    console.error('Error listing not-ready dishes:', error);
    res.status(500).json({ error: 'Failed to list not-ready dishes' });
  }
});

module.exports = router;
