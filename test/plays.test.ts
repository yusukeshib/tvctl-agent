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
	const tools = createTools(run, "m", [], new Plays(run));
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

test("recall lists what was watched with the place it was left", async () => {
	const { tools } = tv([news, ume]);
	const watched = async (args: string) => (await runTool(tools, "recall", args)).split("\n");
	assert.equal((await watched('{"query":"有吉"}'))[2], '2026-12-25 13:22-13:31 tver: "有吉自家製の梅干し" (有吉の壁), left at 9:15/43:27 https://tver.jp/episodes/ep1');
	assert.match((await watched("{}")).join("\n"), /^newest first:\nwatched:\n.*"ニュース", watched to the end https:\/\/y\/news\n.*梅干し/);
	assert.match((await watched('{"query":"ない"}'))[0], /^nothing with the words "ない"; but there is \(watched 2,/);
});

test("instructions carry what was played", () => {
	assert.match(buildInstructions({ plays: "p" }), /Played last \(newest first\):\np\n/);
});

test("condenseSearch shows what tells results apart", () => {
	const r = { kind: "title", title: "The Boys", url: "u", type: "series", published: "2019", availability: "Included with Prime", description: "d".repeat(200) };
	assert.equal(condenseSearch(JSON.stringify({ results: [r] })), `1. [title] The Boys (series, 2019, Included with Prime) - ${"d".repeat(80)}…`);
	assert.match(condenseSearch('{"results":[{"kind":"video","title":"V","url":"u","latest":true}]}'), /newest of the channel/);
});

test("condenseSearch marks the latest one, whatever the order", () => {
	const list = (dates: string[]) => condenseSearch(JSON.stringify({ results: dates.map((published) => ({ kind: "episode", title: "e", published })) }));
	assert.match(list(["2026-10-07", "2026-12-23", "2026-12-09"]), /^1[^\n]*07\)\n2[^\n]*NEWEST of these\)\n3[^\n]*09\)$/);
	assert.doesNotMatch(list(["2026-10-07"]), /NEWEST/);
});
