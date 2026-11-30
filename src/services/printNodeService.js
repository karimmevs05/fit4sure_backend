// PrintNode integration -- sends finished label PDFs to the Epson
// ColorWorks TM-C3400 in the Tampa kitchen via the PrintNode client running
// on the mini PC there. The printer only speaks finished PDF, never ZPL
// (see section 3/8 of the label spec).

const { PDFDocument } = require('pdf-lib');

const PRINTNODE_BASE = 'https://api.printnode.com';

function authHeader() {
  const apiKey = process.env.PRINTNODE_API_KEY;
  if (!apiKey) throw new Error('PRINTNODE_API_KEY is not configured');
  // HTTP Basic auth: API key as username, empty password.
  return `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
}

function requirePrinterId() {
  const printerId = process.env.PRINTNODE_PRINTER_ID;
  if (!printerId) throw new Error('PRINTNODE_PRINTER_ID is not configured');
  return printerId;
}

// Merges several single-page label PDFs (each already 144x432pt) into one
// multi-page PDF -- "prefer one merged job per order/batch for speed"
// (section 8).
async function mergePdfs(pdfBuffers) {
  const merged = await PDFDocument.create();
  for (const buf of pdfBuffers) {
    const doc = await PDFDocument.load(buf);
    const [page] = await merged.copyPages(doc, [0]);
    merged.addPage(page);
  }
  return Buffer.from(await merged.save());
}

async function sendPrintJob({ title, pdfBuffer, copies = 1 }) {
  const printerId = requirePrinterId();
  const res = await fetch(`${PRINTNODE_BASE}/printjobs`, {
    method: 'POST',
    headers: { Authorization: authHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      printerId: Number(printerId),
      title,
      contentType: 'pdf_base64',
      content: pdfBuffer.toString('base64'),
      source: 'fit4sure-platform',
      options: { fit_to_page: false, copies },
    }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`PrintNode rejected the print job (${res.status}): ${JSON.stringify(body)}`);
  }
  return body; // PrintNode returns the new job id as a bare number
}

async function getPrinterStatus() {
  const printerId = requirePrinterId();
  const res = await fetch(`${PRINTNODE_BASE}/printers/${printerId}`, {
    headers: { Authorization: authHeader() },
  });
  if (!res.ok) {
    return { online: false, error: `PrintNode returned ${res.status}` };
  }
  const printers = await res.json();
  const printer = Array.isArray(printers) ? printers[0] : printers;
  if (!printer) return { online: false, error: 'Printer not found' };
  return {
    online: printer.state === 'online',
    name: printer.name,
    state: printer.state,
  };
}

module.exports = { mergePdfs, sendPrintJob, getPrinterStatus };
