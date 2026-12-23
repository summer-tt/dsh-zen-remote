export interface PinyinMatch {
    readonly kind: 'full' | 'initials';
    readonly prefix: boolean;
}
/** The readings of one label, separated wherever the original text breaks a run. */
export type PinyinKey = readonly {
    readonly prefix: boolean;
    readonly full: string;
    readonly starts: readonly number[];
    readonly initials: string;
}[];
/**
 * Choose one contextual reading per character, keeping unknown characters as separators.
 * @param label - original label text.
 * @returns reusable readings, or undefined when no Han run has a reading.
 */
export declare function prepareLabelPinyin(label: string): PinyinKey | undefined;
/**
 * Match consecutive syllables or initials. Full spellings take priority and may end mid-syllable.
 * @param key - readings produced by {@link prepareLabelPinyin}.
 * @param term - lower-case ASCII letters from {@link pinyinTerm}.
 * @returns undefined on a miss. `prefix` starts at the beginning of the original label.
 */
export declare function matchLabelPinyin(key: PinyinKey, term: string): PinyinMatch | undefined;
/**
 * Normalize one query term before looking up any keys.
 * @param query - a single unbroken query term.
 * @returns lower-case ASCII letters, or undefined for an ineligible term.
 */
export declare function pinyinTerm(query: string): string | undefined;
/**
 * Prepare each owner's label once while that owner lives. Replacing or dropping
 * the owner releases its entry with it, without a global text cache.
 * @param convert - readings producer.
 * @returns a cache accessor that recomputes when the owner's label changes.
 */
export declare function createLabelPinyinCache(convert?: (label: string) => PinyinKey | undefined): (owner: object, label: string) => PinyinKey | undefined;
//# sourceMappingURL=pinyin-match.d.ts.map