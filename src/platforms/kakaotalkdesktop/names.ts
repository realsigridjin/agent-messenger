import { KakaoDesktopError } from './types'

/** Text in NFC with runs of whitespace as one space and none at either end. */
export const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim()

/**
 * Exact match after Unicode and whitespace normalization: `Design` never matches
 * `Design Archive`, `a b` never matches `ab`, and an empty name matches nothing.
 */
export function sameChat(target: string, seen: string): boolean {
  return norm(target) !== '' && norm(target) === norm(seen)
}

/** "길동님", "길동 씨" -> "길동". A name that is only an honorific has nothing left. */
export function withoutHonorific(name: string): string {
  return norm(name).replace(/\s*(님|씨)$/u, '')
}

/**
 * The chat or friend a name refers to, among the names a search for `withoutHonorific(requested)`
 * showed (KakaoTalk's search matches parts of names, so that search shows every candidate). People
 * call friends with an honorific or by their given name, which no saved name equals and which the
 * search does not find as written ("길동님" in "홍길동"). In order: a name equal to the request, a
 * name equal to it without the honorific, and a name containing that, but only when exactly one
 * does. Several such names are `ambiguous` and listed exactly as shown, never picked among.
 */
export function resolveName(requested: string, shown: readonly string[], what: string): string {
  const query = withoutHonorific(requested)
  const names = shown.map(norm).filter((n, i, all) => n !== '' && all.indexOf(n) === i)
  const exact = names.find((n) => sameChat(n, requested)) ?? names.find((n) => sameChat(n, query))
  if (exact !== undefined) return exact
  const partial = query === '' ? [] : names.filter((n) => n.includes(query))
  if (partial.length === 1) return partial[0]!
  if (partial.length === 0) {
    throw new KakaoDesktopError(
      `No ${what} is named "${requested}"${query !== norm(requested) && query !== '' ? `, "${query}" or anything containing "${query}"` : ' or anything containing it'}.`,
      'not_found',
      { suggestion: 'Check the name as KakaoTalk shows it, for example with chat list --query.' },
    )
  }
  throw new KakaoDesktopError(
    `"${requested}" could be any of ${partial.length} ${what} names: ${partial.map((n) => `"${n}"`).join(', ')}.`,
    'ambiguous',
    { suggestion: 'Ask which one is meant and use that exact name.', candidates: partial },
  )
}
