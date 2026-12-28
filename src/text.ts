// Text that stays valid Unicode: half a surrogate pair (an emoji cut in two) makes OpenAI refuse the whole request.

/** The first `chars` UTF-16 units, one less where that would cut a character in two. */
export function cut(text: string, chars: number): string {
	const kept = text.slice(0, chars);
	return kept.length < text.length && /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
}

/** JSON for the API; broken characters (also from logs written earlier) become U+FFFD. */
export function wireJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v));
}
