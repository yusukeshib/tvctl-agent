// What was on the player, and where each item was left, so "さっきのに戻して" is one call. Every tvctl
// answer that shows the player is an observation; the file keeps one JSON line per item or progress.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { stamp } from "./memory.ts";
import type { TvctlRun } from "./tools.ts";

type Seen = { date: string; url: string; service: string; title: string; by?: string; position?: number; duration?: number };
/** One item: from when it was first seen until the next one came on (or it was last seen). */
export type Play = Seen & { until: string };

/** Progress smaller than this is not written. */
const STEP_S = 30;
/** Something on for less than this was probably a mistake or a pass-through. */
const WATCHED_MS = 60_000;

/** The item in tvctl's JSON output, if it shows one. */
export function parseSeen(output: string, now = new Date()): Seen | undefined {
	let data: { service?: unknown; player?: Record<string, unknown> | null };
	try {
		data = JSON.parse(output);
	} catch {
		return undefined;
	}
	const p = data?.player;
	if (!p || typeof p !== "object" || p.loaded === false || typeof p.url !== "string" || typeof p.title !== "string" || p.title === "") return undefined;
	const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
	const seconds = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined);
	const by = text(p.series) ?? text(p.author) ?? text((p.episode as { title?: unknown } | null | undefined)?.title);
	const position = seconds(p.current_time);
	const duration = seconds(p.duration);
	return {
		date: now.toISOString(),
		url: p.url,
		service: text(data.service) ?? "",
		title: p.title,
		...(by ? { by } : {}),
		...(position !== undefined ? { position } : {}),
		...(duration !== undefined ? { duration } : {}),
	};
}

const clock = (s: number) => {
	const h = Math.floor(s / 3600);
	const rest = `${String(Math.floor((s % 3600) / 60)).padStart(h > 0 ? 2 : 1, "0")}:${String(s % 60).padStart(2, "0")}`;
	return h > 0 ? `${h}:${rest}` : rest;
};

export class Plays {
	private readonly path: string;
	private readonly items: Play[] = [];
	private written: Seen | undefined;

	constructor(path: string) {
		this.path = path;
		mkdirSync(dirname(path), { recursive: true });
		let text = "";
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		for (const line of text.split("\n")) {
			try {
				this.fold(JSON.parse(line) as Seen);
			} catch {
				// An unfinished line.
			}
		}
	}

	private fold(seen: Seen): void {
		const current = this.items.at(-1);
		if (current?.url === seen.url) {
			Object.assign(current, seen, { date: current.date, until: seen.date });
			return;
		}
		// It was on until this one came, unless that is longer than the rest of it (the player was closed).
		if (current) {
			const left = ((current.duration ?? 3600) - (current.position ?? 0)) * 1000;
			if (Date.parse(seen.date) - Date.parse(current.until) <= left) current.until = seen.date;
		}
		this.items.push({ ...seen, until: seen.date });
	}

	observe(seen: Seen): void {
		const before = this.items.at(-1);
		// The last known position of the item that is left now, if it was not written yet.
		if (before && before.url !== seen.url && this.written?.url === before.url && this.written.position !== before.position) {
			const { until, ...last } = before;
			this.write({ ...last, date: until });
		}
		this.fold(seen);
		const w = this.written;
		if (w?.url !== seen.url || w.title !== seen.title || Math.abs((w.position ?? 0) - (seen.position ?? 0)) >= STEP_S) this.write(seen);
	}

	private write(seen: Seen): void {
		appendFileSync(this.path, `${JSON.stringify(seen)}\n`);
		this.written = seen;
	}

	/** The item to go back to: the latest other one that was really watched, else the latest other one. */
	previous(): Play | undefined {
		const current = this.items.at(-1);
		const others = this.items.filter((p) => p.url !== current?.url).reverse();
		return others.find((p) => Date.parse(p.until) - Date.parse(p.date) >= WATCHED_MS) ?? others[0];
	}

	/** Items as lines, newest first. */
	list(limit: number, query = ""): string {
		const words = query.normalize("NFKC").toLowerCase().split(/\s+/).filter((w) => w !== "");
		return this.items
			.filter((p) => {
				const text = `${p.service} ${p.title} ${p.by ?? ""}`.normalize("NFKC").toLowerCase();
				return words.every((w) => text.includes(w));
			})
			.slice(-limit)
			.reverse()
			.map((p) => {
				const at = p.position !== undefined ? `, left at ${clock(p.position)}${p.duration ? `/${clock(p.duration)}` : ""}` : "";
				return `${stamp(p.date)}-${stamp(p.until).slice(11)} ${p.service}: "${p.title}"${p.by ? ` (${p.by})` : ""}${at} ${p.url}`;
			})
			.join("\n");
	}
}

/** `tvctl open` arguments that put an item back where it was left. */
export function reopen(play: Play): string[] {
	const argv = ["open", play.url];
	// Spotify's URL is the album or playlist, its position the track's.
	const resumable = play.service !== "spotify" && play.position !== undefined && play.position > 10;
	const ended = play.duration !== undefined && play.duration > 0 && (play.position ?? 0) > play.duration - 30;
	if (resumable && !ended) argv.push("--start", String(play.position));
	return argv;
}

/** Runs tvctl and notes what its answers show on the player. */
export function watching(run: TvctlRun, plays: Plays): TvctlRun {
	return async (args) => {
		const result = await run(args);
		const seen = result.ok ? parseSeen(result.stdout) : undefined;
		if (seen) plays.observe(seen);
		return result;
	};
}
