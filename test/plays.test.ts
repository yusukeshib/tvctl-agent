process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInstructions } from "../src/instructions.ts";
import { Plays } from "../src/plays.ts";
import { condenseSearch, createTools, runTool } from "../src/tools.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 18, minute)).toISOString();

/** tvctl with these items in `recent` and `url` on the player. */
function tv(recent: object[], url?: string) {
	const calls: string[][] = [];
	const run = async (args: string[]) => {
		calls.push(args);
		const player = url === undefined ? null : { url, title: "t", state: "playing" };
		const answer = args[0] === "recent" ? { recent } : { home: player === null, service: player && "tver", player };
		return { ok: true, stdout: JSON.stringify(answer), stderr: "" };
	};
	const tools = createTools(run, "m", [], undefined, new Plays(run));
	return { calls, tools };
}
const ume = { url: "https://tver.jp/episodes/ep1", service: "tver", title: "有吉自家製の梅干し", by: "有吉の壁", position: 555, duration: 2607, start: 555, finished: false, started: Date.parse(at(22)) / 1000, until: Date.parse(at(31)) / 1000 };
const news = { ...ume, url: "https://y/news", service: "youtube", title: "ニュース", by: undefined, start: undefined, finished: true };

test("さっきのに戻して reopens what was watched before what is on, where it was left", async () => {
	const wrong = tv([ume, news], "https://y/zelda");
	await runTool(wrong.tools, "go_back", "{}");
	assert.deepEqual(wrong.calls.at(-1), ["open", ume.url, "--start", "555"]);
	const same = tv([ume, news], ume.url);
	await runTool(same.tools, "go_back", "{}");
	assert.deepEqual(same.calls.at(-1), ["open", news.url]);
	const stopped = tv([ume, news]);
	await runTool(stopped.tools, "go_back", "{}");
	assert.equal(stopped.calls.at(-1)?.[1], ume.url);
	assert.match(await runTool(tv([]).tools, "go_back", "{}"), /nothing was played before/);
});

test("play_history lists what was watched with the place it was left", async () => {
	const { tools } = tv([news, ume]);
	assert.equal(await runTool(tools, "play_history", '{"query":"有吉"}'), '2026-12-25 13:22-13:31 tver: "有吉自家製の梅干し" (有吉の壁), left at 9:15/43:27 https://tver.jp/episodes/ep1');
	assert.match(await runTool(tools, "play_history", "{}"), /^.*"ニュース", watched to the end https:\/\/y\/news\n.*梅干し/);
	assert.equal(await runTool(tools, "play_history", '{"query":"ない"}'), "no matches");
});

test("instructions carry what was played", () => {
	assert.match(buildInstructions({ plays: "p" }), /Played last \(newest first\):\np\n/);
});

test("condenseSearch shows what tells results apart", () => {
	const r = { kind: "title", title: "The Boys", url: "u", type: "series", published: "2019", availability: "Included with Prime", description: "d".repeat(200) };
	assert.equal(condenseSearch(JSON.stringify({ results: [r] })), `1. [title] The Boys (series, 2019, Included with Prime) - ${"d".repeat(80)}…`);
	assert.match(condenseSearch('{"results":[{"kind":"video","title":"V","url":"u","latest":true}]}'), /newest of the channel/);
});
