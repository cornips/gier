import { describe, expect, it } from 'vitest';
import { extractOffer, isOtherCountry, matchesSkipPart, urlCountry, vatEvidence } from '../src';

describe('country versions of a shop', () => {
  it('reads the country from a locale segment in either order', () => {
    expect(urlCountry('https://www.bechtle.com/de-en/shop/synology-10gb--4652486--p')).toBe('DE');
    expect(urlCountry('https://www.bechtle.com/nl-en/shop/synology-10gb--4652486--p')).toBe('NL');
    expect(urlCountry('https://shop.example/en-de/p/1')).toBe('DE');
    expect(urlCountry('https://shop.example/nl-be/p/1')).toBe('BE');
    expect(urlCountry('https://shop.example/fr_be/p/1')).toBe('BE');
    expect(urlCountry('https://shop.example/en-gb/p/1')).toBe('UK');
  });

  it('ignores paths that are no locale or only a language', () => {
    expect(urlCountry('https://www.coolblue.nl/product/123/synology.html')).toBeNull();
    expect(urlCountry('https://shop.example/de/p/1')).toBeNull();
    expect(urlCountry('https://shop.example/ab-cd/p/1')).toBeNull();
    expect(urlCountry('https://shop.example/p/de-en-adapter')).toBeNull();
    expect(urlCountry('not a url')).toBeNull();
  });

  it('only skips versions for another country than the one Gier shops in', () => {
    const de = 'https://www.bechtle.com/de-en/shop/x--p';
    expect(isOtherCountry(de, 'NL')).toBe(true);
    expect(isOtherCountry(de, 'de')).toBe(false);
    expect(isOtherCountry('https://www.bechtle.com/nl-en/shop/x--p', 'NL')).toBe(false);
    expect(isOtherCountry('https://www.coolblue.nl/product/1', 'NL')).toBe(false);
  });

  it('matches URL parts the user skips for a store', () => {
    expect(matchesSkipPart('https://shop.example/DE/p/1', ['/de/'])).toBe('/de/');
    expect(matchesSkipPart('https://shop.example/p/1?country=de', ['country=de'])).toBe(
      'country=de',
    );
    expect(matchesSkipPart('https://shop.example/nl/p/1', ['/de/'])).toBeNull();
    expect(matchesSkipPart('https://shop.example/nl/p/1', undefined)).toBeNull();
  });
});

describe('prices without VAT', () => {
  it('trusts structured data on VAT', () => {
    expect(vatEvidence(11700, false, '')).toBe('excl');
    expect(vatEvidence(11700, true, 'Prijs excl. btw')).toBe('incl');
  });

  it('recognises "excl. btw" with the incl. price beside it', () => {
    expect(vatEvidence(11700, null, '€ 117,00 excl. btw € 141,57 incl. btw')).toBe('excl');
    expect(vatEvidence(11700, null, 'Price € 117.00 excl. VAT (€ 141.57 incl. VAT)')).toBe('excl');
  });

  it('keeps an incl. price that has the excl. price beside it', () => {
    expect(vatEvidence(14157, null, '€ 141,57 incl. btw · € 117,00 excl. btw')).toBe('incl');
  });

  it('only flags a vague mention, and ignores pages that say nothing', () => {
    expect(vatEvidence(11700, null, 'Alle prijzen zijn exclusief btw. € 117,00')).toBe('suspect');
    expect(vatEvidence(11700, null, 'Zakelijk? Bekijk prijzen excl. btw. Prijzen incl. btw')).toBe(
      null,
    );
    expect(vatEvidence(11700, null, '€ 117,00 · Op voorraad')).toBeNull();
  });

  it('reads valueAddedTaxIncluded from JSON-LD', () => {
    const page = (offer: object) =>
      `<script type="application/ld+json">${JSON.stringify({
        '@type': 'Product',
        name: 'Synology E10G22-T1-Mini',
        offers: { '@type': 'Offer', priceCurrency: 'EUR', ...offer },
      })}</script>`;
    const u = 'https://www.dustin.nl/p/1';
    expect(
      extractOffer(page({ price: '117.00', valueAddedTaxIncluded: false }), u).vatIncluded,
    ).toBe(false);
    expect(
      extractOffer(
        page({
          priceSpecification: {
            '@type': 'UnitPriceSpecification',
            price: '117.00',
            valueAddedTaxIncluded: 'false',
          },
        }),
        u,
      ).vatIncluded,
    ).toBe(false);
    expect(extractOffer(page({ price: '141.57' }), u).vatIncluded).toBeNull();
  });
});
