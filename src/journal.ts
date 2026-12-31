// What happened, written by the program as it happens: what the user said to the agent, what the agent did
// and what it answered. The model cannot write here, and nothing here is an instruction: a passing
// "don't react until I call your name" once became a lasting rule and silenced the agent for hours. So a new
// session is told only the last searches; what was said is found with the recall tool, as a dated record.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { clip, stamp } from "./text.ts";

type Args = Record<string, unknown>;

/** `t` in Unix milliseconds. */
export type Entry = { t: number; kind: "said" | "answered"; text: string } | { t: number; kind: "did"; tool: string; args: Args; result: string };

const DAY = 24 * 60 * 60_000;
export const KEEP_DAYS = 30;

function parse(line: string): Entry[] {
	try {
		const e = JSON.parse(line) as Partial<Record<string, unknown>> | null;
		if (typeof e?.t !== "number") return [];
		if ((e.kind === "said" || e.kind === "answered") && typeof e.text === "string") return [e as Entry];
		if (e.kind === "did" && typeof e.tool === "string" && typeof e.args === "object" && e.args !== null && typeof e.result === "string") return [e as Entry];
	} catch {
		// Half a line, from a crash while writing.
	}
	return [];
}

const describe = (e: Entry): string => {
	if (e.kind === "did") return `you did: ${e.tool} ${JSON.stringify(e.args)} -> ${e.result}`;
	return `${e.kind === "said" ? "the user" : "you"} said: "${e.text}"`;
};

export const KINDS = ["said", "answered", "searched", "did"] as const;
export type Lookup = { query?: string; /** YYYY-MM-DD */ day?: string; kind?: (typeof KINDS)[number] };
const kindOf = (e: Entry): (typeof KINDS)[number] => (e.kind === "did" && e.tool === "search_media" ? "searched" : e.kind);

const searchKey = (args: Args) => `${String(args.service)} ${String(args.query).normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()}`;

export class Journal {
	private readonly path: string;
	private readonly problem: (message: string) => void;
	/** Oldest first. */
	private entries: Entry[] = [];
	/** Unreadable: kept in memory only, so that nothing overwrites the file. */
	private broken = false;

	constructor(path: string, problem: (message: string) => void = () => {}) {
		this.path = path;
		this.problem = problem;
		try {
			mkdirSync(dirname(path), { recursive: true });
			this.entries = readFileSync(path, "utf8").split("\n").flatMap(parse);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				this.broken = true;
				problem(`journal not readable, kept in memory only: ${(error as Error).message}`);
			}
		}
		this.prune(KEEP_DAYS);
	}

	said(text: string): void {
		if (text.trim() !== "") this.add({ t: Date.now(), kind: "said", text: clip(text.trim(), 300) });
	}

	answered(text: string): void {
		this.add({ t: Date.now(), kind: "answered", text: clip(text, 300) });
	}

	did(tool: string, args: Args, result: string): void {
		this.add({ t: Date.now(), kind: "did", tool, args, result: clip(result.replace(/\s*\n\s*/g, " | "), 300) });
	}

	/** What the user said in the last seconds, newest first. */
	justSaid(seconds: number): string[] {
		const since = Date.now() - seconds * 1000;
		return this.entries.toReversed().flatMap((e) => (e.kind === "said" && e.t >= since ? [e.text] : []));
	}

	/** The searches that worked, newest first, each once. */
	searches(): { t: number; args: Args }[] {
		const seen = new Set<string>();
		return this.entries.toReversed().flatMap((e) => {
			if (e.kind !== "did" || e.tool !== "search_media" || e.result.startsWith("error:") || seen.has(searchKey(e.args))) return [];
			seen.add(searchKey(e.args));
			return [{ t: e.t, args: e.args }];
		});
	}

	/** The latest search other than the one shown. */
	previousSearch(shown: { service: string; query: string } | undefined): Args | undefined {
		return this.searches().find((x) => shown === undefined || searchKey(x.args) !== searchKey(shown))?.args;
	}

	/** The last searches as lines, for the instructions of a new session. */
	recentSearches(limit: number): string {
		return this.searches()
			.filter((x) => Date.now() - x.t < DAY)
			.slice(0, limit)
			.map((x) => `${stamp(new Date(x.t))} ${String(x.args.service)}: "${clip(String(x.args.query), 80)}"`)
			.join("\n");
	}

	/**
	 * Entries as lines, newest first, without the user's last words (the question itself). When the words are
	 * in none of them, all that fit the rest: "no match" for a word nobody used would pass for "it never happened".
	 */
	find({ query = "", day, kind }: Lookup, limit: number): string {
		const words = query.normalize("NFKC").toLowerCase().split(/\s+/).filter((w) => w !== "");
		const question = this.entries.findLast((e) => e.kind === "said");
		const lines = this.entries
			.toReversed()
			.filter((e) => e !== question && (kind === undefined || kindOf(e) === kind))
			.map((e) => `${stamp(new Date(e.t))} ${describe(e)}`)
			.filter((line) => day === undefined || line.startsWith(day));
		const found = lines.filter((line) => {
			const text = line.normalize("NFKC").toLowerCase();
			return words.every((w) => text.includes(w));
		});
		if (found.length > 0 || lines.length === 0) return found.slice(0, limit).join("\n");
		return `nothing with these words; without them:\n${lines.slice(0, limit).join("\n")}`;
	}

	private add(entry: Entry): void {
		this.entries.push(entry);
		if (!this.broken) {
			try {
				appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
			} catch (error) {
				this.problem(`journal not written: ${(error as Error).message}`);
			}
		}
		// A day late at most: the file is not written anew for every entry.
		this.prune(KEEP_DAYS + 1);
	}

	/** Once something is older than `days`, forgets all that is older than KEEP_DAYS. */
	private prune(days: number): void {
		const now = Date.now();
		if (this.entries.length === 0 || this.entries[0].t >= now - days * DAY) return;
		this.entries = this.entries.filter((e) => e.t >= now - KEEP_DAYS * DAY);
		if (this.broken) return;
		try {
			const next = `${this.path}.new`;
			writeFileSync(next, this.entries.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
			renameSync(next, this.path);
		} catch (error) {
			this.problem(`journal not shortened: ${(error as Error).message}`);
		}
	}
}
