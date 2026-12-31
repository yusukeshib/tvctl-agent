import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { condense, condenseSearch, createTools, parseServices, playerState, runTool } from "../src/tools.ts";

const PLUGINS = JSON.stringify({
	external_dir: "/x",
	plugins: [
		{ name: "cast", description: "no search", search: null, region: null },
		{ name: "primevideo", description: "Prime Video", search: { kinds: ["title"], kind_filter: [], sites: ["us", "jp"] }, region: null },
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
			"1. [video] News (NTV, LIVE now)",
			"2. [video] Talk (TED, 2019-05, 1:02:03, 1234 views)",
			"3. [track] First Love (Hikaru Utada, 4:17)",
			"4. [episode] 後編 (TBS, 水曜日のダウンタウン, 2026-12-23, until 2027-01-20)",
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
	assert.deepEqual(props.site?.enum, ["jp", "us"]);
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
	assert.deepEqual(calls[0], ["search", "spotify", "宇多田ヒカル", "--limit", "30", "--kind", "album"]);
	await runTool(tools, "seek", '{"position":"+5m"}');
	assert.deepEqual(calls[1], ["forward", "5m"]);
	// site and kind go only to services that take them.
	await runTool(tools, "search_media", '{"service":"primevideo","query":"q","site":"jp","kind":"album"}');
	assert.deepEqual(calls[2], ["search", "primevideo", "q", "--limit", "30", "--site", "jp"]);
	await runTool(tools, "search_media", '{"service":"tver","query":"水曜日のダウンタウン","site":"jp"}');
	assert.deepEqual(calls[3], ["search", "tver", "水曜日のダウンタウン", "--limit", "30"]);
	assert.equal(await runTool(tools, "search_media", '{"service":"hulu","query":"q"}'), "error: unknown service hulu");
	// sort goes only to services that offer it.
	await runTool(tools, "search_media", '{"service":"youtube","query":"q","sort":"popular"}');
	assert.deepEqual(calls[4], ["search", "youtube", "q", "--limit", "30", "--sort", "popular"]);
	await runTool(tools, "search_media", '{"service":"spotify","query":"q","sort":"popular"}');
	assert.deepEqual(calls[5], ["search", "spotify", "q", "--limit", "30"]);
	assert.equal(await runTool(tools, "play", '{"url":"https://x"}'), "error: not logged in");
	assert.equal(await runTool(tools, "nope", "{}"), "error: unknown tool nope");
});

test("results are played by their number on the screen", async () => {
	const calls: string[][] = [];
	let search: unknown = null;
	const run = async (args: string[]) => {
		calls.push(args);
		const results = [1, 2].map((n) => ({ kind: "episode", title: `t${n}`, url: `https://t/${String(args[2])}${n}` }));
		if (args[0] === "search") search = { service: args[1], query: args[2], results, total: 36, searching: false };
		return { ok: true, stdout: JSON.stringify(args[0] === "search" ? { results, total: 36 } : { home: true, service: null, player: null, search }), stderr: "" };
	};
	const tools = createTools(run, "m", services);
	assert.equal(await runTool(tools, "play", '{"result":1}'), "error: no search results on the screen; search first");
	assert.equal(await runTool(tools, "search_media", '{"service":"tver","query":"a"}'), "1. [episode] t1\n2. [episode] t2\n(2 of 36; all: true lists every one)");
	await runTool(tools, "play", '{"result":2,"search":"A"}');
	assert.deepEqual(calls.at(-1), ["open", "https://t/a2"]);
	assert.match(await runTool(tools, "search_media", '{"service":"tver","query":"b","all":true}'), /^1\. /);
	assert.equal(calls.at(-1)?.[4], "200");
	// A number of the search before it plays nothing else.
	assert.equal(await runTool(tools, "play", '{"result":2,"search":"a"}'), 'error: the screen now shows the results of "b", not of "a"; search again');
	await runTool(tools, "play", '{"result":1}');
	assert.deepEqual(calls.at(-1), ["open", "https://t/b1"]);
	assert.equal(await runTool(tools, "play", '{"result":99}'), "error: no result 99; the screen shows 2");
	assert.equal(await runTool(tools, "play", "{}"), "error: give result or url");
	await runTool(tools, "home", '{"on":false}');
	assert.deepEqual(calls.at(-1), ["home", "off"]);
	await runTool(tools, "clear_search", "{}");
	assert.deepEqual(calls.at(-1), ["search", "--clear"]);
});

test("the player state tells of the home and its results", async () => {
	const state = (v: unknown) => playerState(async () => ({ ok: true, stdout: JSON.stringify(v), stderr: "" }));
	const results = Array.from({ length: 12 }, (_, i) => ({ title: `t${i + 1}`, url: `u${i + 1}` }));
	const search = { service: "tver", query: "VIVANT", results, searching: false };
	const player = { title: "News", state: "playing", current_time: 5, volume: 30 };
	assert.equal(await state({ home: true, service: null, player: null, search: null }), "nothing is playing, the home is shown");
	assert.equal(await state({ home: false, service: "youtube", player, search }), 'youtube: "News"; playing; volume 30; subtitles off');
	assert.equal(
		await state({ home: true, service: "youtube", player, search }),
		'youtube: "News"; playing; volume 30; subtitles off; the home covers the video, which plays on; on the home, for play by number: search "VIVANT" on tver: 1. t1 2. t2 3. t3 4. t4 5. t5 6. t6 7. t7 8. t8 9. t9 10. t10 ... 12',
	);
	assert.match(await state({ home: true, player: null, open_error: "not logged in", search: { ...search, results: [], error: "boom" } }), /open failed: not logged in; search "VIVANT" on tver failed: boom/);
});
