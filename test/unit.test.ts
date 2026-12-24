import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { formatRecent } from "../src/memory.ts";
import { condense, condenseSearch, createTools, parseServices, runTool } from "../src/tools.ts";

const PLUGINS = JSON.stringify({
	external_dir: "/x",
	plugins: [
		{ name: "cast", description: "no search", search: null, region: null },
		{ name: "primevideo", description: "Prime Video", search: { kinds: ["title"], kind_filter: [], sites: ["jp"] }, region: null },
		{
			name: "spotify",
			description: "Spotify",
			search: { kinds: ["track", "album"], kind_filter: ["album", "track"], sites: [] },
			region: null,
		},
		{ name: "tver", description: "TVer", search: { kinds: ["series", "episode"], kind_filter: [], sites: [] }, region: { country: "jp" } },
		{
			name: "youtube",
			description: "YouTube",
			search: { kinds: ["video"], kind_filter: [], sites: [], sorts: ["relevance", "popular"] },
			region: null,
		},
	],
});
const services = parseServices(PLUGINS);

test("condense summarizes tvctl status", () => {
	const line = condense(
		JSON.stringify({
			service: "youtube",
			player: { title: "Me at the zoo", author: "jawed", state: "paused", current_time: 5.2, duration: 19, volume: 30, muted: false, subtitles: null, playback_rate: 1 },
			window: { fullscreen: true },
		}),
	);
	assert.equal(line, 'youtube: "Me at the zoo" by jawed; paused 0:05/0:19; volume 30; subtitles off; fullscreen');
});

test("condenseSearch lists results one per line", () => {
	const out = condenseSearch(
		JSON.stringify({
			results: [
				{ kind: "video", title: "News", url: "https://y/1", by: "NTV", live: true },
				{ kind: "video", title: "Talk", url: "https://y/3", by: "TED", published: "2019-05", duration: 3723, views: 1234 },
				{ kind: "track", title: "First Love", url: "https://s/2", by: "Hikaru Utada", duration: 257 },
				{
					kind: "episode",
					title: "後編",
					url: "https://t/4",
					by: "TBS",
					series: "水曜日のダウンタウン",
					published: "2026-12-23",
					available_until: "2027-01-20T23:59:59+09:00",
				},
			],
		}),
	);
	assert.equal(
		out,
		[
			"1. [video] News (NTV, LIVE now) https://y/1",
			"2. [video] Talk (TED, 2019-05, 1:02:03, 1234 views) https://y/3",
			"3. [track] First Love (Hikaru Utada, 4:17) https://s/2",
			"4. [episode] 後編 (TBS, 水曜日のダウンタウン, 2026-12-23, until 2027-01-20) https://t/4",
		].join("\n"),
	);
	assert.equal(condenseSearch('{"results":[]}'), "no results");
});

test("config defaults and overrides", () => {
	const empty = parseConfig("");
	assert.equal(empty.realtime.model, "gpt-realtime-2.1");
	assert.equal(empty.speech.duckLevel, 10);
	// Keys of older versions are ignored.
	const custom = parseConfig('[realtime]\nvoice = "cedar"\neagerness = "low"\n[audio]\nend_silence_ms = 350\n');
	assert.equal(custom.realtime.voice, "cedar");
	assert.equal(custom.realtime.eagerness, "low");
	assert.throws(() => parseConfig('[realtime]\neagerness = "huge"\n'));
});

test("formatRecent keeps the latest entries within the budget", () => {
	const lines = [1, 2, 3].map((i) => JSON.stringify({ date: `2026-11-12T01:0${i}:00.000Z`, role: "user", text: `t${i}` }));
	assert.equal(formatRecent([...lines, ""], 1000), "2026-11-12 01:01 user: t1\n2026-11-12 01:02 user: t2\n2026-11-12 01:03 user: t3");
	assert.equal(formatRecent(lines, 30), "2026-11-12 01:03 user: t3");
});

test("search_media is built from tvctl plugins", () => {
	assert.deepEqual(
		services.map((s) => s.name),
		["primevideo", "spotify", "tver", "youtube"],
	);
	const search = createTools(async () => ({ ok: true, stdout: "", stderr: "" }), "m", services).find((t) => t.name === "search_media");
	const props = (search?.parameters as { properties: Record<string, { enum?: unknown[] }> }).properties;
	assert.deepEqual(props.service?.enum, ["primevideo", "spotify", "tver", "youtube"]);
	assert.deepEqual(props.sort?.enum, ["popular"]);
	assert.match(search?.description ?? "", /youtube: YouTube; results: video; sort: popular \(default is relevance\)/);
	assert.deepEqual(props.kind?.enum, ["album", "track"]);
	assert.deepEqual(props.site?.enum, ["jp"]);
	assert.match(search?.description ?? "", /tver: TVer; results: series, episode; plays only from JP/);
	assert.equal(
		createTools(async () => ({ ok: true, stdout: "", stderr: "" }), "m", []).some((t) => t.name === "search_media"),
		false,
	);
});

test("tools map to tvctl argv and report errors", async () => {
	const calls: string[][] = [];
	const tools = createTools(async (args) => {
		calls.push(args);
		return args[0] === "open" ? { ok: false, stdout: "", stderr: "error: not logged in" } : { ok: true, stdout: '{"results":[]}', stderr: "" };
	}, "m", services);
	assert.equal(await runTool(tools, "search_media", '{"service":"spotify","query":"宇多田ヒカル","kind":"album"}'), "no results");
	assert.deepEqual(calls[0], ["search", "spotify", "宇多田ヒカル", "--limit", "5", "--kind", "album"]);
	await runTool(tools, "seek", '{"position":"+5m"}');
	assert.deepEqual(calls[1], ["forward", "5m"]);
	// site and kind go only to services that take them.
	await runTool(tools, "search_media", '{"service":"primevideo","query":"q","site":"jp","kind":"album"}');
	assert.deepEqual(calls[2], ["search", "primevideo", "q", "--limit", "5", "--site", "jp"]);
	await runTool(tools, "search_media", '{"service":"tver","query":"水曜日のダウンタウン","site":"jp"}');
	assert.deepEqual(calls[3], ["search", "tver", "水曜日のダウンタウン", "--limit", "5"]);
	assert.equal(await runTool(tools, "search_media", '{"service":"hulu","query":"q"}'), "error: unknown service hulu");
	// sort goes only to services that offer it.
	await runTool(tools, "search_media", '{"service":"youtube","query":"q","sort":"popular"}');
	assert.deepEqual(calls[4], ["search", "youtube", "q", "--limit", "5", "--sort", "popular"]);
	await runTool(tools, "search_media", '{"service":"spotify","query":"q","sort":"popular"}');
	assert.deepEqual(calls[5], ["search", "spotify", "q", "--limit", "5"]);
	assert.equal(await runTool(tools, "play", '{"url":"https://x"}'), "error: not logged in");
	assert.equal(await runTool(tools, "nope", "{}"), "error: unknown tool nope");
});
