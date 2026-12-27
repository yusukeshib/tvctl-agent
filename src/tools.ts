// The agent's tools (tvctl and web search) as Realtime function tools. tvctl runs with argv, never a
// shell; results are condensed to a few short lines for the voice model.
import { execFile } from "node:child_process";
import { log } from "./log.ts";
import { clip, type Memory } from "./memory.ts";
import { formatNotes, type Notes } from "./notes.ts";
import { type Plays, reopen } from "./plays.ts";
import type { Quiet } from "./quiet.ts";
import type { Tree } from "./tree.ts";
import { webSearch } from "./web.ts";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type TvctlRun = (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export function execTvctl(binary: string): TvctlRun {
	return (args) =>
		new Promise((resolve) => {
			execFile(binary, args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
				resolve({ ok: error === null, stdout, stderr: stderr || (error?.message ?? "") });
			});
		});
}

function clock(seconds: unknown): string | undefined {
	if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
	const s = Math.max(0, Math.floor(seconds));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const ss = String(s % 60).padStart(2, "0");
	return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function obj_(value: Json | undefined): Record<string, Json> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

function brief(value: Json | undefined): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	return JSON.stringify(value);
}

/** One short line describing tvctl's JSON output. */
export function condense(output: string, options: { position?: boolean } = {}): string {
	let data: Json;
	try {
		data = JSON.parse(output) as Json;
	} catch {
		return output.trim().slice(0, 400);
	}
	const top = obj_(data);
	if (top === undefined) return brief(data).slice(0, 400);
	const parts: string[] = [];
	const player = obj_(top.player);
	if (player !== undefined) {
		const title = typeof player.title === "string" ? `"${player.title}"` : "";
		const by = typeof player.author === "string" ? ` by ${player.author}` : "";
		parts.push(`${brief(top.service) || "player"}: ${title}${by}`.trim());
		const episode = obj_(player.episode);
		if (episode !== undefined) parts.push(`episode ${brief(episode.season ?? "")}-${brief(episode.number ?? "")} ${brief(episode.title ?? "")}`.trim());
		const at = clock(player.current_time);
		const total = clock(player.duration);
		const position = options.position !== false && at ? ` ${at}${total ? `/${total}` : ""}` : "";
		if (player.state !== undefined) parts.push(`${brief(player.state)}${position}`);
		if (player.volume !== undefined) parts.push(`volume ${brief(player.volume)}${player.muted === true ? " (muted)" : ""}`);
		const subtitles = obj_(player.subtitles);
		parts.push(`subtitles ${subtitles ? brief(subtitles.language ?? subtitles.id ?? subtitles.name ?? "on") : "off"}`);
		if (player.playback_rate !== undefined && player.playback_rate !== 1) parts.push(`speed ${brief(player.playback_rate)}`);
		if (player.ad_showing === true) parts.push(`ad showing${player.ad_remaining !== undefined ? ` (${brief(player.ad_remaining)} s left)` : ""}`);
		const next = obj_(player.next_episode);
		if (next !== undefined) parts.push(`next: ${brief(next.title ?? next)}`);
		if (player.warning !== undefined) parts.push(`warning: ${brief(player.warning)}`);
		if (player.pending !== undefined) parts.push(`pending: ${brief(player.pending)}`);
	}
	const window = obj_(top.window);
	if (window !== undefined && window.fullscreen === true) parts.push("fullscreen");
	if (top.warning !== undefined) parts.push(`warning: ${brief(top.warning)}`);
	if (top.pending !== undefined) parts.push(`pending: ${brief(top.pending)}`);
	if (parts.length === 0) return top.home === true ? "the home is shown" : brief(top).slice(0, 400);
	return parts.join("; ").slice(0, 480);
}

type Result = Record<string, Json>;

/** The search on the TV's home screen, from tvctl status. */
export type Shown = { service: string; query: string; results: Result[]; total?: number; searching: boolean; error?: string };

export function parseShown(output: string): Shown | undefined {
	const search = obj_(obj_(JSON.parse(output) as Json)?.search);
	if (search === undefined) return undefined;
	return {
		service: brief(search.service),
		query: brief(search.query),
		results: Array.isArray(search.results) ? search.results.map(obj_).filter((r) => r !== undefined) : [],
		...(typeof search.total === "number" ? { total: search.total } : {}),
		searching: search.searching === true,
		...(typeof search.error === "string" ? { error: search.error } : {}),
	};
}

const plain = (query: string) => query.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * The URL of a numbered result on the screen. The numbers start at 1 for every search, the user's own
 * with the mouse too, so with `query` a number of another search is refused instead of playing
 * something else.
 */
export function shownUrl(output: string, number: number, query?: string): string {
	const shown = parseShown(output);
	if (shown === undefined) throw new Error("no search results on the screen; search first");
	if (query !== undefined && plain(query) !== plain(shown.query)) {
		throw new Error(`the screen now shows the results of "${shown.query}", not of "${query}"; search again`);
	}
	const url = shown.results[number - 1]?.url;
	if (typeof url !== "string") throw new Error(`no result ${number}; the screen shows ${shown.results.length}`);
	return url;
}

/** The home and its search in a line, with the first titles by number; empty when nothing is to tell. */
function condenseHome(output: string, titles: number): string {
	const top = obj_(JSON.parse(output) as Json);
	const parts: string[] = [];
	if (top?.home === true) parts.push(obj_(top.player) ? "the home covers the video, which plays on" : "nothing is playing, the home is shown");
	if (typeof top?.open_error === "string") parts.push(`the last open failed: ${top.open_error.slice(0, 200)}`);
	// Behind the player the results are not on the screen.
	const shown = top?.home === true ? parseShown(output) : undefined;
	if (shown) {
		const what = `search "${shown.query}" on ${shown.service}`;
		if (shown.searching) parts.push(`${what} is running`);
		else if (shown.error !== undefined) parts.push(`${what} failed: ${shown.error.slice(0, 200)}`);
		else {
			const list = shown.results.slice(0, titles).map((r, i) => `${i + 1}. ${clip(brief(r.title), 40)}`);
			const rest = shown.results.length > titles ? ` ... ${shown.results.length}` : "";
			parts.push(`on the home: ${what}: ${list.join(" ")}${rest}`);
		}
	}
	return parts.join("; ");
}

/** tvctl status for the model: the player, and the home with its results. */
export function condenseStatus(output: string, options: { position?: boolean; titles?: number } = {}): string {
	const home = condenseHome(output, options.titles ?? 10);
	const player = obj_(obj_(JSON.parse(output) as Json)?.player) ? condense(output, options) : "";
	return [player, home].filter((x) => x !== "").join("; ") || "nothing is playing";
}

/**
 * Search results as one line each: number (as on the screen, for play), kind, title, details. tvctl
 * gives every service the same optional fields (see its README); a field a service
 * does not have is left out.
 */
export function condenseSearch(output: string): string {
	const data = JSON.parse(output) as { results?: Record<string, Json>[]; total?: number };
	const results = data.results ?? [];
	if (results.length === 0) return "no results";
	const text = (v: Json | undefined) => (typeof v === "string" && v !== "" ? v : undefined);
	const total = typeof data.total === "number" && data.total > results.length ? `\n(${results.length} of ${data.total}; all: true lists every one)` : "";
	const lines = results
		.map((r, i) => {
			const until = text(r.available_until);
			const details = [
				text(r.other_title),
				text(r.type),
				text(r.genre),
				text(r.by),
				text(r.series),
				text(r.season),
				text(r.episode) ? `episode ${text(r.episode)}` : undefined,
				typeof r.episodes === "number" ? `${r.episodes} episodes` : undefined,
				text(r.published),
				clock(r.duration),
				typeof r.views === "number" ? `${r.views} views` : undefined,
				r.live === true ? "LIVE now" : undefined,
				r.latest === true ? "newest of the channel" : undefined,
				text(r.availability),
				until ? `until ${until.slice(0, 10)}` : undefined,
			]
				.filter((v) => v !== undefined)
				.join(", ");
			const about = text(r.description);
			return `${i + 1}. [${brief(r.kind)}] ${brief(r.title)}${details ? ` (${details})` : ""}${about ? ` - ${clip(about, results.length > 10 ? 40 : 80)}` : ""}`;
		})
		.join("\n");
	return lines + total;
}

/** Runs tvctl; starts the server and retries once when it is not running. */
async function call(run: TvctlRun, args: string[], format: (stdout: string) => string = condense): Promise<string> {
	const started = performance.now();
	let result = await run(args);
	if (!result.ok && /server is not running/.test(result.stderr)) {
		await run(["server", "up"]);
		result = await run(args);
	}
	log("tvctl", `${args.join(" ")} -> ${result.ok ? "ok" : "error"} ${(performance.now() - started).toFixed(0)} ms`);
	if (!result.ok) throw new Error(result.stderr.replace(/^error:\s*/, "").trim().slice(0, 400));
	return format(result.stdout);
}

type Schema = Record<string, unknown>;
type Args = Record<string, unknown>;

/** A Realtime function tool and its implementation. */
export type Tool = {
	name: string;
	description: string;
	parameters: Schema;
	run: (args: Args) => Promise<string>;
	/** A successful call changes the session instructions (the notes): the running session is updated. */
	changesInstructions?: boolean;
	/** Looks things up in the log: neither the call nor its result is logged. */
	readsLog?: boolean;
	/** A new result makes the earlier one useless: that one leaves the conversation. */
	outdates?: boolean;
	/** Speaks its result aloud (quiet mode is otherwise silent). */
	speaks?: boolean;
};

const string = (description?: string): Schema => (description ? { type: "string", description } : { type: "string" });
const choice = (values: (string | boolean)[], description?: string): Schema =>
	typeof values[0] === "boolean" ? { type: "boolean", ...(description ? { description } : {}) } : { type: "string", enum: values, ...(description ? { description } : {}) };
const object = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
	type: "object",
	properties,
	required,
	additionalProperties: false,
});
const s = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** A tvctl plugin that can search, from `tvctl plugins`. */
export type Service = {
	name: string;
	description: string;
	/** Result kinds, and those `--kind` can filter by. */
	kinds: string[];
	kindFilter: string[];
	/** Values for `--site` (the first is the default). */
	sites: string[];
	/** Orders of the service's own search for `--sort`, besides its default relevance. */
	sorts: string[];
	/** Country the service plays only from, if any. */
	region?: string;
};

const strings = (value: Json | undefined): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/** The services tvctl can search, from `tvctl plugins` output. */
export function parseServices(output: string): Service[] {
	const data = obj_(JSON.parse(output) as Json);
	const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
	return plugins.flatMap((p) => {
		const plugin = obj_(p);
		const search = obj_(plugin?.search);
		if (plugin === undefined || search === undefined || typeof plugin.name !== "string") return [];
		const region = obj_(plugin.region)?.country;
		return [
			{
				name: plugin.name,
				description: typeof plugin.description === "string" ? plugin.description : "",
				kinds: strings(search.kinds),
				kindFilter: strings(search.kind_filter),
				sites: strings(search.sites),
				sorts: strings(search.sorts).filter((x) => x !== "relevance"),
				...(typeof region === "string" ? { region } : {}),
			},
		];
	});
}

/** Asks tvctl which services it can search (no server needed). */
export async function loadServices(run: TvctlRun): Promise<Service[]> {
	const result = await run(["plugins"]);
	if (!result.ok) throw new Error(`tvctl plugins: ${result.stderr.trim().slice(0, 200)}`);
	return parseServices(result.stdout);
}

const union = (lists: string[][]): string[] => [...new Set(lists.flat())].sort();

/** search_media, built from the services tvctl reports; undefined when there are none. */
function searchTool(run: TvctlRun, services: Service[]): Tool | undefined {
	if (services.length === 0) return undefined;
	const kinds = union(services.map((s) => s.kindFilter));
	const sites = union(services.map((s) => s.sites));
	const sorts = union(services.map((s) => s.sorts));
	const lines = services.map((sv) => {
		const parts = [`${sv.name}: ${sv.description}`, `results: ${sv.kinds.join(", ")}`];
		if (sv.kindFilter.length > 0) parts.push(`kind filters: ${sv.kindFilter.join(", ")}`);
		if (sv.sites.length > 0) parts.push(`site: ${sv.sites.join(", ")} (default is ${sv.sites[0]})`);
		if (sv.sorts.length > 0) parts.push(`sort: ${sv.sorts.join(", ")} (default is relevance)`);
		if (sv.region) parts.push(`plays only from ${sv.region.toUpperCase()} (tvctl routes it there)`);
		return `- ${parts.join("; ")}`;
	});
	const properties: Record<string, Schema> = {
		service: choice(services.map((sv) => sv.name)),
		query: string(),
		all: choice([true, false], "List up to 200 results instead of 30, e.g. every episode of a long show."),
	};
	if (kinds.length > 0) properties.kind = choice(kinds, "Only for services that list kind filters.");
	if (sites.length > 0) properties.site = choice(sites, "Only for services that list sites, e.g. jp for a Japanese store or account.");
	if (sorts.length > 0) properties.sort = choice(sorts, "The service's own order; only for services that list sorts.");
	return {
		name: "search_media",
		outdates: true,
		description: `Search a service for something to play; shows the results on the TV and returns them, numbered from 1 as on the screen, for play. Query with the title, artist or topic alone, without words like 最新, 今週 or 放送分; on TVer an episode number or year may follow the title (VIVANT 第11話). Write foreign titles in their own spelling (VIVANT, not ビバン). Episode numbers can run on over seasons: the first episode of a season is the oldest one of that season or year in the list, whatever its number. Results are in the service's order, not by date: for the latest, compare the published dates (a TVer show's episodes and a YouTube channel's newest videos come newest first; sort popular does not find new ones). If nothing fits, try another spelling or another service. Services:\n${lines.join("\n")}`,
		parameters: object(properties, ["service", "query"]),
		run: (a) => {
			const service = services.find((sv) => sv.name === a.service);
			if (service === undefined) throw new Error(`unknown service ${String(a.service)}`);
			const argv = ["search", service.name, String(a.query), "--limit", a.all === true ? "200" : "30"];
			if (s(a.kind) && service.kindFilter.includes(String(a.kind))) argv.push("--kind", String(a.kind));
			if (s(a.site) && service.sites.includes(String(a.site))) argv.push("--site", String(a.site));
			if (s(a.sort) && service.sorts.includes(String(a.sort))) argv.push("--sort", String(a.sort));
			return call(run, argv, condenseSearch);
		},
	};
}

/** What the agent can look up in its own past. */
export type Past = { memory: Memory; tree: Tree; plays: Plays };

function pastTools(run: TvctlRun, { memory, tree, plays }: Past): Tool[] {
	return [
		{
			name: "go_back",
			description:
				"Put back what was on before (さっきのに戻して, a wrong video was opened): reopens the last thing really watched, where it was left, in one step. For something older use play_history and play.",
			parameters: object({}),
			run: async () => {
				await plays.refresh();
				const status = await run(["status"]);
				const current = status.ok ? obj_(obj_(JSON.parse(status.stdout) as Json)?.player)?.url : undefined;
				const play = plays.previous(s(current));
				if (play === undefined) throw new Error("nothing was played before this");
				return call(run, reopen(play));
			},
		},
		{
			name: "play_history",
			description: "What was watched for a minute or more, by voice or mouse, newest first: when, title, where it was left, URL (for play, with start). Optionally only items matching a query.",
			parameters: object({ query: string("Words of the title, show, channel or service") }),
			run: async (a) => {
				await plays.refresh();
				return plays.list(20, s(a.query)) || "no matches";
			},
			readsLog: true,
		},
		{
			name: "search_history",
			description:
				"Search the whole log of past conversations with the user (what was said, searched, found and played), newest first. Lines are `id|date role: text`. Give words, dates, or both.",
			parameters: object({ query: string("Words that must appear; few and short"), from: string("First day, YYYY-MM-DD"), to: string("Last day, YYYY-MM-DD") }),
			run: async (a) => memory.search(s(a.query) ?? "", { from: s(a.from), to: s(a.to) }),
			readsLog: true,
		},
		{
			name: "zoom",
			description:
				"Zoom into your own context: open a line `id+n|...` of the past conversation (instructions or an earlier zoom) into finer lines. n = 1 gives message id whole; to see what surrounds message id, zoom id rounded down to a multiple of 16 with n = 16.",
			parameters: object({ id: { type: "integer" }, n: { type: "integer", description: "Messages the line covers, a power of 2; default 1" } }, ["id"]),
			run: async (a) => tree.zoom(Number(a.id), a.n === undefined ? 1 : Number(a.n)),
			readsLog: true,
		},
	];
}

export function createTools(run: TvctlRun, webModel: string, services: Service[], notes?: Notes, past?: Past, quiet?: Quiet): Tool[] {
	const tvctl = (args: string[]) => call(run, args);
	const memoryTools: Tool[] = notes
		? [
				{
					name: "remember",
					description:
						"Save a lasting preference or fact the user wants kept (how to reply, favorite services, names). Saved notes are in every future session's instructions. If it contradicts or updates a saved note, give that note's number as replaces. Returns all notes, numbered.",
					parameters: object({ note: string("One short sentence, e.g. 返事は最小限にする"), replaces: { type: "integer" } }, ["note"]),
					run: async (a) => {
						if (a.replaces !== undefined && a.replaces !== null) notes.remove(Number(a.replaces));
						return formatNotes(notes.add(String(a.note)));
					},
					changesInstructions: true,
				},
				{
					name: "forget",
					description: "Delete a saved note by its number (from the instructions or remember's result) when the user takes it back.",
					parameters: object({ number: { type: "integer" } }, ["number"]),
					run: async (a) => formatNotes(notes.remove(Number(a.number))),
					changesInstructions: true,
				},
			]
		: [];
	const search = searchTool(run, services);
	const quietTools: Tool[] = quiet
		? [
				{
					name: "quiet",
					description:
						"Quiet mode: act without speaking. Turn it on when the user tells you not to talk (喋るな, 黙って, 報告しなくていい, 行動だけして), off when they want you to talk again (喋っていいよ).",
					parameters: object({ on: choice([true, false]) }, ["on"]),
					run: async (a) => {
						quiet.set(a.on === true);
						return quiet.on ? "quiet mode on" : "quiet mode off";
					},
					changesInstructions: true,
				},
				{
					name: "speak",
					description:
						"Only for quiet mode, where nothing else you say is heard: say one short sentence aloud. Use it only to answer a question the user asked, or when what they asked for failed or cannot be found. Never to confirm, announce or apologize.",
					parameters: object({ text: string() }, ["text"]),
					run: async (a) => String(a.text),
					speaks: true,
				},
			]
		: [];
	return [
		...memoryTools,
		...quietTools,
		...(past ? pastTools(run, past) : []),
		...(search ? [search] : []),
		{
			name: "play",
			description: "Open something in the player and start it (the window stays as it is, fullscreen or not): a result on the screen by its number (from your search_media, or the user's own search in the player state), or a URL (only one the user or play_history gave, never an invented one).",
			parameters: object(
				{
					result: { type: "integer", description: "Number of the result, as on the screen" },
					search: string("With result: the query of the search it belongs to"),
					url: string(),
					start: string("Start position, e.g. 90 or 1:30"),
					subtitles: string("Subtitle language, e.g. ja"),
				},
			),
			run: async (a) => {
				const url = typeof a.result === "number" ? await call(run, ["status"], (out) => shownUrl(out, Number(a.result), s(a.search))) : s(a.url);
				if (url === undefined) throw new Error("give result or url");
				const argv = ["open", url];
				if (s(a.start)) argv.push("--start", String(a.start));
				if (s(a.subtitles)) argv.push("--subtitles", String(a.subtitles));
				return tvctl(argv);
			},
		},
		{
			name: "playback",
			description: "Play, pause, toggle, next/previous item or episode, or stop (ends playback; the home stays).",
			parameters: object({ action: choice(["play", "pause", "toggle", "next", "prev", "stop"]) }, ["action"]),
			run: (a) => tvctl([String(a.action)]),
		},
		{
			name: "clear_search",
			description: "Take the last search and its results off the TV's home (検索を消して), which then shows what was watched.",
			parameters: object({}),
			run: () => tvctl(["search", "--clear"]),
		},
		{
			name: "home",
			description:
				"The TV's home screen with the search results. on: show it over what plays, which goes on behind it. off: back to the video (動画に戻して), when the home covers one.",
			parameters: object({ on: choice([true, false]) }, ["on"]),
			run: (a) => tvctl(["home", a.on === true ? "on" : "off"]),
		},
		{
			name: "seek",
			description: "Seek. Absolute: '1:30' or '90'. Relative: '+30' (forward) or '-10' (back), in seconds; '+5m' also works.",
			parameters: object({ position: string() }, ["position"]),
			run: (a) => {
				const p = String(a.position).trim();
				if (p.startsWith("+")) return tvctl(["forward", p.slice(1)]);
				if (p.startsWith("-")) return tvctl(["back", p.slice(1)]);
				return tvctl(["seek", p]);
			},
		},
		{
			name: "volume",
			description: "Set the player volume (0-100), or mute / unmute.",
			parameters: object({ level: { type: "number" }, mute: choice(["mute", "unmute"]) }),
			run: async (a) => {
				if (s(a.mute)) return tvctl([String(a.mute)]);
				if (typeof a.level !== "number") throw new Error("give level or mute");
				return tvctl(["volume", String(Math.round(Math.min(100, Math.max(0, a.level))))]);
			},
		},
		{
			name: "subtitles",
			description: "Subtitles: a language code ('ja', 'en'; auto-translated if missing), 'on', 'off', or 'list'.",
			parameters: object({ value: string() }, ["value"]),
			run: (a) => tvctl(["subtitles", String(a.value)]),
		},
		{
			name: "audio_track",
			description: "Audio track (dubbing) by language code, or 'list'.",
			parameters: object({ value: string() }, ["value"]),
			run: (a) => tvctl(["audio", String(a.value)]),
		},
		{
			name: "speed",
			description: "Playback speed, e.g. 1, 1.25, 1.5.",
			parameters: object({ rate: { type: "number" } }, ["rate"]),
			run: (a) => tvctl(["speed", String(a.rate)]),
		},
		{
			name: "quality",
			description: "Video quality; values are in status (available qualities), e.g. hd1080.",
			parameters: object({ value: string() }, ["value"]),
			run: (a) => tvctl(["quality", String(a.value)]),
		},
		{
			name: "window",
			description:
				"Move or resize the player window. layout: left, right, top, bottom, top-left, top-right, bottom-left, bottom-right, center, maximize. size: e.g. 1280x720.",
			parameters: object({
				layout: choice(["left", "right", "top", "bottom", "top-left", "top-right", "bottom-left", "bottom-right", "center", "maximize"]),
				size: string(),
			}),
			run: (a) => {
				const argv = ["window"];
				if (s(a.layout)) argv.push("--layout", String(a.layout));
				if (s(a.size)) argv.push("--size", String(a.size));
				return tvctl(argv);
			},
		},
		{
			name: "fullscreen",
			description: "Fullscreen on, off, or toggle.",
			parameters: object({ mode: choice(["on", "off", "toggle"]) }, ["mode"]),
			run: (a) => tvctl(a.mode === "toggle" ? ["fullscreen"] : ["fullscreen", String(a.mode)]),
		},
		{
			name: "status",
			description: "What is playing now: service, title, state, position, volume, subtitles; and the results on the home.",
			parameters: object({}),
			run: () => call(run, ["status"], (out) => condenseStatus(out, { titles: 30 })),
		},
		{
			name: "web_search",
			description:
				"Search the web: facts, news, schedules, or which title/song/channel the user means before search_media. Not for finding playable URLs (use search_media).",
			parameters: object({ query: string() }, ["query"]),
			run: (a) => webSearch(String(a.query), webModel),
		},
	];
}

/** What the player shows, without the position (which changes every second), for the model's context. */
export async function playerState(run: TvctlRun): Promise<string> {
	const result = await run(["status"]);
	if (!result.ok) return result.stderr.replace(/^error:\s*/, "").trim().slice(0, 200) || "unknown";
	return condenseStatus(result.stdout, { position: false });
}

/** Runs a tool call; errors become the tool's output so the model can say what went wrong. */
export async function runTool(tools: Tool[], name: string, argsJson: string): Promise<string> {
	const tool = tools.find((t) => t.name === name);
	if (tool === undefined) return `error: unknown tool ${name}`;
	try {
		const args = (argsJson ? JSON.parse(argsJson) : {}) as Args;
		return await tool.run(args);
	} catch (error) {
		return `error: ${(error as Error).message}`;
	}
}
