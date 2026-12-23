/** Syllable-aligned pinyin matching for draft Session titles. */
import { pinyin } from 'pinyin-pro'

/** Consecutive Han characters whose readings depend on one another. */
const HAN_RUN = /[\p{Unified_Ideograph}〇]+/gu

export interface PinyinMatch {
  readonly kind: 'full' | 'initials'
  readonly prefix: boolean
}

/** The readings of one label, separated wherever the original text breaks a run. */
export type PinyinKey = readonly {
  readonly prefix: boolean
  readonly full: string
  readonly starts: readonly number[]
  readonly initials: string
}[]

/**
 * Choose one contextual reading per character, keeping unknown characters as separators.
 * @param label - original label text.
 * @returns reusable readings, or undefined when no Han run has a reading.
 */
export function prepareLabelPinyin(label: string): PinyinKey | undefined {
  const runs: {
    readonly prefix: boolean
    readonly full: string
    readonly starts: readonly number[]
    readonly initials: string
  }[] = []
  for (const match of label.matchAll(HAN_RUN)) {
    const text = match[0]
    if (text === undefined) continue
    const syllables = pinyin(text, { type: 'array', toneType: 'none', v: true })
    const starts: number[] = []
    let full = ''
    let initials = ''
    for (const syllable of syllables) {
      starts.push(full.length)
      // The dictionary returns an unrecognized character unchanged. Never skip it.
      const reading = /^[a-z]+$/.test(syllable) ? syllable : ' '
      full += reading
      initials += reading.charAt(0)
    }
    if (initials.trim() !== '') runs.push({ prefix: match.index === 0, full, starts, initials })
  }
  return runs.length === 0 ? undefined : runs
}

/**
 * Match consecutive syllables or initials. Full spellings take priority and may end mid-syllable.
 * @param key - readings produced by {@link prepareLabelPinyin}.
 * @param term - lower-case ASCII letters from {@link pinyinTerm}.
 * @returns undefined on a miss. `prefix` starts at the beginning of the original label.
 */
export function matchLabelPinyin(key: PinyinKey, term: string): PinyinMatch | undefined {
  for (const run of key) {
    for (const start of run.starts) {
      if (!run.full.startsWith(term, start)) continue
      return { kind: 'full', prefix: run.prefix && start === 0 }
    }
  }
  for (const run of key) {
    const start = run.initials.indexOf(term)
    if (start >= 0) return { kind: 'initials', prefix: run.prefix && start === 0 }
  }
  return undefined
}

/**
 * Normalize one query term before looking up any keys.
 * @param query - a single unbroken query term.
 * @returns lower-case ASCII letters, or undefined for an ineligible term.
 */
export function pinyinTerm(query: string): string | undefined {
  if (!/^[a-zA-Z]{2,}$/u.test(query)) return undefined
  return query.toLowerCase()
}

/**
 * Prepare each owner's label once while that owner lives. Replacing or dropping
 * the owner releases its entry with it, without a global text cache.
 * @param convert - readings producer.
 * @returns a cache accessor that recomputes when the owner's label changes.
 */
export function createLabelPinyinCache(
  convert: (label: string) => PinyinKey | undefined = prepareLabelPinyin,
): (owner: object, label: string) => PinyinKey | undefined {
  const entries = new WeakMap<object, { readonly label: string; readonly key: PinyinKey | undefined }>()
  return (owner, label) => {
    const cached = entries.get(owner)
    if (cached !== undefined && cached.label === label) return cached.key
    const key = convert(label)
    entries.set(owner, { label, key })
    return key
  }
}
