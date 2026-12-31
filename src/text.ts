// Text that stays valid Unicode: half a surrogate pair (an emoji cut in two) makes OpenAI refuse the whole request.

/** The first `chars` UTF-16 units, one less where that would cut a character in two. */
export function cut(text: string, chars: number): string {
	const kept = text.slice(0, chars);
	return kept.length < text.length && /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
}

/** JSON for the API; broken characters become U+FFFD. */
export function wireJson(value: unknown): string {
	return JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.toWellFormed() : v));
}

export const clip = (text: string, chars: number): string => (text.length > chars ? `${cut(text, chars)}…` : text);

/** What "yesterday" and "last week" are: models are poor at counting days. Weeks begin on Monday. */
export function calendar(now: Date): string {
	const day = (back: number) => stamp(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back, 12)).slice(0, 10);
	const monday = (now.getDay() + 6) % 7;
	return `Today is ${day(0)}, yesterday was ${day(1)}, the day before ${day(2)}. This week began on ${day(monday)}; last week was ${day(monday + 7)} to ${day(monday + 1)}.`;
}

/** Local date and time to the minute: the user speaks of "yesterday" in local time. */
export function stamp(d: Date): string {
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
