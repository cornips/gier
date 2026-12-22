import { describe, expect, it } from 'vitest';
import { extractOffer, isThisPage, matchCandidate, urlCountry, type Fingerprint } from '../src';

const variant = (id: string, slug: string, name: string, price: string, gtin: string) => ({
  '@type': 'Product',
  '@id': `https://www.bol.com/#${id}`,
  productID: id,
  name,
  url: `https://www.bol.com/nl/nl/p/${slug}/${id}/`,
  gtin13: gtin,
  image: { '@type': 'ImageObject', url: `https://media.s-bol.com/${id}.jpg` },
  brand: { '@type': 'Brand', name: 'Dove Men+Care' },
  offers: { '@type': 'Offer', price, priceCurrency: 'EUR', availability: 'InStock' },
});
const page = (group: object, h1 = '') =>
  `<script type="application/ld+json">${JSON.stringify({ '@type': 'ProductGroup', ...group })}</script><h1>${h1}</h1>`;

/** As bol serves it (December 2026): the group has a "from" price, and is named after any version. */
const cleanComfort = {
  name: 'Dove Men+Care Clean Comfort',
  offers: { '@type': 'AggregateOffer', lowPrice: '13.99', highPrice: '48.95', offerCount: '3' },
  hasVariant: [
    variant('9300000137710696', 'dove-6-x-150-ml', 'Dove Clean Comfort - 6 x 150 ml', '16.39', '1'),
    variant(
      '9300000228439434',
      'dove-150ml-12-stuks',
      'Dove Clean Comfort 150ML - 12 Stuks',
      '48.95',
      '8721154663584',
    ),
    variant('9300000450701953', 'dove-2-x-150-ml', 'Dove Clean Comfort - 2 x 150 ml', '13.99', '3'),
  ],
};
const TWELVE = 'https://www.bol.com/nl/nl/p/dove-150ml-12-stuks/9300000228439434/';

describe('pages with several versions of a product', () => {
  it("takes the price of the page's own version, not the group's from-price", () => {
    const o = extractOffer(page(cleanComfort), TWELVE);
    expect(o).toMatchObject({
      name: 'Dove Clean Comfort 150ML - 12 Stuks',
      priceCents: 4895,
      gtin: '8721154663584',
      image: 'https://media.s-bol.com/9300000228439434.jpg',
      group: { name: 'Dove Men+Care Clean Comfort', ownCents: 4895, lowCents: 1399 },
    });
    expect(o.group!.variants.map((v) => v.priceCents)).toEqual([1639, 1399]);
  });

  it('recognises the version by its number when the words in the address changed', () => {
    const url = 'https://www.bol.com/nl/nl/p/old-name/9300000137710696/?bltgh=abc';
    expect(extractOffer(page(cleanComfort), url).priceCents).toBe(1639);
  });

  it('tells versions with ?variant= apart, and falls back to the first one in stock', () => {
    const v = (id: number, price: string, availability: string) => ({
      '@type': 'Product',
      name: `Shirt ${id}`,
      url: `https://shop.test/p/shirt?variant=${id}`,
      offers: { '@type': 'Offer', price, priceCurrency: 'EUR', availability },
    });
    const html = page({
      name: 'Shirt',
      hasVariant: [v(1, '10', 'OutOfStock'), v(2, '30', 'InStock'), v(3, '20', 'InStock')],
    });
    expect(extractOffer(html, 'https://shop.test/p/shirt?variant=3').priceCents).toBe(2000);
    expect(extractOffer(html, 'https://shop.test/p/shirt').priceCents).toBe(3000);
  });

  it('uses the heading when the address does not tell', () => {
    const html = page(cleanComfort, 'Dove Clean Comfort - 6 x 150 ml');
    expect(extractOffer(html, 'https://www.bol.com/nl/nl/p/dove/').priceCents).toBe(1639);
  });

  it('keeps reading a group without versions as before', () => {
    const html = page({ name: 'X', offers: { '@type': 'AggregateOffer', lowPrice: '5.00' } });
    expect(extractOffer(html, 'https://shop.test/x').priceCents).toBe(500);
  });

  it('does not mistake a short number in the address for a product number', () => {
    expect(isThisPage({ url: null, ids: ['12'] }, 'https://shop.test/p/12/')).toBe(false);
  });
});

describe('varieties within a line', () => {
  const fp: Fingerprint = {
    title: 'Dove Men+Care Extra Fresh Deodorant Spray',
    brand: 'Dove',
    line: 'Men+Care',
    variety: 'Extra Fresh',
    quantity: { packCount: 1, amount: 150, unit: 'ml' },
    gtin: '8720181284397',
    locked: ['brand', 'line', 'variety', 'quantity'],
    allowMultipack: true,
    compareUnit: 'piece',
    exclude: [],
  };

  it('doubts another scent of the same line and matches the right one', () => {
    const clean = matchCandidate(fp, { title: 'Dove Men+Care Clean Comfort spray 150 ml' });
    expect(clean).toMatchObject({ verdict: 'doubt', reasons: ['variety_missing'] });
    expect(matchCandidate(fp, { title: 'Dove Men+Care ExtraFresh spray 150 ml' }).verdict).toBe(
      'match',
    );
  });

  it('accepts that a multipack has an EAN of its own, but doubts a single item with another', () => {
    const title = 'Dove Men+Care Extra Fresh deodorant spray';
    expect(
      matchCandidate(fp, { title: `${title} 6 x 150 ml`, gtin: '8720181284687' }),
    ).toMatchObject({ verdict: 'match', quantity: { packCount: 6 } });
    expect(matchCandidate(fp, { title: `${title} 150 ml`, gtin: '8720181284687' }).verdict).toBe(
      'doubt',
    );
  });
});

describe('country in two segments', () => {
  it('reads /be/nl/ as Belgium in either order, and leaves unclear pairs alone', () => {
    expect(urlCountry('https://www.bol.com/be/nl/p/x/1/')).toBe('BE');
    expect(urlCountry('https://www.bol.com/be/fr/p/x/1/')).toBe('BE');
    expect(urlCountry('https://shop.test/nl/be/p/1')).toBe('BE');
    expect(urlCountry('https://www.bol.com/nl/nl/p/x/1/')).toBe('NL');
    expect(urlCountry('https://shop.test/de/en/p/1')).toBe('DE');
    expect(urlCountry('https://shop.test/nl/fr/p/1')).toBeNull();
    expect(urlCountry('https://shop.test/nl/p/1')).toBeNull();
  });
});
