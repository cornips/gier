import type { Cents } from '../money';

/** Standard VAT rate. Gier compares what you pay, so prices without VAT get it added. */
export const STANDARD_VAT_RATE = 0.21;

const EXCL =
  /\b(?:excl(?:usief|\.)?\s*(?:de\s+)?(?:btw|vat|mwst)|ex\.?\s+(?:btw|vat)|exclusive\s+of\s+vat|(?:zzgl|exkl)\.?\s*mwst)/i;
const INCL =
  /\b(?:incl(?:usief|\.)?\s*(?:de\s+)?(?:btw|vat|mwst)|inclusive\s+of\s+vat|including\s+vat|inkl\.?\s*mwst)/i;
const AMOUNT = /(?:€\s*)?(\d{1,3}(?:[.\s]\d{3})*|\d+)[,.](\d{2})(?!\d)/g;

/** Every euro-like amount on a page, in cents. */
function amountsIn(text: string): Set<Cents> {
  const out = new Set<Cents>();
  for (const m of text.matchAll(AMOUNT)) {
    const whole = Number(m[1]!.replace(/[.\s]/g, ''));
    if (Number.isFinite(whole)) out.add(whole * 100 + Number(m[2]));
  }
  return out;
}

const near = (amounts: Set<Cents>, target: Cents) =>
  [-1, 0, 1].some((d) => amounts.has(target + d));

/**
 * What a page says about VAT on the price Gier read:
 * - 'excl': the price is without VAT. Either the structured data says so, or the page mentions
 *   "excl. btw" and also shows the same price with 21% VAT on top (the incl. price beside it).
 * - 'incl': the page shows the price with VAT, or shows the same price without VAT beside it.
 * - 'suspect': the page mentions "excl. btw" but does not show which price is which.
 * - null: nothing to go on; prices in Dutch shops include VAT unless they say otherwise.
 */
export function vatEvidence(
  priceCents: Cents,
  structuredVatIncluded: boolean | null,
  pageText: string,
): 'excl' | 'incl' | 'suspect' | null {
  if (structuredVatIncluded === false) return 'excl';
  if (structuredVatIncluded === true) return 'incl';
  const excl = EXCL.test(pageText);
  if (!excl) return null;
  const amounts = amountsIn(pageText);
  if (near(amounts, Math.round(priceCents * (1 + STANDARD_VAT_RATE)))) return 'excl';
  if (near(amounts, Math.round(priceCents / (1 + STANDARD_VAT_RATE)))) return 'incl';
  return INCL.test(pageText) ? null : 'suspect';
}
