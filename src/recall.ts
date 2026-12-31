// The agent's memory: what was watched (tvctl's own history) and what was searched, said and done (the
// journal), looked up in one place. The model once asked the journal what was watched, was told "no records"
// and passed that on. So the answer shows every part at once, and when there is nothing it says what there is.
import type { Entry, Journal } from "./journal.ts";
import { type Play, type Plays, playLine } from "./plays.ts";
import { clip, stamp } from "./text.ts";

export const PARTS = ["watched", "searched", "conversation", "actions"] as const;
type Part = (typeof PARTS)[number];

/** Days as YYYY-MM-DD, in local time. */
export type Lookup = { day?: string; to?: string; query?: string; only?: Part };

type Item = {
	t: number;
	part: Part;
	line: string;
	/** The matter itself, for the overview of a day. */
	topic: string;
};

/** Most lines of a part, when all are shown and when it is the only one. */
const LIMITS: Record<Part, [number, number]> = { watched: [12, 40], searched: [12, 40], conversation: [30, 60], actions: [0, 40] };

const plain = (text: string) => text.normalize("NFKC").toLowerCase();
const dayOf = (t: number) => stamp(new Date(t)).slice(0, 10);

function fromEntry(e: Entry): Item {
	const when = stamp(new Date(e.t));
	if (e.kind !== "did") return { t: e.t, part: "conversation", line: `${when} ${e.kind === "said" ? "user" : "you"}: ${e.text}`, topic: e.kind === "said" ? e.text : "" };
	if (e.tool === "search_media") {
		const query = String(e.args.query);
		return { t: e.t, part: "searched", line: `${when} ${String(e.args.service)}: "${query}" -> ${clip(e.result, 80)}`, topic: query };
	}
	return { t: e.t, part: "actions", line: `${when} ${e.tool} ${JSON.stringify(e.args)} -> ${clip(e.result, 80)}`, topic: "" };
}

const fromPlay = (p: Play): Item => ({ t: p.started * 1000, part: "watched", line: playLine(p), topic: p.title });

const count = (items: Item[], part: Part) => items.filter((i) => i.part === part).length;
const counts = (items: Item[]) => PARTS.map((p) => `${p} ${count(items, p)}`).join(", ");

/** Each once, the first `limit`. */
const some = (items: Item[], part: Part, limit: number, chars: number) =>
	[...new Set(items.filter((i) => i.part === part && i.topic !== "").map((i) => clip(i.topic, chars)))].slice(0, limit).join(" / ");

/** A day in a few lines. Long sentences tell more of what was talked about than "止めて" does. */
function overview(day: string, items: Item[]): string {
	const talk = items.filter((i) => i.part === "conversation").toSorted((a, b) => b.topic.length - a.topic.length);
	const weekday = new Date(`${day}T12:00:00`).toLocaleDateString("en-US", { weekday: "short" });
	const parts = [["watched", some(items, "watched", 5, 40)], ["searched", some(items, "searched", 6, 30)], ["user said", some(talk, "conversation", 5, 50)]];
	return `${day} ${weekday} (${counts(items)})${parts.map(([name, text]) => (text ? `\n  ${name}: ${text}` : "")).join("")}`;
}

/** The days asked for, in the words people use for them. */
function named(day: string, last: string, now: Date): string {
	const ago = (n: number) => dayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n, 12).getTime());
	const monday = (now.getDay() + 6) % 7;
	const names: [string, string, string][] = [
		["today", ago(0), ago(0)],
		["yesterday", ago(1), ago(1)],
		["the day before yesterday", ago(2), ago(2)],
		["this week", ago(monday), ago(0)],
		["last week", ago(monday + 7), ago(monday + 1)],
	];
	const name = names.find(([, from, to]) => day >= from && last <= to)?.[0];
	return `${day}${last !== day ? ` to ${last}` : ""}${name ? ` (${name})` : ""}`;
}

/** The items in full, newest first, by part. */
function details(items: Item[], only: Part | undefined, wholeDay: boolean): string {
	return PARTS.filter((p) => only === undefined || p === only)
		.flatMap((part) => {
			const all = items.filter((i) => i.part === part);
			const limit = LIMITS[part][only === undefined ? 0 : 1];
			if (all.length === 0) return [];
			if (limit === 0) return [`${part}: ${all.length} (only: "${part}" lists them)`];
			// Of a long day's talk, the sentences that say most rather than its last minutes.
			const keep = wholeDay && part === "conversation" ? new Set(all.toSorted((a, b) => b.line.length - a.line.length).slice(0, limit)) : new Set(all.slice(0, limit));
			const more = all.length > limit ? ` (${limit} of ${all.length}; query or only: "${part}" finds others)` : "";
			return [`${part}${more}:\n${all.filter((i) => keep.has(i)).map((i) => i.line).join("\n")}`];
		})
		.join("\n");
}

export async function recall(journal: Journal | undefined, plays: Plays | undefined, { day, to, query = "", only }: Lookup): Promise<string> {
	let problem = "";
	await plays?.refresh().catch((error: unknown) => {
		problem = `\n(what was watched cannot be read now: ${(error as Error).message})`;
	});
	const entries = journal?.all() ?? [];
	// The question itself is no memory.
	const question = entries.findLast((e) => e.kind === "said");
	const items = [...(plays?.all() ?? []).map(fromPlay), ...entries.toReversed().filter((e) => e !== question).map(fromEntry)].sort((a, b) => b.t - a.t);
	if (items.length === 0) return `nothing is recorded yet${problem}`;

	const since = (part: (i: Item) => boolean) => {
		const first = items.findLast(part);
		return first ? dayOf(first.t) : "never";
	};
	const reach = `Records begin: watched ${since((i) => i.part === "watched")}, the rest ${since((i) => i.part !== "watched")}.`;
	const last = to ?? day;
	const inDays = day === undefined && to === undefined ? items : items.filter((i) => (day === undefined || dayOf(i.t) >= day) && (last === undefined || dayOf(i.t) <= last));
	if (inDays.length === 0) {
		const days = [...new Set(items.map((i) => dayOf(i.t)))];
		return `${named(day ?? "", last ?? "", new Date())}: nothing was watched, searched or said. ${reach} Days with records: ${days.join(", ")}${problem}`;
	}

	const words = plain(query).split(/\s+/).filter((w) => w !== "");
	const matches = (i: Item | undefined) => i !== undefined && words.every((w) => plain(i.line).includes(w));
	// An answer seldom repeats the words of its question: what was said right after it belongs to it.
	const found = inDays.filter((i, n) => matches(i) || (i.part === "conversation" && i.topic === "" && matches(inDays.slice(n + 1).find((x) => x.part === "conversation" && x.topic !== "" && i.t - x.t < 2 * 60_000))));
	const shown = only === undefined ? found : found.filter((i) => i.part === only);
	const several = new Set(inDays.map((i) => dayOf(i.t))).size > 1;
	// Nothing in the part or with the words asked for: that alone would pass for "it never happened".
	if (shown.length === 0) {
		const what = [query && `the words "${query}"`, only && `"${only}"`].filter(Boolean).join(" in ");
		const rest = found.length > 0 ? found : inDays;
		return `nothing with ${what}; but there is (${counts(rest)}):\n${details(rest, undefined, false)}\n${reach}${problem}`;
	}
	const period = day !== undefined ? `${named(day, last ?? day, new Date())}, ` : "";
	const fits = PARTS.every((p) => p === "actions" || count(inDays, p) <= LIMITS[p][0]);
	if (several && day !== undefined && words.length === 0 && !fits) {
		const days = [...new Set(inDays.map((i) => dayOf(i.t)))];
		return `${period}by day, newest first (ask for one day to get its details and URLs):\n${days.map((d) => overview(d, inDays.filter((i) => dayOf(i.t) === d))).join("\n")}\n${reach}${problem}`;
	}
	return `${period}newest first:\n${details(shown, only, day !== undefined && words.length === 0)}\n${reach}${problem}`;
}
