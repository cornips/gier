/**
 * Country versions of one shop under one domain, such as bechtle.com/de-en/… and bechtle.com/nl-en/….
 * A shop that splits its site by country often charges different prices per country and only
 * delivers within it, so Gier keeps to the version for the country it shops in.
 */

/** Two-letter codes that are languages and never a country in a shop path ("de-en": en is language). */
const LANGUAGE_ONLY = new Set(['en', 'ar', 'ja', 'zh', 'ko', 'el', 'he', 'da', 'cs', 'sl', 'et']);

/** Countries a shop path may name. Kept to Europe and the big markets; anything else is ignored. */
const COUNTRIES = new Set([
  'nl', 'be', 'lu', 'de', 'at', 'ch', 'fr', 'it', 'es', 'pt', 'ie', 'uk', 'gb', 'dk', 'se', 'no',
  'fi', 'pl', 'cz', 'sk', 'hu', 'ro', 'bg', 'gr', 'hr', 'si', 'ee', 'lv', 'lt', 'us', 'ca', 'au',
]); // prettier-ignore

/** Countries whose code is not also a language of shops here, so the order of a pair does not matter. */
const COUNTRY_ONLY = new Set([
  'be',
  'lu',
  'at',
  'ch',
  'ie',
  'uk',
  'gb',
  'us',
  'ca',
  'au',
  'cz',
  'gr',
]);

/** "/be/nl/" or "/nl/be/": only when it is certain which of the two is the country. */
function twoSegments(path: string): string | null {
  const m = /^\/([a-z]{2})\/([a-z]{2})(?:\/|$)/.exec(path);
  if (!m) return null;
  const [, a, b] = m as unknown as [string, string, string];
  let country: string | null = null;
  if (a === b || LANGUAGE_ONLY.has(b) || COUNTRY_ONLY.has(a)) country = a;
  else if (LANGUAGE_ONLY.has(a) || COUNTRY_ONLY.has(b)) country = b;
  if (!country || !COUNTRIES.has(country)) return null;
  return (country === 'gb' ? 'uk' : country).toUpperCase();
}

/**
 * The country a shop URL is for, from the locale at the start of its path: "/de-en/", "/nl-nl/",
 * "/en-de/", "/fr_be/", or two segments as bol has ("/be/nl/"). Returns an upper-case code, or null when the path names no country.
 *
 * Only language-country pairs count. A single segment like "/de/" can be a language as well as a
 * country, and a domain ending in .de can be a German shop that delivers here, so neither is used.
 */
export function urlCountry(url: string): string | null {
  let path: string;
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  const m = /^\/([a-z]{2})[-_]([a-z]{2})(?:\/|$)/.exec(path);
  if (!m) return twoSegments(path);
  const [, a, b] = m as unknown as [string, string, string];
  // "de-en" (country-language, as Bechtle does) or "nl-be" / "en-de" (language-country, the usual way).
  const country = LANGUAGE_ONLY.has(b) ? a : b;
  if (!COUNTRIES.has(country)) return null;
  return (country === 'gb' ? 'uk' : country).toUpperCase();
}

/** True when the URL is a shop's version for another country than the one Gier shops in. */
export function isOtherCountry(url: string, country: string): boolean {
  const c = urlCountry(url);
  const home = country.toUpperCase() === 'GB' ? 'UK' : country.toUpperCase();
  return c != null && c !== home;
}

/**
 * Parts of a URL the user told Gier to skip for one store, e.g. "/de-en/" or "?country=de".
 * Case-insensitive; matched anywhere in the URL after the domain.
 */
export function matchesSkipPart(url: string, parts: readonly string[] | undefined): string | null {
  if (!parts?.length) return null;
  let rest: string;
  try {
    const u = new URL(url);
    rest = `${u.pathname}${u.search}`.toLowerCase();
  } catch {
    return null;
  }
  return parts.find((p) => p.trim() && rest.includes(p.trim().toLowerCase())) ?? null;
}
