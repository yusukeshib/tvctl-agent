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
	const found = await later.use("recall", { query: "キューバ" });
	assert.match(found, /^newest first:\nsearched:\n\d{4}-\d\d-\d\d \d\d:\d\d youtube: "キューバ" -> .*\nconversation:\n\S+ \S+ user: キューバのニュースある\?\nRecords begin: watched never, the rest \S+\.$/);
	assert.match(await later.use("recall", { day: "2020-01-01" }), /^2020-01-01: nothing was watched, searched or said\. Records begin: .* Days with records: \d{4}-/);
});

test("recall: a day shows all parts, an empty part or word shows what there is, several days an overview", async () => {
	const path = file();
	const at = (iso: string) => Date.parse(`${iso}-05:00`);
	const said = (iso: string, text: string) => JSON.stringify({ t: at(iso), kind: "said", text });
	writeFileSync(path, [said("2026-12-29T20:00:00", "京都の旅館で露天風呂があるとこ知ってる?"), said("2026-12-30T21:00:00", "止めて"), JSON.stringify({ t: at("2026-12-30T21:01:00"), kind: "did", tool: "seek", args: { position: "-10" }, result: "ok" }), ""].join("\n"));
	const t = tv(path, [{ url: "https://x/a", service: "tver", title: "有吉の壁", finished: true, started: at("2026-12-30T19:00:00") / 1000, until: at("2026-12-30T20:00:00") / 1000 }]);
	t.journal.said("昨日何見た?");
	const day = await t.use("recall", { day: "2026-12-30" });
	assert.match(day, /^2026-12-30.*, newest first:\nwatched:\n.*有吉の壁.*https:\/\/x\/a\nconversation:\n.*止めて\nactions: 1 \(only/);
	assert.match(await t.use("recall", { day: "2026-12-30", only: "searched" }), /^nothing with "searched"; but there is \(watched 1, searched 0, conversation 1, actions 1\):\nwatched:\n.*有吉の壁/);
	assert.match(await t.use("recall", { day: "2026-12-30", query: "京都" }), /^nothing with the words "京都"; but there is .*\nwatched:/);
	t.journal.said("ダイビングできるかな");
	t.journal.answered("カリブ海側が有名だよ");
	t.journal.said("なんて答えたっけ");
	assert.match(await t.use("recall", { query: "ダイビング" }), /you: カリブ海側/);
	assert.match(await t.use("recall", { day: "2026-12-29", to: "2026-12-30" }), /newest first:\nwatched:\n.*https[^]*京都の旅館/);
	// Too much for one answer: by day.
	for (let i = 0; i < 31; i++) appendFileSync(path, `${said("2026-12-30T22:00:00", "はい")}\n`);
	const long = tv(path, [{ url: "https://x/a", service: "tver", title: "有吉の壁", finished: true, started: at("2026-12-30T19:00:00") / 1000, until: at("2026-12-30T20:00:00") / 1000 }]);
	const days = await long.use("recall", { day: "2026-12-29", to: "2026-12-30" });
	assert.match(days, /by day, newest first .*\n2026-12-30 Wed \(watched 1, .*\n  watched: 有吉の壁\n  user said: 止めて \/ はい\n2026-12-29 Tue .*\n  user said: 京都の旅館/);
	assert.doesNotMatch(days, /https/);
	assert.doesNotMatch(await t.use("recall"), /なんて答えたっけ/);
});

test("entries older than 30 days are forgotten, also in the file", () => {
	const path = file();
	const day = 24 * 60 * 60_000;
	const line = (days: number, text: string) => `${JSON.stringify({ t: Date.now() - days * day, kind: "answered", text })}\n`;
	writeFileSync(path, line(31, "old") + line(29, "new"));
	assert.deepEqual(new Journal(path).all().map((e) => e.kind === "answered" && e.text), ["new"]);
	assert.doesNotMatch(readFileSync(path, "utf8"), /old/);
});

test("an unreadable journal is reported, left alone, and does not stop the agent", () => {
	const problems: string[] = [];
	const journal = new Journal(mkdtempSync(join(tmpdir(), "journal-")), (m) => problems.push(m));
	journal.answered("止めたよ");
	assert.equal(journal.all().length, 1);
	assert.equal(problems.length, 1);
});

test("going back in time never opens another video", async () => {
	for (const said of [["さっきのシーンもう一回見たい"], ["10秒戻って"], ["あと10秒戻って。"], ["一分戻って。"], ["ちょっと戻して"], ["一歩戻って。"], ["プ戻ってって言ってんねんで。何を戻してんの?", "なんで?", "一分戻って。"]]) {
		assert.match(notGoingBack(said) ?? "", /seek/, said[0]);
	}
	for (const said of [["OK。", "私はどうするの?"], ["わあ。"], ["デイ10の再生して。"]]) assert.match(notGoingBack(said) ?? "", /did not ask/, said[0]);
	for (const said of [["戻して。"], ["さっきのに戻して。"], ["ちょっとさっきのに戻して。"], ["見てたのに今の動画。", "止め、変えた?戻して。"], ["さっきの動画に戻して", "10秒戻って"], ["これじゃなくて前見てたほう。"], ["元に戻して"], []]) {
		assert.equal(notGoingBack(said), undefined, said[0]);
	}
	const t = tv(file(), [{ url: "https://x/old", service: "tver", title: "old", finished: false, started: 1, until: 2 }]);
	t.journal.said("一分戻って。");
	assert.match(await t.use("go_back"), /^error: .*seek/);
	assert.equal(t.calls.some((c) => c[0] === "open"), false);
});

test("止めて pauses, also when the model chose to stop", async () => {
	const t = tv();
	t.journal.said("止めて");
	await t.use("playback", { action: "stop" });
	assert.deepEqual(t.calls.at(-1), ["pause"]);
	t.journal.said("終了して");
	await t.use("playback", { action: "stop" });
	assert.deepEqual(t.calls.at(-1), ["stop"]);
});

test("recent gives the last entries of the conversation in order", () => {
	const path = file();
	writeFileSync(path, `${JSON.stringify({ t: Date.now() - 600_000, kind: "said", text: "古い" })}\n`);
	const journal = new Journal(path);
	journal.said("ドッキリ大晦日って検索して");
	journal.did("search_media", { service: "tver", query: "ドッキリ大晦日" }, "no results");
	journal.answered("見つからなかったよ");
	const lines = ["user: ドッキリ大晦日って検索して", 'you did: search_media {"service":"tver","query":"ドッキリ大晦日"} -> no results', "you: 見つからなかったよ"];
	assert.equal(journal.recent(300, 16), lines.join("\n"));
	assert.equal(journal.recent(300, 2), lines.slice(1).join("\n"));
});

test("play refuses when the user only agreed after a search", async () => {
	const { calls, journal, use } = tv();
	journal.said("ティーバーでビバンって検索して。");
	await use("search_media", { service: "tver", query: "ビバン" });
	journal.said("そう。");
	assert.match(await use("play", { result: 1, search: "ビバン" }), /^error: .*only agreed/);
	assert.equal(calls.some((c) => c[0] === "open"), false);
	journal.said("1番。");
	assert.doesNotMatch(await use("play", { result: 1, search: "ビバン" }), /^error/);
	assert.equal(calls.some((c) => c[0] === "open"), true);
});
