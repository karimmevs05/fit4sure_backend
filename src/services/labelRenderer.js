// Renders one meal label as a PDF: exactly 144 x 432 pt (2in x 6in),
// portrait, zero page margin, no scaling -- per section 7 of the label
// spec. Server-side only (pdf-lib), never a headless browser.
//
// Layout flows top to bottom with a running cursorY (PDF's own coordinate
// system is bottom-left origin, so every draw call converts cursorY into a
// baseline y). If the ingredients line still doesn't fit after stepping
// its font down to the 6pt floor, this throws rather than silently
// cutting text off -- a truncated allergen/ingredient line is a
// compliance failure, not a rendering inconvenience.

const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const QRCode = require('qrcode');
const { computeNutritionFacts, gramsToOunces, formatLabelDate } = require('../utils/labelCompliance');

const PAGE_WIDTH = 144; // 2in
const PAGE_HEIGHT = 432; // 6in
const SAFE_MARGIN = 0.06 * 72; // 4.32pt
const MIN_TEXT_SIZE = 6;

const COLORS = {
  background: rgb(0xC7 / 255, 0xE0 / 255, 0xF3 / 255),
  topBand: rgb(0xBC / 255, 0xD9 / 255, 0xF0 / 255),
  pattern: rgb(0xD2 / 255, 0xE6 / 255, 0xF6 / 255),
  black: rgb(0, 0, 0),
};

const FONT_REGULAR_PATH = path.join(__dirname, '../assets/fonts/PlusJakartaSans-Medium.ttf');
const FONT_BOLD_PATH = path.join(__dirname, '../assets/fonts/PlusJakartaSans-Bold.ttf');

class LabelRenderError extends Error {}

// Greedy word-wrap using the font's own measured widths, so wrapping is
// exact for whatever text size is actually being used -- not an estimate.
function wrapText(text, font, size, maxWidth) {
  const words = (text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function drawCentered(page, text, font, size, cursorY, color = COLORS.black) {
  const width = font.widthOfTextAtSize(text, size);
  page.drawText(text, { x: (PAGE_WIDTH - width) / 2, y: cursorY, size, font, color });
}

async function renderLabelPdf({ dishLabelData, orderDish, category, madeOn, useBy, batchCode, netWeightG }) {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  const regular = await pdfDoc.embedFont(fs.readFileSync(FONT_REGULAR_PATH), { subset: true });
  const bold = await pdfDoc.embedFont(fs.readFileSync(FONT_BOLD_PATH), { subset: true });

  page.drawRectangle({ x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT, color: COLORS.background });

  const contentLeft = SAFE_MARGIN;
  const contentWidth = PAGE_WIDTH - SAFE_MARGIN * 2;
  let cursorY = PAGE_HEIGHT;

  // --- Brand band ---
  const BAND_HEIGHT = 1.25 * 72;
  page.drawRectangle({ x: 0, y: PAGE_HEIGHT - BAND_HEIGHT, width: PAGE_WIDTH, height: BAND_HEIGHT, color: COLORS.topBand });
  // Tone-on-tone repeating "FFS" pattern filling the band.
  const patternSize = 13;
  const patternRowHeight = 15;
  for (let rowY = PAGE_HEIGHT - 14; rowY > PAGE_HEIGHT - BAND_HEIGHT + 18; rowY -= patternRowHeight) {
    let x = -10;
    while (x < PAGE_WIDTH) {
      page.drawText('FFS', { x, y: rowY, size: patternSize, font: bold, color: COLORS.pattern });
      x += 34;
    }
  }
  const wordmark = 'F I T   F O R   S U R E';
  drawCentered(page, wordmark, bold, 9, PAGE_HEIGHT - BAND_HEIGHT + 8);
  page.drawLine({
    start: { x: 0, y: PAGE_HEIGHT - BAND_HEIGHT },
    end: { x: PAGE_WIDTH, y: PAGE_HEIGHT - BAND_HEIGHT },
    thickness: 0.75,
    color: COLORS.black,
  });
  cursorY = PAGE_HEIGHT - BAND_HEIGHT - 10;

  // --- Dish name + size ---
  // Steps the font down (never drops text) until the name fits on 2 lines;
  // only a name that still can't fit at the readable floor spills to 3.
  const dishName = dishLabelData.display_name || orderDish.name;
  let nameSize = 11;
  let nameLines = wrapText(dishName, bold, nameSize, contentWidth);
  while (nameLines.length > 2 && nameSize > 8) {
    nameSize -= 0.5;
    nameLines = wrapText(dishName, bold, nameSize, contentWidth);
  }
  for (const line of nameLines) {
    cursorY -= nameSize;
    page.drawText(line, { x: contentLeft, y: cursorY, size: nameSize, font: bold, color: COLORS.black });
  }
  cursorY -= 9;
  page.drawText(category, { x: contentLeft, y: cursorY, size: 8, font: regular, color: COLORS.black });
  cursorY -= 9;

  // --- Nutrition Facts panel ---
  const facts = computeNutritionFacts(dishLabelData);
  const servings = parseFloat(dishLabelData.servings_per_container) || 1;

  const ruleFull = (thickness = 1.5, gap = 4) => {
    page.drawLine({ start: { x: contentLeft, y: cursorY }, end: { x: contentLeft + contentWidth, y: cursorY }, thickness, color: COLORS.black });
    cursorY -= gap;
  };
  const row = (label, value, { size = MIN_TEXT_SIZE, boldLabel = false, indent = 0 } = {}) => {
    const font = boldLabel ? bold : regular;
    page.drawText(label, { x: contentLeft + indent, y: cursorY, size, font, color: COLORS.black });
    if (value != null) {
      const vWidth = font.widthOfTextAtSize(value, size);
      page.drawText(value, { x: contentLeft + contentWidth - vWidth, y: cursorY, size, font, color: COLORS.black });
    }
    cursorY -= size + 1;
  };

  cursorY -= 2;
  page.drawText('Nutrition Facts', { x: contentLeft, y: cursorY, size: 9, font: bold, color: COLORS.black });
  cursorY -= 8;
  row(`${servings} serving${servings === 1 ? '' : 's'} per container`, null);
  row('Serving size', `${dishLabelData.serving_size_g} g`, { boldLabel: true });
  ruleFull();

  page.drawText('Amount per serving', { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular });
  cursorY -= 9;
  page.drawText('Calories', { x: contentLeft, y: cursorY, size: 9, font: bold });
  const calText = String(facts.calories ?? 0);
  const calWidth = bold.widthOfTextAtSize(calText, 11);
  page.drawText(calText, { x: contentLeft + contentWidth - calWidth, y: cursorY - 1, size: 11, font: bold });
  cursorY -= 11;
  ruleFull();

  page.drawText('% Daily Value*', {
    x: contentLeft + contentWidth - regular.widthOfTextAtSize('% Daily Value*', MIN_TEXT_SIZE),
    y: cursorY, size: MIN_TEXT_SIZE, font: bold,
  });
  cursorY -= 7.5;

  const dvRow = (label, value, dv, { boldLabel = false, indent = 0 } = {}) => {
    const font = boldLabel ? bold : regular;
    page.drawText(`${label} ${value}`, { x: contentLeft + indent, y: cursorY, size: MIN_TEXT_SIZE, font, color: COLORS.black });
    if (dv != null) {
      const text = `${dv}%`;
      const w = bold.widthOfTextAtSize(text, MIN_TEXT_SIZE);
      page.drawText(text, { x: contentLeft + contentWidth - w, y: cursorY, size: MIN_TEXT_SIZE, font: bold, color: COLORS.black });
    }
    cursorY -= MIN_TEXT_SIZE + 1;
  };

  dvRow('Total Fat', `${facts.total_fat_g}g`, facts.total_fat_dv, { boldLabel: true });
  dvRow('Sat. Fat', `${facts.saturated_fat_g}g   Trans Fat ${facts.trans_fat_g}g`, facts.saturated_fat_dv, { indent: 6 });
  dvRow('Cholesterol', `${facts.cholesterol_mg}mg`, facts.cholesterol_dv, { boldLabel: true });
  dvRow('Sodium', `${facts.sodium_mg}mg`, facts.sodium_dv, { boldLabel: true });
  dvRow('Total Carb.', `${facts.total_carb_g}g`, facts.total_carb_dv, { boldLabel: true });
  dvRow('Dietary Fiber', `${facts.fiber_g}g`, facts.fiber_dv, { indent: 6 });
  dvRow('Total Sugars', `${facts.total_sugars_g}g (incl. ${facts.added_sugars_g}g Added Sugars)`, facts.added_sugars_dv, { indent: 6 });
  dvRow('Protein', `${facts.protein_g}g`, null, { boldLabel: true });
  ruleFull();

  const microLine = [
    `Vit. D ${facts.vitamin_d_mcg ?? 0}mcg ${facts.vitamin_d_dv ?? 0}%`,
    `Calcium ${facts.calcium_mg ?? 0}mg ${facts.calcium_dv ?? 0}%`,
    `Iron ${facts.iron_mg ?? 0}mg ${facts.iron_dv ?? 0}%`,
    `Potas. ${facts.potassium_mg ?? 0}mg ${facts.potassium_dv ?? 0}%`,
  ].join('  ');
  for (const line of wrapText(microLine, regular, MIN_TEXT_SIZE, contentWidth)) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });
    cursorY -= MIN_TEXT_SIZE + 1;
  }
  ruleFull(0.5, 2);
  for (const line of wrapText('*Percent Daily Values are based on a 2,000 calorie diet.', regular, MIN_TEXT_SIZE, contentWidth)) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });
    cursorY -= MIN_TEXT_SIZE + 1;
  }

  // --- Ingredients + allergens (step font down to MIN_TEXT_SIZE if needed) ---
  const ingredientsText = `Ingredients: ${dishLabelData.ingredients}`;
  let ingredientSize = 6.5;
  let ingredientLines = wrapText(ingredientsText, regular, ingredientSize, contentWidth);
  const MAX_INGREDIENT_LINES = 6;
  while (ingredientLines.length > MAX_INGREDIENT_LINES && ingredientSize > MIN_TEXT_SIZE) {
    ingredientSize -= 0.5;
    ingredientLines = wrapText(ingredientsText, regular, ingredientSize, contentWidth);
  }
  if (ingredientLines.length > MAX_INGREDIENT_LINES) {
    throw new LabelRenderError(
      `Ingredients text does not fit at the ${MIN_TEXT_SIZE}pt minimum (recipe "${orderDish.name}", ${category}). Shorten the ingredients text.`
    );
  }
  for (const line of ingredientLines) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: ingredientSize, font: regular, color: COLORS.black });
    cursorY -= ingredientSize + 1;
  }

  if (dishLabelData.allergens && dishLabelData.allergens.length > 0) {
    const containsText = `Contains: ${dishLabelData.allergens.join(', ')}.`;
    for (const line of wrapText(containsText, bold, MIN_TEXT_SIZE, contentWidth)) {
      page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: bold, color: COLORS.black });
      cursorY -= MIN_TEXT_SIZE + 1;
    }
  }
  cursorY -= 2;

  // --- Net weight ---
  const weightG = netWeightG ?? dishLabelData.net_weight_g;
  const weightOz = gramsToOunces(weightG);
  page.drawText(`Net wt. ${weightOz} oz (${weightG} g)`, { x: contentLeft, y: cursorY, size: 7, font: bold, color: COLORS.black });
  cursorY -= 9;

  // --- Dates box ---
  ruleFull();
  row('Made on', formatLabelDate(madeOn), { boldLabel: true });
  const useByFont = bold;
  const useBySize = 8;
  page.drawText('Use by', { x: contentLeft, y: cursorY, size: useBySize, font: useByFont, color: COLORS.black });
  const useByText = formatLabelDate(useBy);
  const useByWidth = useByFont.widthOfTextAtSize(useByText, useBySize);
  page.drawText(useByText, { x: contentLeft + contentWidth - useByWidth, y: cursorY, size: useBySize, font: useByFont, color: COLORS.black });
  cursorY -= useBySize + 2;
  row('Batch', batchCode, { boldLabel: true });
  ruleFull();

  // --- Handling line ---
  for (const line of wrapText('Keep refrigerated. Remove label before microwaving.', bold, MIN_TEXT_SIZE, contentWidth)) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: bold, color: COLORS.black });
    cursorY -= MIN_TEXT_SIZE + 1;
  }
  cursorY -= 2;

  // --- Footer ---
  for (const line of wrapText('Seed Oil Free · Free-Range Poultry · Fresh Local Produce', regular, MIN_TEXT_SIZE, contentWidth - 40)) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });
    cursorY -= MIN_TEXT_SIZE + 1;
  }
  const address = process.env.LABEL_BUSINESS_ADDRESS || '';
  for (const line of wrapText(address, regular, MIN_TEXT_SIZE, contentWidth - 40)) {
    page.drawText(line, { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });
    cursorY -= MIN_TEXT_SIZE + 1;
  }
  page.drawText('+1 (954) 648-8014', { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });
  cursorY -= MIN_TEXT_SIZE + 1;
  page.drawText('Proudly made in Tampa, Florida', { x: contentLeft, y: cursorY, size: MIN_TEXT_SIZE, font: regular, color: COLORS.black });

  // QR code, bottom-right, 0.5in square.
  if (process.env.LABEL_QR_URL) {
    const qrSize = 0.5 * 72;
    const qrPng = await QRCode.toBuffer(process.env.LABEL_QR_URL, { margin: 0, width: 144 });
    const qrImage = await pdfDoc.embedPng(qrPng);
    page.drawImage(qrImage, { x: PAGE_WIDTH - SAFE_MARGIN - qrSize, y: SAFE_MARGIN, width: qrSize, height: qrSize });
  }

  if (cursorY < SAFE_MARGIN) {
    throw new LabelRenderError(
      `Label content overflowed the 6in page by ${Math.ceil(SAFE_MARGIN - cursorY)}pt (recipe "${orderDish.name}", ${category}).`
    );
  }

  return Buffer.from(await pdfDoc.save());
}

module.exports = { renderLabelPdf, LabelRenderError, PAGE_WIDTH, PAGE_HEIGHT };
