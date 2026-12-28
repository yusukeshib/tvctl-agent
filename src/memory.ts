// The conversation log: one JSON line per user turn, spoken reply, tool call and tool result. It is only
// ever appended to, and a message's id is its line number (from 0), so ids stay valid across sessions.
// A new Realtime session (they last at most 60 minutes) starts with the most recent part whole; older
// messages are reached through their summaries (tree.ts) and search.
import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { cut } from "./text.ts";

export type Role = "user" | "assistant" | "tool" | "result";
export type Entry = { date: string; role: Role; text: string };

/** Longest text kept per message: search results need more than speech. */
const MAX_TEXT = { user: 1000, assistant: 1000, tool: 1000, result: 2500 } as const;
/** Results are clipped to this in a session's recent conversation; the whole text stays in the log. */
const RECENT_RESULT = 400;

/** Local date and time to the minute: the user speaks of "yesterday" in local time. */
export function stamp(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "?";
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
export const clip = (text: string, chars: number): string => (text.length > chars ? `${cut(text, chars)}…` : text);

/** The log's lines as entries; an unreadable line keeps its place (ids are line numbers) with no text. */
export function parseLog(text: string): Entry[] {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.map((line) => {
		try {
			const e = JSON.parse(line) as Partial<Entry>;
			if (typeof e.date === "string" && typeof e.text === "string" && typeof e.role === "string") return e as Entry;
		} catch {
			// Fall through.
		}
		return { date: "", role: "tool", text: "" };
	});
}

const normalize = (text: string): string => text.normalize("NFKC").toLowerCase();

/** The part of a text around the first matching word. */
function excerpt(text: string, words: string[], chars = 240): string {
	const value = oneLine(text);
	const lower = normalize(value);
	const at = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), Number.MAX_SAFE_INTEGER);
	const from = at === Number.MAX_SAFE_INTEGER || value.length <= chars ? 0 : Math.max(0, at - 60);
	return `${from > 0 ? "…" : ""}${clip(value.slice(from), chars)}`;
}

export class Memory {
	private readonly path: string;
	private cache: Entry[] = [];
	private cachedSize = -1;

	constructor(path: string) {
		this.path = path;
		mkdirSync(dirname(path), { recursive: true });
	}

	/** Every message, oldest first; read again only when the file changed (another process may append). */
	entries(): readonly Entry[] {
		let size: number;
		try {
			size = statSync(this.path).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return [];
		}
		if (size !== this.cachedSize) {
			this.cache = parseLog(readFileSync(this.path, "utf8"));
			this.cachedSize = size;
		}
		return this.cache;
	}

	add(role: Role, text: string): void {
		const value = text.trim();
		if (value === "") return;
		const entry: Entry = { date: new Date().toISOString(), role, text: cut(value, MAX_TEXT[role]) };
		appendFileSync(this.path, `${JSON.stringify(entry)}\n`);
	}

	/** The latest messages within a budget, as lines, and the id of the first one. */
	recent(chars: number): { first: number; text: string } {
		const entries = this.entries();
		const out: string[] = [];
		let size = 0;
		let first = entries.length;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e.text !== "") {
				const line = `${i}|${stamp(e.date)} ${e.role}: ${e.role === "result" ? clip(oneLine(e.text), RECENT_RESULT) : oneLine(e.text)}`;
				if (size + line.length > chars) break;
				out.push(line);
				size += line.length + 1;
			}
			first = i;
		}
		return { first, text: out.reverse().join("\n") };
	}

	/**
	 * Messages with every word of the query (or, when there are none, with the most of them), newest first.
	 * Without a query: the messages of the dates. `from` and `to` are local days (YYYY-MM-DD), inclusive.
	 */
	search(query: string, options: { from?: string; to?: string; limit?: number } = {}): string {
		const limit = options.limit ?? 20;
		for (const day of [options.from, options.to]) {
			if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`bad date ${day}: use YYYY-MM-DD`);
		}
		const words = [...new Set(normalize(query).split(/\s+/).filter((w) => w !== ""))];
		if (words.length === 0 && options.from === undefined && options.to === undefined) throw new Error("give a query or dates");
		const hits: { i: number; score: number }[] = [];
		this.entries().forEach((e, i) => {
			if (e.text === "") return;
			const day = stamp(e.date).slice(0, 10);
			if ((options.from && day < options.from) || (options.to && day > options.to)) return;
			const text = normalize(e.text);
			const score = words.filter((w) => text.includes(w)).length;
			if (words.length === 0 || score > 0) hits.push({ i, score });
		});
		if (hits.length === 0) return "no matches";
		const best = hits.reduce((max, h) => Math.max(max, h.score), 0);
		const top = hits.filter((h) => h.score === best).reverse();
		const lines = top.slice(0, limit).map(({ i }) => {
			const e = this.entries()[i];
			return `${i}|${stamp(e.date)} ${e.role}: ${excerpt(e.text, words)}`;
		});
		const note = best < words.length ? [`(no message has every word; these have ${best} of ${words.length})`] : [];
		const more = top.length > limit ? [`(${top.length - limit} older matches not shown: narrow the query or the dates)`] : [];
		return [...note, ...lines, ...more].join("\n");
	}
}
