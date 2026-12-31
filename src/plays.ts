// What was watched and where each item was left, as tvctl keeps it (`tvctl recent`), also of what the
// user played with the mouse; so "さっきのに戻して" is one call.
import { cut, stamp } from "./text.ts";
import type { TvctlRun } from "./tools.ts";

/** An item of `tvctl recent`; times in Unix seconds, `start` where to go on (none: from the beginning). */
export type Play = {
	url: string;
	service: string;
	title: string;
	by?: string;
	position?: number;
	duration?: number;
	start?: number;
	finished: boolean;
	started: number;
	until: number;
};

const clock = (s: number) => {
	const h = Math.floor(s / 3600);
	const rest = `${String(Math.floor((s % 3600) / 60)).padStart(h > 0 ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;
	return h > 0 ? `${h}:${rest}` : rest;
};
const at = (seconds: number) => stamp(new Date(seconds * 1000));

export class Plays {
	private readonly run: TvctlRun;
	/** Newest first, as of the last refresh. */
	private items: Play[] = [];

	constructor(run: TvctlRun) {
		this.run = run;
	}

	async refresh(): Promise<void> {
		const result = await this.run(["recent"]);
		if (!result.ok) throw new Error(cut(result.stderr.replace(/^error:\s*/, "").trim(), 200));
		this.items = (JSON.parse(result.stdout) as { recent: Play[] }).recent;
	}

	/** The item to go back to: the latest one watched that is not `current`. */
	previous(current: string | undefined): Play | undefined {
		return this.items.find((p) => p.url !== current);
	}

	/** Where an item was left, if it was not watched to the end. */
	leftAt(url: string): number | undefined {
		return this.items.find((p) => p.url === url)?.start;
	}

	/** Items as lines, newest first. */
	list(limit: number, query = ""): string {
		const words = query.normalize("NFKC").toLowerCase().split(/\s+/).filter((w) => w !== "");
		return this.items
			.filter((p) => {
				const text = `${p.service} ${p.title} ${p.by ?? ""}`.normalize("NFKC").toLowerCase();
				return words.every((w) => text.includes(w));
			})
			.slice(0, limit)
			.map((p) => {
				const left = p.finished ? ", watched to the end" : p.start !== undefined ? `, left at ${clock(p.start)}${p.duration ? `/${clock(p.duration)}` : ""}` : "";
				return `${at(p.started)}-${at(p.until).slice(11)} ${p.service}: "${p.title}"${p.by ? ` (${p.by})` : ""}${left} ${p.url}`;
			})
			.join("\n");
	}
}

/** `tvctl open` arguments that put an item back where it was left. */
export function reopen(play: Play): string[] {
	return ["open", play.url, ...(play.start !== undefined ? ["--start", String(play.start)] : [])];
}
