import type { Cents } from '../money';

/**
 * Pages that describe several versions of a product at once (schema.org ProductGroup with hasVariant),
 * as bol does: the 2-pack, 6-pack and 12-pack each have their own page and price, but every one of
 * those pages lists them all, plus a "from" price for the group. Only the version the page is about
 * counts; the others are separate offers with their own page.
 */

/** Another version listed on the page, with its own page. */
export interface OfferVariant {
  url: string;
  name: string | null;
  brand: string | null;
  gtin: string | null;
  priceCents: Cents;
  inStock: boolean;
}

export interface OfferGroup {
  /** The group's name, which can be that of another version than the page is about. */
  name: string | null;
  /** The price of this page's own version, as shown (before VAT is added). */
  ownCents: Cents;
  /** The group's "from" price: the cheapest version, whatever its size. */
  lowCents: Cents | null;
  /** The other versions that have a page of their own. */
  variants: OfferVariant[];
}

export interface VariantKeys {
  url: string | null;
  /** Product numbers the shop uses for this version (productID, sku, the end of @id). */
  ids: string[];
}

const parse = (href: string, base: string) => {
  try {
    return new URL(href, base);
  } catch {
    return null;
  }
};
const pathOf = (u: URL) => {
  let path = u.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep it encoded */
  }
  return path.toLowerCase().replace(/\/+$/, '');
};
const hostOf = (u: URL) => u.hostname.replace(/^www\./, '');

/** Whether a version is the one this page is about: by its address, or its number in the address. */
export function isThisPage(keys: VariantKeys, pageUrl: string): boolean {
  const page = parse(pageUrl, pageUrl);
  if (!page) return false;
  const own = keys.url ? parse(keys.url, pageUrl) : null;
  if (own && hostOf(own) === hostOf(page) && pathOf(own) === pathOf(page)) {
    // "?variant=123" tells versions apart: the page must ask for the same one.
    if ([...own.searchParams].every(([k, v]) => page.searchParams.get(k) === v)) return true;
  }
  const inAddress = new Set([...pathOf(page).split('/'), ...page.searchParams.values()]);
  return keys.ids.some((id) => id.length >= 5 && inAddress.has(id.toLowerCase()));
}
