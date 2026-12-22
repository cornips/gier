import { and, eq } from 'drizzle-orm';
import {
  matchCandidate,
  offerQuantity,
  unitPrice,
  type ExtractedOffer,
  type Fingerprint,
} from '@gier/core';
import { listings, pricePoints, type Listing } from '@gier/db';
import type { Ctx } from '../context';

/** Pack size of an offer, from its name, heading, address and size field. */
export const packCountOf = (offer: ExtractedOffer) =>
  offerQuantity({ title: offer.name ?? '', size: offer.size, altTitles: offer.titles }).packCount;

/**
 * Brings a listing in line with its page before a new price is stored, so prices per item are right:
 * the pack size, and the version the listing is about. Until December 2026 Gier took the "from" price
 * of a page with several versions (a 2-pack's price for a 12-pack). Such a listing still has the group's
 * name as its title; the prices read for it belong to another version and are removed. Prices a user
 * typed in stay.
 */
export function alignListing(ctx: Ctx, listing: Listing, offer: ExtractedOffer): Listing {
  const patch: Partial<Pick<Listing, 'packCount' | 'title'>> = {};
  const packCount = packCountOf(offer);
  if (packCount !== listing.packCount) patch.packCount = packCount;
  const group = offer.group;
  const misread = Boolean(
    group?.name && offer.name && group.name !== offer.name && listing.title === group.name,
  );
  if (misread) patch.title = offer.name;
  if (!Object.keys(patch).length) return listing;
  ctx.db.transaction((tx) => {
    tx.update(listings).set(patch).where(eq(listings.id, listing.id)).run();
    if (misread && group!.lowCents !== null && group!.lowCents !== group!.ownCents)
      tx.delete(pricePoints)
        .where(and(eq(pricePoints.listingId, listing.id), eq(pricePoints.source, 'read')))
        .run();
  });
  return { ...listing, ...patch };
}

/** Other versions looked at per page: the cheapest ones that can beat the page itself. */
const MAX_PER_PAGE = 2;

/**
 * Pages of other versions worth reading: the same product in another pack, cheaper per item than the
 * version the search found. Only their addresses; the price comes from their own page.
 */
export function cheaperVersions(fp: Fingerprint, offer: ExtractedOffer): string[] {
  const group = offer.group;
  if (!group?.variants.length) return [];
  const perItem = (cents: number, title: string, url: string, gtin: string | null) => {
    const match = matchCandidate(fp, {
      title,
      altTitles: [new URL(url).pathname.replace(/[-_/]+/g, ' ')],
      brand: offer.brand,
      gtin,
    });
    return match.verdict === 'reject'
      ? null
      : unitPrice(
          cents,
          {
            ...match.quantity,
            amount: fp.quantity?.amount ?? match.quantity.amount,
            unit: fp.quantity?.unit ?? match.quantity.unit,
          },
          fp.compareUnit,
        );
  };
  const own = perItem(group.ownCents, offer.name ?? '', offer.url, offer.gtin) ?? Infinity;
  return group.variants
    .filter((v) => v.inStock)
    .map((v) => ({ url: v.url, unit: perItem(v.priceCents, v.name ?? '', v.url, v.gtin) }))
    .filter((v): v is { url: string; unit: number } => v.unit !== null && v.unit < own)
    .sort((a, b) => a.unit - b.unit)
    .slice(0, MAX_PER_PAGE)
    .map((v) => v.url);
}
