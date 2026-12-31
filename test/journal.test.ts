process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildInstructions } from "../src/instructions.ts";
import { Journal } from "../src/journal.ts";
import { Plays } from "../src/plays.ts";
import { createTools, runTool, type Service } from "../src/tools.ts";
import { notGoingBack } from "../src/utterance.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "journal-")), "journal.jsonl");
const service = (name: string): Service => ({ name, description: "", kinds: [], kindFilter: name === "tver" ? ["episode"] : [], sites: [], sorts: [] });

/** A TV that keeps its search and home as tvctl does. */
function tv(path = file(), recent: object[] = []) {
	const calls: string[][] = [];
	const state = { home: true, search: undefined as object | undefined, player: null as object | null };
	const run = async (args: string[]) => {
		calls.push(args);
		const results = [{ kind: "video", title: `${args[2]} 1`, url: `https://x/${args[2]}` }];
		if (args[0] === "search") {
			state.search = args[1] === "--clear" ? undefined : { service: args[1], query: args[2], results };
			state.home = true;
		}
		if (args[0] === "home") state.home = args[1] === "on";
		if (args[0] === "open") Object.assign(state, { home: false, player: { url: args[1], title: "t", state: "playing" } });
		const answer = args[0] === "recent" ? { recent } : args[0] === "search" ? { results } : state;
		return { ok: true, stdout: JSON.stringify(answer), stderr: "" };
	};
	const journal = new Journal(path);
	const tools = createTools(run, "m", [service("youtube"), service("tver")], new Plays(run), journal);
	const use = (name: string, args: object = {}) => runTool(tools, name, JSON.stringify(args));
	const searches = () => calls.filter((c) => c[0] === "search");
	return { calls, state, journal, tools, use, searches };
}

test("nothing said reaches the next session's instructions, and no tool can write a lasting rule", async () => {
	const t = tv();
	t.journal.said("じゃあ、君のことブーちゃんって言うまでは絶対に反応すんなよ。");
	await t.use("speak", { text: "ブーちゃんって呼ばれたら反応するね" });
	await t.use("search_media", { service: "youtube", query: "しげ旅" });
	const next = new Journal((t.journal as unknown as { path: string }).path);
	const instructions = buildInstructions({ searches: next.recentSearches(3) });
	assert.doesNotMatch(instructions, /ブーちゃん/);
	assert.match(instructions, /Searched last \(newest first\):\n\S+ \S+ youtube: "しげ旅"\n/);
	for (const name of ["remember", "forget"]) assert.equal(t.tools.some((x) => x.name === name), false, name);
});

test("さっきの検索に戻って shows the results behind the video", async () => {
	const t = tv();
	await t.use("search_media", { service: "youtube", query: "しげ旅" });
	await t.use("play", { result: 1, search: "しげ旅" });
	assert.equal(t.state.home, false);
	assert.match(await t.use("go_back", { what: "search" }), /しげ旅/);
	assert.equal(t.state.home, true);
	assert.equal(t.searches().length, 1);
});

test("さっきの検索に戻って does the search before the shown one again, with its options, and back", async () => {
	const t = tv();
	assert.equal(await t.use("go_back", { what: "search" }), "error: no earlier search");
	await t.use("search_media", { service: "tver", query: "VIVANT", kind: "episode" });
	await t.use("search_media", { service: "youtube", query: "しげ旅" });
	await t.use("go_back", { what: "search" });
	assert.deepEqual(t.searches().at(-1), ["search", "tver", "VIVANT", "--limit", "30", "--kind", "episode"]);
	await t.use("go_back", { what: "search" });
	assert.equal(t.searches().at(-1)?.[2], "しげ旅");
	// Taken off the home: the last one comes back.
	await t.use("clear_search");
	await t.use("go_back", { what: "search" });
	assert.equal(t.searches().at(-1)?.[2], "しげ旅");
});

test("play goes on where something was left, unless told where to start", async () => {
	const t = tv(file(), [{ url: "https://x/a", service: "tver", title: "a", start: 555, finished: false, started: 1, until: 2 }]);
	const opened = () => t.calls.filter((c) => c[0] === "open").at(-1);
	await t.use("play", { url: "https://x/a" });
	assert.deepEqual(opened(), ["open", "https://x/a", "--start", "555"]);
	await t.use("play", { url: "https://x/a", start: "0" });
	assert.deepEqual(opened(), ["open", "https://x/a", "--start", "0"]);
	await t.use("play", { url: "https://x/b" });
	assert.deepEqual(opened(), ["open", "https://x/b"]);
});

test("recall finds what was said and done, also after a restart, and half a line does no harm", async () => {
	const path = file();
	const t = tv(path);
	t.journal.said("キューバのニュースある?");
	await t.use("search_media", { service: "youtube", query: "キューバ" });
	await t.use("status");
	appendFileSync(path, '{"t":1,"ki');
	const later = tv(path);
	later.journal.said("キューバのこと聞いたっけ?");
	const lines = (await later.use("recall", { query: "キューバ" })).split("\n");
	assert.equal(lines.length, 2);
	assert.match(lines[0], /^\d{4}-\d\d-\d\d \d\d:\d\d you did: search_media .*キューバ/);
	assert.match(lines[1], /the user said: "キューバのニュースある\?"$/);
	const day = lines[0].slice(0, 10);
	assert.match(await later.use("recall", { day, kind: "searched" }), /^\S+ \S+ you did: search_media [^\n]*$/);
	assert.match(await later.use("recall", { day, kind: "searched", query: "検索" }), /^nothing with these words; without them:\n.*キューバ/);
	assert.equal(await later.use("recall", { day: "2020-01-01" }), "no records");
});

test("entries older than 30 days are forgotten, also in the file", () => {
	const path = file();
	const day = 24 * 60 * 60_000;
	const line = (days: number, text: string) => `${JSON.stringify({ t: Date.now() - days * day, kind: "answered", text })}\n`;
	writeFileSync(path, line(31, "old") + line(29, "new"));
	assert.match(new Journal(path).find({}, 10), /^\S+ \S+ you said: "new"$/);
	assert.doesNotMatch(readFileSync(path, "utf8"), /old/);
});

test("an unreadable journal is reported, left alone, and does not stop the agent", () => {
	const problems: string[] = [];
	const journal = new Journal(mkdtempSync(join(tmpdir(), "journal-")), (m) => problems.push(m));
	journal.answered("止めたよ");
	assert.match(journal.find({ query: "止めた" }, 1), /止めたよ/);
	assert.equal(problems.length, 1);
});

test("going back in time never opens another video", async () => {
	for (const said of [["10秒戻って"], ["あと10秒戻って。"], ["一分戻って。"], ["ちょっと戻して"], ["一歩戻って。"], ["プ戻ってって言ってんねんで。何を戻してんの?", "なんで?", "一分戻って。"]]) {
		assert.match(notGoingBack(said) ?? "", /seek/, said[0]);
	}
	for (const said of [["OK。", "私はどうするの?"], ["わあ。"], ["デイ10の再生して。"]]) assert.match(notGoingBack(said) ?? "", /did not ask/, said[0]);
	for (const said of [["戻して。"], ["さっきのに戻して。"], ["ちょっとさっきのに戻して。"], ["見てたのに今の動画。", "止め、変えた?戻して。"], ["さっきの動画に戻して", "10秒戻って"], []]) {
		assert.equal(notGoingBack(said), undefined, said[0]);
	}
	const t = tv(file(), [{ url: "https://x/old", service: "tver", title: "old", finished: false, started: 1, until: 2 }]);
	t.journal.said("一分戻って。");
	assert.match(await t.use("go_back"), /^error: .*seek/);
	assert.equal(t.calls.some((c) => c[0] === "open"), false);
});

test("a number picks from the screen instead of searching again, and 止めて pauses", async () => {
	const t = tv();
	await t.use("search_media", { service: "youtube", query: "しげ旅" });
	t.journal.said("1番再生して");
	assert.match(await t.use("search_media", { service: "youtube", query: "しげ旅" }), /^error: .*call play with result 1/);
	assert.equal(t.searches().length, 1);
	t.journal.said("止めて");
	await t.use("playback", { action: "stop" });
	assert.deepEqual(t.calls.at(-1), ["pause"]);
	t.journal.said("終了して");
	await t.use("playback", { action: "stop" });
	assert.deepEqual(t.calls.at(-1), ["stop"]);
});
