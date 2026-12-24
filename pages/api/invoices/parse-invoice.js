// pages/api/invoices/parse-invoice.js
// Two-pass invoice parser:
//   Pass 1 (Mistral OCR):
//     - Sends image/PDF to Mistral OCR API
//     - Returns markdown with HTML tables, handles rotation natively
//     - Simple API key auth, no service accounts needed
//   Pass 2 (Claude text-only):
//     - Receives clean markdown from Mistral
//     - Normalizes ingredient names, classifies food/non-food
//     - Parses pack sizes, validates math, derives unit costs
// Streams newline-delimited JSON events for live UI status updates.

import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import path from 'path';
import { logAiUsage } from '../../../lib/logAiUsage';
import { sendCronAlert } from '../../../lib/cronAlert';
import { isInternalCall } from '../../../lib/scannerAuth';
import {
  ingredientIdentityConflicts,
  safeguardIngredientMatch,
  resolveInvoiceIngredientMatches,
} from '../../../lib/invoiceIngredientIdentity';
import {
  getProgressiveInvoiceMatchingPolicy,
  findStrictDirectMatch,
} from '../../../lib/progressiveInvoiceMatching';
import {
  loadInvoiceMatchDecisions,
  applyInvoiceMatchDecisions,
} from '../../../lib/invoiceMatchDecisions';
import {
  validateInvoiceAgainstSource,
} from '../../../lib/invoiceSourceValidation.js';
import {
  validateInvoiceEvidenceClaims,
} from '../../../lib/invoiceEvidenceClaims.js';
import {
  createInvoiceSourceProof,
  createInvoiceEvidenceProofV2,
  verifyInvoiceSourceProof,
} from '../../../lib/invoiceSourceProof.js';
import {
  buildInvoiceEvidenceSigningCollection,
} from '../../../lib/invoiceEvidenceSigningCollection.js';
import {
  deliverInvoiceV2Proofs,
} from '../../../lib/invoiceV2ProofDelivery.js';
import { createHash } from 'node:crypto';

// Vercel's serverless functions have a hard 4.5MB request body limit,
// enforced at the platform level — not configurable via formidable's own
// maxFileSize or any Next.js config. This used to receive the raw file
// directly via multipart upload, which meant any real phone photo of an
// invoice could trivially exceed that limit and fail with a plain-text 413
// the client couldn't even parse as an error. Now the client uploads to
// Supabase Storage first (as it already did for record-keeping) and sends
// only the small file_url here — this function fetches the actual file
// content itself, server-to-server, which has no such limit.
export const config = {
  api: {
    responseLimit: false,
  },
  maxDuration: 300,
};

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Same retry/backoff as parse-menu.js — none of the three Claude calls this
// makes (parseWithClaude, sanityCheckCosts, matchWithClaude) were wrapped
// before. With multiple files now parsing at once (see the batch changes
// in lib/uploadInvoice.js), this is more exposed to rate limits than it
// was running one file at a time.
async function withRetry(fn, label, maxAttempts = 5) {
  let delay = 1000;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.status ?? err?.response?.status;
      const retryable = status === 429 || status === 529 || (status >= 500 && status < 600);
      if (!retryable || attempt === maxAttempts) throw err;
      const retryAfter = Number(err?.headers?.['retry-after'] ?? err?.response?.headers?.['retry-after']);
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : delay;
      console.warn(`[retry] ${label} got ${status}, attempt ${attempt}/${maxAttempts}, waiting ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
      delay = Math.min(delay * 2, 16000);
    }
  }
}

// ─── Stream helpers ───────────────────────────────────────────────────────────

function streamEvent(res, event) {
  res.write(JSON.stringify(event) + '\n');
}

function streamStatus(res, message, detail) {
  streamEvent(res, { type: 'status', message, detail: detail || null });
}

// ─── Safe JSON parser ─────────────────────────────────────────────────────────

function safeParseJSON(text) {
  const cleaned = text.replace(/```json|```/g, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  const stripped = firstBrace !== -1 && lastBrace !== -1
    ? cleaned.slice(firstBrace, lastBrace + 1)
    : cleaned;
  try { return JSON.parse(stripped); } catch {}
  const lastBraceIdx = stripped.lastIndexOf('}');
  if (lastBraceIdx > 0) {
    try { return JSON.parse(stripped.slice(0, lastBraceIdx + 1)); } catch {}
  }
  console.warn('[parse-invoice] safeParseJSON failed. Raw preview:', text?.slice(0, 300));
  return null;
}

// ─── PASS 1: Mistral OCR ──────────────────────────────────────────────────────

async function callMistralOCR(fileBuffer, mimeType) {
  const base64Content = fileBuffer.toString('base64');
  const isPDF = mimeType === 'application/pdf';

  const documentPayload = isPDF
    ? { type: 'document_url', document_url: `data:application/pdf;base64,${base64Content}` }
    : { type: 'image_url', image_url: `data:${mimeType};base64,${base64Content}` };

  const body = {
    model: 'mistral-ocr-latest',
    document: documentPayload,
    table_format: 'html',
  };

  const response = await withRetry(async () => {
    const res = await fetch('https://api.mistral.ai/v1/ocr', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.MISTRAL_API_KEY}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`Mistral OCR error ${res.status}: ${errText}`);
      err.status = res.status; // withRetry needs this to detect 429/529/5xx
      throw err;
    }
    return res;
  }, 'mistral-ocr');

  const data = await response.json();
  const pages = data.pages || [];
  const fullText = pages.map(p => {
    let markdown = p.markdown || '';
    if (p.tables && p.tables.length > 0) {
      for (const table of p.tables) {
        const tableId = table.id || '';
        const placeholder = `[${tableId}](${tableId})`;
        if (tableId && markdown.includes(placeholder)) {
          markdown = markdown.replace(placeholder, table.content || '');
        }
      }
    }
    return markdown;
  }).join('\n\n');

  console.log(`[parse-invoice] Mistral OCR: ${pages.length} page(s), ${fullText.length} chars`);
  console.log(`[parse-invoice] OCR full text:\n${fullText.slice(0, 2000)}`);

  return fullText;
}

// ─── PASS 2: Claude text-only parsing ────────────────────────────────────────

async function parseWithClaude(ocrText, restaurantId, res) {
  streamStatus(res, 'Extracting line items...', 'Parsing rows and computing unit costs');

  const response = await withRetry(() => anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 16000,
    temperature: 0, // reading printed numbers: the same invoice should parse the same way every time
    messages: [{
      role: 'user',
      content: `You are an expert at parsing restaurant supplier invoice data: food distributors, produce, dairy, bakery, and liquor, wine and beer distributors. Mistral OCR has extracted the following text from an invoice image. Parse it into structured JSON.

CRITICAL: Output ONLY raw JSON. No preamble, no explanation, no markdown fences. Start with { and end with }.

════════════════════════════════════════
OCR EXTRACTED TEXT
════════════════════════════════════════
${ocrText}

════════════════════════════════════════
PARSING RULES
════════════════════════════════════════

ROW CLASSIFICATION — classify each row before extracting:
- "line_item": has a product description and at least one price/qty value → extract
- "subtotal": SUBTOTAL / DRY TOTAL / CLR TOTAL / FRZ TOTAL / COOLER → SKIP entirely
- "total": INVOICE TOTAL / AMOUNT DUE / TOTAL INVOICE DUE → extract as total_amount only
- "tax_fee": sales TAX → add to tax_amount; FUEL SURCHARGE / DELIVERY / HANDLING and similar charges → add to fees_amount. Never output these as line items.
- "header": column labels → skip
- "blank": empty → skip


CRITICAL — SUBTOTAL CONTAMINATION (quantity AND price):
Subtotal rows accumulate values from multiple line items above them.
NEVER use a subtotal row's quantity or price for any line item.
Validate every product against its own printed quantity, price, and extended amount.
Do not assume a quantity is incorrect merely because it is fractional or large.
A documented direct-weight purchase of 18.40 LB is valid.
If the values appear to belong to another row or cannot be reconciled, set confidence="low".

QUANTITY_SHIPPED — CRITICAL DEFINITION:
quantity_shipped = the numeric purchased quantity explicitly printed on the invoice.
Interpret it according to the documented quantity unit and column role.

For case or count purchases:
- SHP=2, UOM=CS → quantity_shipped=2, quantity_unit="CS"
- SHP=4, UOM=EA → quantity_shipped=4, quantity_unit="EA"
- Never multiply a shipped case count by its package contents.

For direct-weight purchases:
- QUANTITY=18.40 LB → quantity_shipped=18.4, quantity_unit="LB"
- Fractional quantities are valid when the invoice explicitly bills by weight.
- actual_weight=18.4 and catch_weight=true when the documented price is per pound.
- Do not invent an additional case count, package quantity, or packaging description.
- Do not convert a weight into a case count.

For catch-weight cases with a separate shipped quantity and weight:
- SHP=1 CS, WEIGHT=18.40 LB → quantity_shipped=1, quantity_unit="CS", actual_weight=18.4
- Preserve both representations independently.
- Never replace the shipped case count with the weight.

UNIT PRICE:
Interpret the printed price according to the invoice's documented pricing basis.
- Case-priced purchase → invoice_price is the price per case.
- Direct-weight purchase → invoice_price is the price per pound.
- Catch-weight case → invoice_price is the price per pound when the invoice explicitly establishes that basis.
- Never assume all UNIT COST or PRICE columns represent case prices.
- Preserve the supplier's printed price without inventing conversions.
- If the pricing basis is not established, retain the original information and mark it unresolved.

PACK SIZE PARSING:
"36 1 LB"   → pack=36, size=1, size_unit="lb"
"4 1 GAL"   → pack=4, size=1, size_unit="gal"
"8 6 LB"    → pack=8, size=6, size_unit="lb"
"6 1 DZ"    → pack=6, size=1, size_unit="dz"
"1 50 LB"   → pack=1, size=50, size_unit="lb"
"5/2"       → pack=5, size=2, size_unit="lb"
"12/2.5"    → pack=12, size=2.5, size_unit="lb"
"1/10"      → pack=1, size=10, size_unit="lb"
"12 12 CT"  → pack=12, size=12, size_unit="ct"
"10.350"    → this is a WEIGHT value, not a pack size
"6 #10"     → pack=6, size=1, size_unit="can"
"1 6 #10"   → pack=1, size=6, size_unit="can"
"#10 CAN"   → pack=1, size=1, size_unit="can"

UNIT DISAMBIGUATION — PURCHASE UNIT ALWAYS WINS:
The purchase unit is whatever appears in the QTY UNIT or UOM column (CS, LB, EA, GAL, etc.).
The product name may contain a portion size (e.g. "7oz burger", "2oz slider", "5oz portion",
"12oz steak"). These describe the individual item size, NOT the purchase unit.
ALWAYS use the purchase unit column, never the product name size.
Examples:
  - "Angus Burger 7oz" with QTY_UNIT=LB → size_unit="lb", NOT "oz"
  - "Slider 2oz Super Thick" with QTY_UNIT=LB → size_unit="lb", NOT "oz"
  - "Chicken Breast 5oz Portion" with QTY_UNIT=LB → size_unit="lb", NOT "oz"
  - "Salmon Fillet 8oz" with QTY_UNIT=LB → size_unit="lb", NOT "oz"
If no QTY_UNIT column exists, inspect the invoice's other labels and pricing relationships to determine the purchase unit. Do not assume a unit based on the type of product. If the purchase unit cannot be established from the document, return null and explain the uncertainty. Never invent a weight, volume, count, or case-to-unit conversion.

CATCH-WEIGHT ITEMS:
Catch-weight means the item is priced by actual weight, not by case.
Indicators: a non-empty WEIGHT or LBS column value on the line, or qty_unit="LB" where price×weight≈line_total.

RULE — applies to every product, including portioned items sold by the case (burger patties, steaks, chops): if a line has a value in a WEIGHT or LBS column, and invoice_price × that weight ≈ line_total while quantity_shipped × invoice_price does NOT ≈ line_total, the line is priced per lb → catch_weight=true and actual_weight = that weight. A UOM of CS or EA does not change this.
Example: 9 CS 7OZ ANGUS BURGERS, LBS=90.00, PRICE=4.50, AMOUNT=405.00 → 9 × 4.50 = 40.50 ✗, 90 × 4.50 = 405.00 ✓ → catch_weight=true, quantity_shipped=9, actual_weight=90, invoice_price=4.50 (per lb).

When catch_weight=true:
  - actual_weight = the actual billed weight explicitly documented on the invoice.
  - For a separate WEIGHT column, use that printed weight.
  - For a direct-weight quantity such as 18.40 LB, use the documented quantity as actual_weight.
  - quantity_shipped = the printed shipped quantity, preserving its original unit and meaning.
  - If the supplier separately documents 1 CS and 18.40 LB, quantity_shipped=1 and actual_weight=18.4.
  - If the supplier documents only 18.40 LB, quantity_shipped=18.4 and actual_weight=18.4.
  - Never invent a case quantity when the invoice only documents weight.
  - invoice_price = the documented price per pound when that pricing basis is established.
  - VALIDATION (mandatory): actual_weight × invoice_price must ≈ line_total (within 5%)
  - Never divide or multiply the printed actual weight by cases shipped to force the invoice arithmetic to agree.
  - If the printed weight and unit price do not reconcile with the extended amount, set confidence="low" and explain the discrepancy.
  - Preserve the original printed weight. Do not invent a corrected weight.
  - Record source evidence for the actual weight, its unit, and the price basis. If the source does not establish a weight unit and price basis, the line cannot receive authenticated catch-weight pricing.

Correct catch-weight example:
  CHEESE MOZZARELLA WM LOAF — SHP=1, WEIGHT=50.610, UNIT COST=2.177, EXTENDED=110.18
  → catch_weight=true, quantity_shipped=1, actual_weight=50.610, invoice_price=2.177
  → Validate: 50.610 × 2.177 = 110.18 ✓

Wrong catch-weight example:
  BABY BACK RIBS — SHP=6, WEIGHT=148 lb total, UNIT COST=3.10, EXTENDED=458.80
  If you set actual_weight=888 (6×148), then 888×3.10=2752.80 ≠ 458.80 → WRONG
  Correct: actual_weight=148, quantity_shipped=6, 148×3.10=458.80 ✓

Correct direct-weight example:
  DESCRIPTION=Chicken Breast Fresh, QUANTITY=18.40 LB, PRICE PER LB=$4.50 / LB, EXTENDED=$82.80
  → catch_weight=true
  → quantity_shipped=18.4, quantity_unit="LB"
  → actual_weight=18.4, invoice_price=4.5, line_total=82.8
  → pack_size_raw=null, pack=null, size=null
  → source_evidence.quantity_text="18.40 LB"
  → source_evidence.purchase_unit_text="LB"
  → source_evidence.weight_text="18.40 LB"
  → source_evidence.weight_unit_text="LB"
  → source_evidence.unit_price_text="$4.50 / LB"
  → Validate: 18.4 × 4.5 = 82.8
  → No case count or package conversion is required.

The source evidence must contain the exact printed text.
For direct-weight purchases, quantity_text and weight_text may refer to the same source cell because that cell establishes both the purchased quantity and actual billed weight.
Never manufacture these fields when the source does not document them.



Common catch-weight items: all whole-muscle beef cuts, pork ribs, brisket, whole fish fillets,
loaf cheeses (mozzarella, cheddar, jack, pepper jack, gruyere), deli meats, bacon slabs.

MATH VALIDATION (within 5%):
  Standard:      quantity_shipped × invoice_price ≈ line_total
  Per-unit:      quantity_shipped × pack × size × invoice_price ≈ line_total
  Catch-weight:  actual_weight × invoice_price ≈ line_total
Try all three. Use the one that works to set confidence.
If none work within 5% → confidence="low", describe which values seem wrong.

CONFIDENCE DEFINITION:
"high"   = all values clearly readable from the invoice AND math validates within 5%
"medium" = math validates but one value was derived or OCR required interpretation
"low"    = math fails for all three formulas, OR a value is unreadable

SOURCE EVIDENCE — REQUIRED FOR EVERY LINE ITEM:
You must identify the original OCR content supporting each extracted invoice line.

The source evidence must be copied from the actual OCR text supplied above. Do not paraphrase, reconstruct, or invent source text.

For every line item return a source_evidence object containing:
- row_text: the exact original OCR text representing that product's invoice row, including its printed quantities and prices where available
- description_text: the exact product description as printed
- quantity_text: the exact printed shipped quantity
- purchase_unit_text: the exact printed purchase unit, if present
- package_text: the exact printed package description, if present
- weight_text: the exact printed actual weight for catch-weight products, if present
- weight_unit_text: the weight unit explicitly established by the invoice, such as LB, LBS, KG, or null when unavailable
- unit_price_text: the exact printed purchase price, if present
- extension_text: the exact printed extended amount, if present

For catch-weight products, distinguish the shipped quantity from the actual measured weight. The weight unit may be established by a column heading such as WEIGHT LB or WEIGHT KG. Do not invent a weight unit from the product category or assume that all weight values represent pounds.

The unit price must be interpreted using its actual pricing basis. A price per pound is not a price per case. If the pricing basis cannot be established, preserve the extracted amount but do not claim verified catch-weight pricing.

For HTML table OCR, row_text should contain the complete original <tr>...</tr> fragment for the product, preserving the original cells and their order.

For Markdown or plain-text OCR, row_text should contain the complete original product line or contiguous source text representing that product.

Each individual field must refer to text appearing within its source row. If a field is not explicitly printed, return null for that field.

Never claim a derived, inferred, or calculated value was printed on the invoice.

Do not assume column positions, names, ordering, or supplier-specific layouts. Interpret the invoice using its actual headings, labels, and structure.

Source evidence identifies where information came from. It does not constitute independent verification. A separate server-side process will verify every claim against the original OCR.

If the supplier's case charge is documented but the package contents cannot be established, preserve the case charge and mark package conversion as unresolved.

IGNORE: handwritten annotations, circled numbers, crossed-out values, watermarks, signatures.

FOOD vs NON-FOOD (is_food means anything a guest eats or drinks, or that goes into a dish or a drink):
is_food=true: all food, produce, dairy, eggs, meat, poultry, seafood, oils, spices, condiments, sauces, dressings, baking supplies, AND every beverage: liquor and spirits (bourbon, whiskey, vodka, gin, rum, tequila, liqueurs), wine, beer, cider, hard seltzer, mixers, bitters, juices, soda and soda syrup, coffee, tea, water. Alcohol is ALWAYS is_food=true.
is_food=false ONLY for things that never go into a dish or drink: cleaning supplies and chemicals, paper goods and disposables (napkins, to-go containers, cups, lids, straws, foil, film, bags), gloves, smallwares, equipment, uniforms.
Taxes, fees, bottle or keg deposits and surcharges are never line items: they go in tax_amount and fees_amount.
When unsure whether a line is food or drink, use is_food=true.

INGREDIENT NAME NORMALIZATION:
"CHIX BRS BNLS SKNLS" → "Chicken Breast Boneless Skinless"
"MOZZ WM LF" → "Mozzarella Whole Milk Loaf"
"COUNTRY MA BUTTER SALTED SOLIDS" → "Country Manor Butter Salted Solids"
"21-25 T/ON White India 5/2" → "Shrimp 21-25 Count Tail-On White India Farmed"
"5-8inTubes Only Squid Ocean Tide 12/2.5" → "Squid Tubes 5-8 inch Wild New Zealand"
"SALMON FILLET S/ON 3-4 PREMIUM PC" → "Salmon Fillet Skin-On 3-4 lb Premium Cut"
"ANGUS BURGER 7OZ" → "Angus Burger 7oz" (preserve portion size in name, but use LB as unit)
Remove vendor codes, item numbers, brand names from the normalized name.
Preserve size info (e.g. "7oz", "21-25ct") in the name only — do not use it as the purchase unit.

════════════════════════════════════════
INVOICE AND DELIVERY DATES
════════════════════════════════════════

Extract the original invoice date and the delivery date separately.

- invoice_date: The date the supplier issued the invoice.
- delivery_date: The date the products were actually delivered or received.

DELIVERY DATE RULES:
1. If the document explicitly identifies a delivery date, extract that date.
2. If no delivery date is printed, return null for delivery_date and "not_printed" for delivery_date_status. The application will apply invoice-date fallback.
3. If neither date can be reliably identified, return null for delivery_date.
4. Never substitute an order date, due date, payment date, or upload date for the delivery date.
5. Do not invent a delivery date from context or assumptions.
6. Preserve invoice_date independently, even when it differs from delivery_date.
7. Return dates in YYYY-MM-DD format.
8. If multiple delivery dates conflict and cannot be resolved, return null for delivery_date and "conflicting" for delivery_date_status. Do not fall back to invoice_date.
9. If a delivery-date field is printed but cannot be read reliably, return null for delivery_date and "unreadable" for delivery_date_status.
10. delivery_date_status must be "explicit", "not_printed", "conflicting", or "unreadable". Use "explicit" only when an explicitly identified delivery date is reliably extracted.

════════════════════════════════════════
OUTPUT FORMAT
════════════════════════════════════════

{
  "supplier": "string",
  "invoice_number": "string or null",
  "invoice_date": "YYYY-MM-DD or null",
  "delivery_date": "YYYY-MM-DD or null",
  "delivery_date_status": "explicit | not_printed | conflicting | unreadable",
  "total_amount": number or null,
  "tax_amount": number or null,
  "fees_amount": number or null,
  "format_notes": "brief description of format and any issues",
  "columns": [
    { "key": "item_name_normalized", "label": "Item", "editable": true, "type": "text" },
    { "key": "quantity_shipped", "label": "Shipped", "editable": true, "type": "number" },
    { "key": "pack", "label": "Pack", "editable": true, "type": "number" },
    { "key": "size", "label": "Size", "editable": true, "type": "number" },
    { "key": "size_unit", "label": "Unit", "editable": false, "type": "text" },
    { "key": "invoice_price", "label": "Unit Price", "editable": true, "type": "number" },
    { "key": "line_total", "label": "Extended", "editable": true, "type": "number" },
    { "key": "unit_cost_derived", "label": "Unit Cost", "editable": false, "type": "number" }
  ],
  "line_items": [
    {
      "item_name_raw": "exact text from OCR",
      "item_name_normalized": "clean chef-readable name",
      "is_food": boolean,
      "quantity_ordered": number or null,
      "quantity_shipped": number or null,
      "quantity_unit": "CS | LB | EA | GA or null",
      "pack_size_raw": "pack size as it appeared",
      "pack": number or null,
      "size": number or null,
      "size_unit": "lb | oz | each | gal | l | ct | fl oz | dz | can",
      "invoice_price": number or null,
      "line_total": number or null,
      "catch_weight": boolean,
      "actual_weight": number or null,
      "standard_unit": "lb | oz | each | gal | case",
      "confidence": "high | medium | low",
      "confidence_reason": "string if not high, null if high",
      "source_evidence": {
        "row_text": "exact original OCR row or contiguous source text",
        "description_text": "exact printed description or null",
        "quantity_text": "exact printed shipped quantity or null",
        "purchase_unit_text": "exact printed purchase unit or null",
        "package_text": "exact printed package description or null",
        "weight_text": "exact printed actual weight or null",
        "weight_unit_text": "LB | LBS | KG | other explicitly documented unit | null",
        "unit_price_text": "exact printed purchase price or null",
        "extension_text": "exact printed extended amount or null"
      }
    }
  ],
  "confidence": {
    "supplier": "high | medium | low",
    "invoice_number": "high | medium | low",
    "invoice_date": "high | medium | low",
    "delivery_date": "high | medium | low",
    "total_amount": "high | medium | low"
  }
}`,
    }],
  }), 'parseWithClaude');

  await logAiUsage({
    feature: 'invoice_parse',
    model: 'claude-sonnet-4-6',
    usage: response.usage,
    restaurantId,
  });

  console.log(`[parse-invoice] Pass 2: input=${response.usage?.input_tokens} output=${response.usage?.output_tokens}`);

  const raw = response.content[0]?.text || '{}';
  return safeParseJSON(raw);
}

// ─── Pass 2.5: Claude Haiku cost sanity check ─────────────────────────────────

async function sanityCheckCosts(foodItems, restaurantId) {
  if (!foodItems.length) return [];

  const itemList = foodItems.map((item, idx) => {
    const pack = item.pack ?? '?';
    const size = item.size ?? '?';
    const sizeUnit = item.size_unit ?? '?';
    const price = item.invoice_price ?? '?';
    const lineTotal = item.line_total ?? '?';
    const qty = item.quantity_shipped ?? item.quantity_ordered ?? '?';
    const catchWeight = item.catch_weight ? `catch-weight: ${item.actual_weight ?? '?'} lb` : null;

    return `${idx}: "${item.item_name_normalized || item.item_name_raw}" | shipped_qty=${qty} | pack=${pack} | size=${size} ${sizeUnit} | unit_price=$${price} | line_total=$${lineTotal} | catch_weight=${item.catch_weight === true}${catchWeight ? ` | ${catchWeight}` : ''}`;
  }).join('\n');

  const response = await withRetry(() => anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 2000,
    temperature: 0,
    messages: [{
      role: 'user',
      content: `You are a food service cost expert reviewing parsed invoice line items for errors.
Be AGGRESSIVE — when in doubt, flag it. A false positive that goes to human review
is far better than a wrong value that gets saved silently.

For each item, run ALL applicable checks below.

IMPORTANT — CATCH-WEIGHT PURCHASES:
When catch_weight=true, actual_weight is the purchased physical
quantity, and unit_price is the price per pound.

- Calculate actual_weight × unit_price and compare with line_total.
- Do NOT require pack or size fields to be populated.
- Do NOT multiply actual_weight by shipped_qty.
- shipped_qty may represent cases, while actual_weight represents pounds.
- Missing pack or size is NOT an error for a valid catch-weight purchase.
- Do NOT flag a catch-weight item solely because its package dimensions are absent.
- Flag missing, nonpositive, inconsistent, or unsupported actual weight,
  unit price, or line total.
- Source-document authentication is performed separately.
- Never use plausible arithmetic as a substitute for source evidence.

For ordinary packaged products, continue checking package quantities,
units, and implied purchase amounts.

1. MATH: Does qty × case_price ≈ line_total (within 10%)?
   For catch-weight: actual_weight × case_price ≈ line_total?
   FLAG if math fails.

2. QUANTITY SANITY: Is this a plausible order quantity for a single restaurant?
   quantity_shipped should always be a small number of cases (typically 1–20).
   FLAG if quantity_shipped is suspiciously large (>50) for a case-bought item.
   FLAG if qty seems like total weight rather than cases:
   - Shredded cheese: 1-6 cases, not 80-360 (those are total lbs)
   - Butter: 1-4 cases, not 36-72 (those are total lbs)
   - Pasta: 1-4 cases, not 20-40 (those are total lbs)
   FLAG if qty × pack × size produces a total weight that seems unreasonable for one delivery.

3. UNIT COST PLAUSIBILITY: Does the implied cost-per-lb/each make sense?
   Use these rough benchmarks:
   - Ground beef / chopmeat: $3-6/lb
   - Chicken breast: $1.50-4/lb
   - Chicken wings: $2-5/lb
   - Shrimp 21-25ct: $5-10/lb
   - Lobster tail: $15-35/lb
   - Salmon fillet: $8-18/lb
   - Mozzarella shredded: $2-4/lb
   - Butter: $2-5/lb
   - Cooking oil: $0.50-2/lb
   - Pasta dry: $0.80-2/lb
   - French fries: $1-3/lb
   FLAG if implied unit cost is outside 3x the expected range.

4. UNIT SANITY: Does the unit make sense for this ingredient?
   FLAG if: gal for meat/poultry/seafood, oz where lb expected for bulk items,
   lb where each expected for portioned items, ct where lb expected for bulk.
   FLAG if unit is "oz" for a bulk meat/cheese item that should be in lb.

5. PACK SIZE SANITY: For non-catch-weight products, does pack × size make sense?
   Skip this check for catch-weight items with a documented actual weight.
   - Chicken wings: typically 1 case × 40 lb
   - Canned goods: typically 6 #10 cans per case
   - Cooking oil: typically 35 lb jugs or 1 gal containers
   FLAG if pack/size combination is implausible for the ingredient type.

6. IMPLIED TOTAL WEIGHT: qty × pack × size should be a reasonable purchase amount.
   FLAG if the total implied weight/volume is more than 5x what a typical
   restaurant would order in one delivery for that ingredient.

ITEMS TO CHECK:
${itemList}

Return ONLY raw JSON. No markdown, no explanation.
Flag ALL items that fail ANY check above. Be liberal with flagging.

{
  "flags": [
    {
      "index": 0,
      "reason": "brief description of which check failed and why"
    }
  ]
}`,
    }],
  }), 'sanityCheckCosts');

  await logAiUsage({
    feature: 'invoice_sanity',
    model: 'claude-haiku-4-5-20251001',
    usage: response.usage,
    restaurantId,
  });

  console.log(`[parse-invoice] Pass 2.5 sanity: input=${response.usage?.input_tokens} output=${response.usage?.output_tokens}`);

  const raw = response.content[0]?.text || '{}';
  const parsed = safeParseJSON(raw);
  return parsed?.flags || [];
}

// ─── Normalize ingredient name for matching ───────────────────────────────────

function normalizeName(name) {
  return (name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─── Pass 3: Claude-powered ingredient matching ───────────────────────────────

async function matchWithClaude(foodItems, restaurantIngredients, restaurantId, globalIngredients = []) {
  if (!restaurantIngredients.length && !globalIngredients.length) {
    return foodItems.map(() => ({ status: 'new', matches: [] }));
  }

  const libraryList = restaurantIngredients.length
    ? restaurantIngredients.map(ing => `- id:${ing.id} | "${ing.name}" | unit:${ing.unit}`).join('\n')
    : '(empty: this restaurant has no ingredients yet)';

  // Standard product names with the other names they go by. A line that is
  // new to this restaurant but is one of these products takes the standard
  // name, so one product is never saved under two spellings.
  const knownList = globalIngredients
    .map(g => (g.aliases.length ? `${g.name} (also: ${g.aliases.join(', ')})` : g.name))
    .join('; ');
  const globalByKey = new Map(globalIngredients.map(g => [g.name.toLowerCase().trim(), g.name]));

  const itemList = foodItems
    .map((item, idx) => `${idx}: "${item.item_name_normalized || item.item_name_raw}"`)
    .join('\n');

  const response = await withRetry(() => anthropic.messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 4000,
    temperature: 0, // the same line and ingredient list should always match the same way
    messages: [{
      role: 'user',
      content: `You are matching invoice line items to a restaurant's ingredient library.

INGREDIENT LIBRARY:
${libraryList}

INVOICE ITEMS TO MATCH (index: name):
${itemList}

KNOWN PRODUCT NAMES (standard name, with other names it goes by):
${knownList || '(none)'}

For each invoice item, decide:
- "auto": clearly the same ingredient (same thing, just different phrasing, abbreviation, or brand noise). Pick exactly 1 match.
- "ambiguous": plausibly matches 2–5 library ingredients but you're not certain. List up to 5 candidates by confidence order.
- "new": no reasonable match exists in the library.


RULES:
- Be conservative with "auto". A wrong automatic match can corrupt recipe costs, inventory, and margins.
- Use "auto" only when the products are clearly the same culinary ingredient, allowing harmless spelling differences, abbreviations, brand noise, and purchase packaging differences.
- Different products are not interchangeable merely because they share a category or could substitute for one another.
- Preserve meaningful differences in fresh/frozen/canned/dried state, cut, preparation, variety, grade, fat percentage, bone/skin characteristics, and intended culinary use.
- Fresh Broccoli Crowns and Frozen Broccoli Florets must not automatically share an ingredient.
- Spring Mix and Chopped Iceberg Romaine Salad Blend must not automatically share an ingredient.
- A specific product must not automatically match a generic library ingredient when meaningful characteristics are missing from the library name. Use "ambiguous" and offer the closest candidate for review.
- "Chicken Breast BNLS SKNLS" may match "Chicken Breast Boneless Skinless" automatically.
- Supplier abbreviations and equivalent product descriptions may match automatically when identity is otherwise clear.
- Package counts and case sizes alone do not establish different ingredient identities.
- "Canola Oil" and "Frying Oil" are ambiguous unless identity is established.
- Only use ingredient IDs from the library above.
- Known product names and aliases are recognition aids, not proof that materially different products are identical.
- For every "new" item that is one of the known products, set "canonical" to its standard name exactly as written in the list, provided it does not erase a meaningful product distinction. Otherwise set "canonical" to null.
- Return ONLY raw JSON. No markdown, no explanation.

OUTPUT FORMAT:
{
  "matches": [
    {
      "index": 0,
      "status": "auto" | "ambiguous" | "new",
      "canonical": "<standard name>" | null,
      "candidates": [
        { "id": "<ingredient_id>", "name": "<ingredient_name>", "score": 0.0–1.0 }
      ]
    }
  ]
}`,
    }],
  }), 'matchWithClaude');

  await logAiUsage({
    feature: 'invoice_match',
    model: 'claude-haiku-4-5-20251001',
    usage: response.usage,
    restaurantId,
  });

  console.log(`[parse-invoice] Pass 3 match: input=${response.usage?.input_tokens} output=${response.usage?.output_tokens}`);

  const raw = response.content[0]?.text || '{}';
  const parsed = safeParseJSON(raw);
  const matchResults = parsed?.matches || [];

  return foodItems.map((_, idx) => {
    const result = matchResults.find(m => m.index === idx);
    if (!result) return { status: 'new', matches: [] };

    const enriched = (result.candidates || []).map(c => {
      const libIng = restaurantIngredients.find(i => i.id === c.id);
      return libIng ? { ...libIng, score: c.score } : null;
    }).filter(Boolean);

    const canonical = result.status === 'new' && typeof result.canonical === 'string'
      ? globalByKey.get(result.canonical.toLowerCase().trim()) || null
      : null;
    return { status: result.status, matches: enriched, canonical };
  });
}

// ─── Remembered links ─────────────────────────────────────────────────────────
// Once an owner links an invoice line to an ingredient, the same product on
// later invoices should link the same way automatically: no AI guess, and no
// asking again. Keyed by the normalized item name; skipped when earlier links
// for that name disagree.

async function loadRememberedLinks(restaurantId) {
  const { data, error } = await supabase
    .from('invoice_items')
    .select('ingredient_name_normalized, ingredient_id, invoices!inner(restaurant_id)')
    .eq('invoices.restaurant_id', restaurantId)
    .not('ingredient_id', 'is', null)
    .limit(5000);
  if (error) {
    console.warn('[parse-invoice] Could not load remembered links:', error.message);
    return new Map();
  }
  const byName = new Map();
  for (const row of data || []) {
    const key = row.ingredient_name_normalized;
    if (!key) continue;
    const ids = byName.get(key) || new Set();
    ids.add(row.ingredient_id);
    byName.set(key, ids);
  }
  const remembered = new Map();
  for (const [key, ids] of byName) {
    if (ids.size === 1) remembered.set(key, [...ids][0]);
  }
  return remembered;
}

// ─── Global product names ─────────────────────────────────────────────────────

async function loadGlobalIngredients() {
  const { data, error } = await supabase
    .from('global_ingredients')
    .select('name, aliases')
    .limit(5000);
  if (error) {
    console.warn('[parse-invoice] Could not load global ingredients:', error.message);
    return [];
  }
  return (data || [])
    .filter(g => g.name)
    .map(g => ({ name: g.name, aliases: Array.isArray(g.aliases) ? g.aliases : [] }));
}

// ─── Load restaurant ingredients ─────────────────────────────────────────────

async function loadRestaurantIngredients(restaurantId) {
  const { data: ingredients, error } = await supabase
    .from('ingredients')
    .select('id, name, unit, last_price, last_ordered_at')
    .eq('restaurant_id', restaurantId)
    .order('name');

  if (error) throw new Error('Failed to load ingredients: ' + error.message);
  if (!ingredients?.length) return [];

  const ingredientIds = ingredients.map(i => i.id);

  const { data: ciData } = await supabase
    .from('component_ingredients')
    .select('ingredient_id, component_id')
    .in('ingredient_id', ingredientIds);

  if (!ciData?.length) return ingredients.map(ing => ({ ...ing, used_in: [] }));

  const componentIds = [...new Set(ciData.map(r => r.component_id).filter(Boolean))];

  const { data: components } = await supabase
    .from('menu_item_components')
    .select('id, menu_item_id')
    .in('id', componentIds);

  const compToMenuItem = {};
  for (const c of (components || [])) compToMenuItem[c.id] = c.menu_item_id;

  const menuItemIds = [...new Set(Object.values(compToMenuItem).filter(Boolean))];

  let menuNameMap = {};
  if (menuItemIds.length) {
    const { data: menuItems } = await supabase
      .from('menu_items')
      .select('id, name')
      .in('id', menuItemIds);
    for (const m of (menuItems || [])) menuNameMap[m.id] = m.name;
  }

  const usageMap = {};
  for (const row of ciData) {
    const menuItemId = compToMenuItem[row.component_id];
    const dishName = menuNameMap[menuItemId];
    if (dishName) {
      if (!usageMap[row.ingredient_id]) usageMap[row.ingredient_id] = new Set();
      usageMap[row.ingredient_id].add(dishName);
    }
  }

  return ingredients.map(ing => ({
    ...ing,
    used_in: usageMap[ing.id] ? [...usageMap[ing.id]] : [],
  }));
}

// ─── Invoice number normalization ─────────────────────────────────────────────

function normalizeInvoiceNumber(raw) {
  return (raw || '')
    .trim()
    .replace(/\s+/g, '')
    .replace(/[Ss]/g, '5')
    .replace(/[Oo]/g, '0')
    .replace(/[Ii|l]/g, '1')
    .replace(/[Bb]/g, '8')
    .replace(/[Zz]/g, '2')
    .replace(/[Gg]/g, '6');
}

// ─── Duplicate invoice check ──────────────────────────────────────────────────

async function checkDuplicateInvoice(restaurantId, supplier, invoiceNumber) {
  if (!invoiceNumber) return false;

  const normalizedNumber = normalizeInvoiceNumber(invoiceNumber);

  // Saved numbers are the number as printed, so match either form.
  // limit(1) instead of maybeSingle(): with two copies already on file,
  // maybeSingle() errored and the duplicate went unflagged.
  const candidates = [...new Set([String(invoiceNumber).trim(), normalizedNumber])];
  const { data: rows } = await supabase
    .from('invoices')
    .select('id, date, supplier, number')
    .eq('restaurant_id', restaurantId)
    .in('number', candidates)
    .order('created_at', { ascending: false })
    .limit(1);
  const data = rows?.[0];

  if (data) {
    console.warn(`[parse-invoice] Duplicate detected: ${normalizedNumber} (id: ${data.id})`);
    return {
      duplicate:         true,
      existing_id:       data.id,
      existing_date:     data.date,
      existing_supplier: data.supplier,
      existing_number:   data.number,
    };
  }

  return false;
}

// ─── Main handler ─────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders();

  const { restaurant_id: restaurantId, file_path: filePath, file_name: fileNameInput } = req.body || {};

  if (!restaurantId) {
    streamEvent(res, { type: 'error', error: 'restaurant_id is required' });
    return res.end();
  }
  if (!filePath) {
    streamEvent(res, { type: 'error', error: 'file_path is required' });
    return res.end();
  }

  // Scanner photos come from /api/scanner/process, which has already checked
  // the scanner. Every other call must come from the restaurant's owner.
  if (!isInternalCall(req)) {
    const { error: authError } = await import('../../../lib/withRestaurantAuth')
      .then(m => m.verifyRestaurantAccess(req, restaurantId));
    if (authError) {
      streamEvent(res, { type: 'error', error: authError });
      return res.end();
    }
  }

  // Load matching permissions before processing the invoice.
  // Locked restaurants can still parse invoices, but cannot match ingredients.
  let matchingPolicy;

  try {
    matchingPolicy = await getProgressiveInvoiceMatchingPolicy(
      supabase,
      restaurantId
    );
  } catch (error) {
    console.error('[parse-invoice] Matching policy:', error);

    streamEvent(res, {
      type: 'error',
      error: 'Invoice matching controls are unavailable. Please retry.',
    });

    return res.end();
  }

  const matchingEnabled = matchingPolicy.matching_enabled;

  // Paid feature (Mistral OCR plus three Claude calls): the restaurant must be paid up.
  const sub = await import('../../../lib/requireActiveSubscription')
    .then(m => m.requireActiveSubscription(supabase, restaurantId));
  if (sub.error) {
    streamEvent(res, { type: 'error', error: sub.error });
    return res.end();
  }

  const fileName = fileNameInput || 'invoice';
  const ext = path.extname(fileName).toLowerCase();
  const isPDF = ext === '.pdf';

  const mimeType = isPDF ? 'application/pdf'
    : ext === '.png' ? 'image/png'
    : ext === '.webp' ? 'image/webp'
    : 'image/jpeg';

  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
  if (!allowed.includes(mimeType)) {
    streamEvent(res, { type: 'error', error: 'Unsupported file type. Upload JPG, PNG, WEBP, or PDF.' });
    return res.end();
  }

  try {
    streamStatus(res, `Downloading ${fileName}...`, null);
    // Only this restaurant's own folder in the private invoices bucket,
    // read with the service role. No URL is fetched, so no request forgery.
    if (!filePath.startsWith(`${restaurantId}/`) || filePath.includes('..')) {
      streamEvent(res, { type: 'error', error: 'That file is not from this restaurant\'s uploads.' });
      return res.end();
    }
    const { data: fileBlob, error: dlError } = await supabase.storage.from('invoices').download(filePath);
    if (dlError || !fileBlob) {
      streamEvent(res, { type: 'error', error: `Could not download the uploaded file (${dlError?.message || 'not found'}).` });
      return res.end();
    }
    const fileBuffer = Buffer.from(await fileBlob.arrayBuffer());

    // SHA-256 fingerprint of the actual uploaded document.
    // Generated from server-downloaded file bytes.
    const documentFingerprint = createHash('sha256')
      .update(fileBuffer)
      .digest('hex');

    // ── Pass 1: Mistral OCR ───────────────────────────────────────────────────
    streamStatus(res, `Reading ${fileName}...`, 'Extracting text with Mistral OCR');

    const t0 = Date.now();
    const ocrText = await callMistralOCR(fileBuffer, mimeType);
    console.log(`[parse-invoice] Mistral OCR done in ${Date.now() - t0}ms`);

    if (!ocrText || ocrText.trim().length < 20) {
      streamEvent(res, { type: 'error', error: 'Could not read invoice. Try a clearer photo.' });
      return res.end();
    }

    streamStatus(res, 'OCR complete', 'Parsing line items...');

    // ── Pass 2: Claude parsing ────────────────────────────────────────────────
    const t1 = Date.now();
    const extracted = await parseWithClaude(ocrText, restaurantId, res);
    console.log(`[parse-invoice] Pass 2 done in ${Date.now() - t1}ms`);

    if (!extracted) {
      streamEvent(res, { type: 'error', error: 'Could not parse invoice structure. Try a clearer image.' });
      return res.end();
    }

    const supplier = extracted.supplier || 'Unknown Supplier';

    // Validate structured AI extraction against the original
    // invoice document before matching or cost calculations.
    //
    // Unsupported and ambiguous source formats retain their
    // original extraction and existing verification safeguards.
    const allRaw = validateInvoiceAgainstSource(
      extracted.line_items || [],
      ocrText
    );

    // Finding #020: Observe the new evidence verifier
    // without changing production pricing decisions.
    //
    // Results are diagnostic only. They cannot create
    // signed proofs, approve prices, or modify invoices.
    if (
      process.env.INVOICE_EVIDENCE_SHADOW_ENABLED === 'true'
    ) {
      try {
        const claims = validateInvoiceEvidenceClaims(
          extracted.line_items || [],
          ocrText
        );

        const reasons = {};

        for (const claim of claims) {
          if (claim.chargeVerified) continue;

          const reason = claim.reason || 'unknown';

          reasons[reason] = (reasons[reason] || 0) + 1;
        }

        console.info('[invoice-evidence-shadow]', {
          restaurantId,
          invoiceNumber: extracted.invoice_number,
          totalItems: claims.length,
          chargeVerified: claims.filter(
            claim => claim.chargeVerified
          ).length,
          packageVerified: claims.filter(
            claim => claim.packageVerified
          ).length,
          rejectionReasons: reasons,
          packageDiagnostics: claims.map((claim, index) => ({
            line: index + 1,
            chargeVerified: claim.chargeVerified,
            packageVerified: claim.packageVerified,
            reason: claim.reason,
            extractedPackage:
              extracted.line_items?.[index]?.pack_size_raw ?? null,
            extractedPack:
              extracted.line_items?.[index]?.pack ?? null,
            extractedSize:
              extracted.line_items?.[index]?.size ?? null,
            extractedUnit:
              extracted.line_items?.[index]?.size_unit ?? null,
            sourcePackage:
              extracted.line_items?.[index]?.source_evidence
                ?.package_text ?? null,
          })),

          authoritative: false,
        });

        // Version 2 diagnostic signing.
        // Use only server-downloaded document bytes,
        // the original OCR, and independently verified
        // catch-weight claims.
        //
        // Proofs are created and verified in memory.
        // They are never returned, persisted, or used
        // to authorize ingredient pricing.
        const diagnosticSecret =
          process.env.INVOICE_SOURCE_PROOF_SECRET;

        const diagnosticInvoiceNumber =
          extracted.invoice_number != null
            ? String(extracted.invoice_number).trim()
            : '';

        const diagnostic = {
          eligible: 0,
          signed: 0,
          verified: 0,
          rejected: 0,
          signingConfigured: Boolean(
            diagnosticSecret &&
            diagnosticSecret.length >= 32
          ),
        };

        if (
          diagnostic.signingConfigured &&
          diagnosticInvoiceNumber
        ) {
          const diagnosticInvoiceItems =
            (extracted.line_items || []).map(
              (lineItem, index) => ({
                ...lineItem,
                _id: `item_${index}`,
              })
            );

          for (
            let index = 0;
            index < claims.length;
            index++
          ) {
            const original = extracted.line_items[index];
            const claim = claims[index];

            if (
              original?.catch_weight !== true ||
              !claim?.chargeVerified ||
              claim.verifiedValues?.weight_unit !== 'lb'
            ) {
              continue;
            }

            diagnostic.eligible++;

            const itemKey = `item_${index}`;

            const diagnosticItem =
              diagnosticInvoiceItems[index];

            try {
              const proof = createInvoiceEvidenceProofV2({
                restaurantId,
                invoiceNumber: diagnosticInvoiceNumber,
                documentFingerprint,
                itemKey,
                item: diagnosticItem,
                invoiceItems: diagnosticInvoiceItems,
                ocrText,
                secret: diagnosticSecret,
              });

              diagnostic.signed++;

              const verification = verifyInvoiceSourceProof({
                proof,
                restaurantId,
                invoiceNumber: diagnosticInvoiceNumber,
                documentFingerprint,
                itemKey,
                item: diagnosticItem,
                secret: diagnosticSecret,
              });

              if (verification.valid) {
                diagnostic.verified++;
              } else {
                diagnostic.rejected++;
              }
            } catch (error) {
              diagnostic.rejected++;
            }
          }
        }

        console.info('[invoice-evidence-v2-shadow]', {
          restaurantId,
          invoiceNumber: diagnosticInvoiceNumber,
          ...diagnostic,
          authoritative: false,
        });
      } catch (error) {

        console.error(
          '[invoice-evidence-shadow] Diagnostic failed:',
          error.message
        );
      }
    }

    const foodCount    = allRaw.filter(i => i.is_food).length;
    const nonFoodCount = allRaw.filter(i => !i.is_food).length;

    streamStatus(res,
      `Found ${foodCount} food and drink item${foodCount !== 1 ? 's' : ''} from ${supplier}`,
      nonFoodCount > 0 ? `Plus ${nonFoodCount} non-food items filtered out` : 'Checking for duplicates...'
    );

    // ── Duplicate check ───────────────────────────────────────────────────────
    const duplicateCheck = await checkDuplicateInvoice(
      restaurantId, extracted.supplier, extracted.invoice_number
    );

    if (duplicateCheck) {
      streamStatus(res,
        `Invoice #${duplicateCheck.existing_number} already on file`,
        'Will prompt to merge or create new'
      );
    }

    const allRestaurantIngredients =
      await loadRestaurantIngredients(restaurantId);

    const restaurantIngredients =
      matchingPolicy.mode === 'strict'
        ? allRestaurantIngredients.filter(ingredient =>
            matchingPolicy.eligibleIngredientIds.has(ingredient.id)
          )
        : allRestaurantIngredients;

    const readableItems = allRaw.filter(item => {
      const hasPrice = item.invoice_price != null;
      const hasPack  = item.pack != null;
      const hasName  = item.item_name_raw &&
        !item.item_name_raw.toLowerCase().includes('not legible');
      return hasPrice || hasPack || hasName;
    });

    const foodItems    = readableItems.filter(i => i.is_food);
    const nonFoodItems = readableItems.filter(i => !i.is_food);

    // Nothing a guest eats or drinks: say so instead of saving an empty invoice.
    if (!foodItems.length) {
      streamEvent(res, {
        type: 'error',
        error: nonFoodItems.length
          ? `No food or drink lines on this invoice from ${supplier} (${nonFoodItems.length} non-food line${nonFoodItems.length !== 1 ? 's' : ''} like paper goods or supplies). Nothing was saved.`
          : `No line items could be read on this invoice from ${supplier}. Try a clearer photo.`,
      });
      return res.end();
    }

    // ── Pass 3: Controlled ingredient matching ───────────────────────────────
    // Historical invoice links are not treated as approved future mappings.
    // Locked restaurants receive no ingredient matches or candidates.

    let matchResults;

    if (!matchingEnabled) {
      streamStatus(
        res,
        'Invoice items extracted',
        'Waiting for confirmed recipes before ingredient matching'
      );

      matchResults = foodItems.map(() => ({
        status: 'new',
        matches: [],
      }));
    } else if (matchingPolicy.mode === 'strict') {
      streamStatus(
        res,
        'Checking confirmed recipe ingredients...',
        `Strict matching against ${restaurantIngredients.length} verified ingredients`
      );

      matchResults = foodItems.map(item =>
        findStrictDirectMatch(
          item.item_name_normalized || item.item_name_raw,
          restaurantIngredients
        )
      );
    } else {
      streamStatus(
        res,
        'Matching to your ingredient library...',
        `Checking ${foodItems.length} items against ${restaurantIngredients.length} ingredients`
      );

      // Historical invoice links are not automatically trusted.
      const remembered = new Map();

      const globalIngredients = foodItems.length
        ? await loadGlobalIngredients()
        : [];

      const aiResults = foodItems.length
        ? await matchWithClaude(
            foodItems,
            restaurantIngredients,
            restaurantId,
            globalIngredients
          )
        : [];

      matchResults = resolveInvoiceIngredientMatches(
        foodItems,
        restaurantIngredients,
        remembered,
        aiResults
      );
    }

        // Apply verified administrator decisions after ordinary
    // matching, without bypassing recipe eligibility.
    if (matchingEnabled) {
      const decisions = await loadInvoiceMatchDecisions(
        supabase,
        restaurantId,
        supplier
      );

      matchResults = matchResults.map((match, index) => {
        const item = foodItems[index];

        return applyInvoiceMatchDecisions({
          description: item.item_name_raw || item.item_name_normalized,
          identityDescription: item.item_name_normalized || item.item_name_raw,
          invoiceUnit:
            item.size_unit ||
            item.standard_unit ||
            item.quantity_unit ||
            null,
          ingredients: restaurantIngredients,
          match,
          decisions,
        });
      });
    }

    const sanityFlags    = await sanityCheckCosts(foodItems, restaurantId);
    const flaggedIndexes = new Set(sanityFlags.map(f => f.index));
    const sanityReasonMap = Object.fromEntries(sanityFlags.map(f => [f.index, f.reason]));

    let autoCount = 0, newCount = 0, ambiguousCount = 0;
    const lineItemsWithMatches = [];

    for (let idx = 0; idx < foodItems.length; idx++) {
      const item = foodItems[idx];
      const matchResult = matchResults[idx] || { status: 'new', matches: [] };

      const needsCostInput  = !item.invoice_price && !item.catch_weight;
      const isSanityFlagged = flaggedIndexes.has(idx);
      const needsReview     = needsCostInput
        || item.confidence === 'low'
        || isSanityFlagged
        || matchResult.status === 'ambiguous'
        || matchResult.status === 'new';

      const skipNumberReview = item.confidence === 'high'
        || (item.confidence === 'medium' && !needsCostInput);

      lineItemsWithMatches.push({
        _id: `item_${idx}`,
        ...item,
        match_status:             matchResult.status,
        match_candidates:         matchResult.matches,
        selected_ingredient_id:   matchResult.status === 'auto' ? matchResult.matches[0]?.id   : null,
        selected_ingredient_name: matchResult.status === 'auto' ? matchResult.matches[0]?.name : null,
        ...(matchResult.canonical ? { confirmed_name: matchResult.canonical } : {}),
        sanity_flagged:           isSanityFlagged,
        sanity_reason:            sanityReasonMap[idx] || null,
        needs_cost_input:         needsCostInput,
        needs_review:             needsReview,
        skip_number_review:       skipNumberReview,
      });

      if (matchResult.status === 'auto') {
        autoCount++;
        if (autoCount <= 3 || autoCount % 5 === 0) {
          streamStatus(res,
            `Matched: ${item.item_name_normalized || item.item_name_raw}`,
            `→ ${matchResult.matches[0]?.name} in your library`
          );
        }
      } else if (matchResult.status === 'new') {
        newCount++;
        if (newCount <= 2) {
          streamStatus(
            res,
            `Unmatched invoice item: ${item.item_name_normalized || item.item_name_raw}`,
            'Will remain unlinked until matched to an existing recipe ingredient'
          );
        }
      } else {
        ambiguousCount++;
      }
    }

    const reviewNeeded = lineItemsWithMatches.filter(i => i.needs_review).length;
    streamStatus(res,
      reviewNeeded > 0
        ? `${reviewNeeded} item${reviewNeeded !== 1 ? 's' : ''} need your review`
        : 'All items matched — ready to confirm',
      `${autoCount} auto-matched · ${newCount} new · ${ambiguousCount} ambiguous`
    );

    const lowConfCount = lineItemsWithMatches.filter(i => i.confidence === 'low').length;
    const noCostCount  = lineItemsWithMatches.filter(i => i.needs_cost_input).length;

    // Finding #020: Authenticate source-validated pricing.
    //
    // Only items validated against the server's original
    // OCR result are eligible for signed evidence.
    //
    // Proof generation is disabled until the server-only
    // signing secret is configured.
    //
    // This does not approve prices or change costing.

    const sourceProofSecret =
      process.env.INVOICE_SOURCE_PROOF_SECRET;

    const invoiceProofNumber =
      extracted.invoice_number != null
        ? String(extracted.invoice_number).trim()
        : '';

    let sourceProofCount = 0;

    if (
      sourceProofSecret &&
      sourceProofSecret.length >= 32 &&
      invoiceProofNumber
    ) {
      for (const item of lineItemsWithMatches) {
        if (
          item.source_validation_status !==
          'source_table_consistent'
        ) {
          continue;
        }

        try {
          item.invoice_source_proof =
            createInvoiceSourceProof({
              restaurantId,
              invoiceNumber: invoiceProofNumber,
              documentFingerprint,
              itemKey: item._id,
              item,
              secret: sourceProofSecret,
            });

          sourceProofCount++;
        } catch (error) {
          console.error(
            '[invoice-source-proof] Signing failed:',
            error.message
          );
        }
      }
    }



    // Step 6G.5: V2 proof delivery.
    //
    // Disabled by default. Proof delivery does not
    // authorize evidence persistence or repricing.

    const v2DeliveryEnabled =
      process.env.INVOICE_V2_PROOF_DELIVERY_ENABLED === 'true';

    let v2Delivery = {
      eligible: 0,
      signed: 0,
      rejected: 0,
    };

    if (
      v2DeliveryEnabled &&
      sourceProofSecret &&
      sourceProofSecret.length >= 32 &&
      invoiceProofNumber
    ) {
      try {
        v2Delivery = deliverInvoiceV2Proofs({
          allRaw,
          foodItems,
          lineItemsWithMatches,
          ocrText,
          restaurantId,
          invoiceNumber: invoiceProofNumber,
          documentFingerprint,
          secret: sourceProofSecret,
        });
      } catch (error) {
        // Collection failures cannot leave behind
        // partially delivered V2 proofs.
        for (const item of lineItemsWithMatches) {
          if (item.catch_weight === true) {
            delete item.invoice_source_proof;
          }
        }

        v2Delivery.signed = 0;

        console.error(
          '[invoice-v2-proof-delivery] Collection failed:',
          error.message
        );
      }
    }

    console.info('[invoice-v2-proof-delivery]', {
      restaurantId,
      invoiceNumber: invoiceProofNumber,
      enabled: v2DeliveryEnabled,
      ...v2Delivery,
      authoritative: false,
    });

    console.info('[invoice-source-proof]', {
      restaurantId,
      invoiceNumber: invoiceProofNumber,
      eligibleSourceItems: lineItemsWithMatches.filter(
        item =>
          item.source_validation_status ===
          'source_table_consistent'
      ).length,
      signedItems: sourceProofCount,
      signingConfigured:
        Boolean(
          sourceProofSecret &&
          sourceProofSecret.length >= 32
        ),
    });

    streamEvent(res, {
      type: 'result',
      data: {
        success:   true,
        file_url:  filePath || null,
        ocr_text:  ocrText || null,
        duplicate: duplicateCheck || false,
        invoice: {
          supplier:       extracted.supplier,
          // Saved as printed. The normalized form is only for the duplicate check.
          invoice_number: extracted.invoice_number ? String(extracted.invoice_number).trim() : null,
          invoice_date:   extracted.invoice_date,
          delivery_date:
            extracted.delivery_date_status === 'explicit'
              ? extracted.delivery_date ?? null
              : extracted.delivery_date_status === 'not_printed'
                ? extracted.invoice_date ?? null
                : null,
          delivery_date_status:
            extracted.delivery_date_status ?? 'unreadable',
          total_amount:   extracted.total_amount,
          tax_amount:     extracted.tax_amount ?? null,
          fees_amount:    extracted.fees_amount ?? null,
          non_food_total: Math.round(nonFoodItems.reduce((s, i) => s + (Number(i.line_total) || 0), 0) * 100) / 100,
          format_notes:   extracted.format_notes || null,
          columns:        extracted.columns || [],
          confidence:     extracted.confidence || {},
        },
        line_items:     lineItemsWithMatches,
        non_food_items: nonFoodItems,
        summary: {
          total_items:           readableItems.length,
          food_items:            foodItems.length,
          non_food_items:        nonFoodItems.length,
          auto_matched:          autoCount,
          needs_review:          ambiguousCount + newCount,
          low_confidence_cost:   lowConfCount,
          needs_cost_input:      noCostCount,
          requires_confirmation: ambiguousCount > 0 || newCount > 0 || lowConfCount > 0 || noCostCount > 0,
        },
      },
    });

    res.end();

  } catch (err) {
    console.error('[parse-invoice] Error:', err);
    await sendCronAlert('Invoice upload', `An invoice could not be read for restaurant ${restaurantId}.`, [err.message || 'Unknown error']);
    streamEvent(res, { type: 'error', error: err.message || 'Failed to parse invoice' });
    res.end();
  }
}