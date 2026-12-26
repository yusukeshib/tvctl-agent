process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildInstructions } from "../src/instructions.ts";
import { type Entry, Memory } from "../src/memory.ts";
import { parseSeen, Plays, reopen, watching } from "../src/plays.ts";
import { condenseSearch, createTools, runTool } from "../src/tools.ts";
import { LIMIT, Tree } from "../src/tree.ts";

const dir = () => mkdtempSync(join(tmpdir(), "mem-"));
const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 18, minute)).toISOString();

function logOf(entries: Entry[]): { memory: Memory; path: string; base: string } {
	const base = dir();
	const path = join(base, "conversation.jsonl");
	writeFileSync(path, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
	return { memory: new Memory(path), path, base };
}
const numbered = (n: number, text = (i: number) => `message ${i}`): Entry[] => Array.from({ length: n }, (_, i) => ({ date: at(i), role: "user", text: text(i) }));

test("recent keeps the latest messages whole, with ids and local times; long results are clipped", () => {
	const { memory } = logOf(numbered(3));
	assert.deepEqual(memory.recent(1000), { first: 0, text: "0|2026-12-25 13:00 user: message 0\n1|2026-12-25 13:01 user: message 1\n2|2026-12-25 13:02 user: message 2" });
	assert.deepEqual(memory.recent(40), { first: 2, text: "2|2026-12-25 13:02 user: message 2" });
	memory.add("result", "x".repeat(5000));
	assert.equal(memory.entries()[3].text.length, 2500);
	assert.ok(memory.recent(1000).text.length < 700);
});

test("an unreadable line keeps its place, so ids do not move", () => {
	const { memory, path } = logOf(numbered(1));
	appendFileSync(path, "{broken\n");
	memory.add("user", "after");
	assert.equal(memory.entries().length, 3);
	assert.match(memory.recent(1000).text, /\n2\|.* user: after$/);
});

test("search finds words in any order and width, by local day, newest first", () => {
	const { memory } = logOf([
		{ date: "2026-12-24T02:00:00.000Z", role: "user", text: "かりそめ天国 マツコ＆有吉" },
		{ date: "2026-12-25T18:00:00.000Z", role: "result", text: `${"前".repeat(500)} 有吉 かりそめ天国 ep1` },
		{ date: "2026-12-25T19:00:00.000Z", role: "user", text: "有吉のやつ" },
	]);
	assert.deepEqual(memory.search("有吉 かりそめ天国").split("\n").map((l) => l.split("|")[0]), ["1", "0"]);
	// The excerpt shows the match, not the start of a long result.
	assert.match(memory.search("ep1"), /有吉 かりそめ天国 ep1/);
	// 02:00 UTC on the 24th is the evening of the 23rd here.
	assert.match(memory.search("", { from: "2026-12-23", to: "2026-12-23" }), /^0\|2026-12-23 21:00/);
	assert.match(memory.search("有吉 存在しない"), /^\(no message has every word; these have 1 of 2\)/);
	assert.equal(memory.search("まったく無い"), "no matches");
	assert.throws(() => memory.search(""), /give a query or dates/);
	assert.throws(() => memory.search("x", { from: "昨日" }), /bad date/);
});

test("the tree joins short messages, summarizes long ones, and is kept", async () => {
	const { memory, base } = logOf(numbered(9, (i) => `${i}:${"あ".repeat(60)}`)); // ~190 bytes each
	const path = join(base, "summaries.jsonl");
	const calls: [string, string][] = [];
	const tree = new Tree(path, memory, async (a, b) => {
		calls.push([a, b]);
		return `sum${calls.length} ${"い".repeat(400)}`;
	});
	tree.kick();
	await tree.settled();
	// Pairs fit joined; 2 of level 2 and 1 of level 3 need the model. Message 8 has no sibling yet.
	assert.equal(calls.length, 3);
	const rows = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { l: number; text: string });
	assert.deepEqual(rows.map((r) => r.l), [1, 1, 1, 1, 2, 2, 3]);
	assert.ok(rows.every((r) => Buffer.byteLength(r.text) <= LIMIT));
	// Another run reads them instead of asking again.
	const again = new Tree(path, memory, async () => assert.fail("built twice"));
	again.kick();
	await again.settled();
	assert.match(again.view(9, 300), /^0\+8\|2026-12-25 13:00 sum3 /);
	// Another log's summaries are not used.
	const other = logOf([{ date: at(59), role: "user", text: "new" }, ...numbered(8)]);
	assert.match(new Tree(path, other.memory).view(8, 100), /not summarized yet/);
});

test("the view covers every message once, coarser when older, within its budget", async () => {
	const { memory, base } = logOf(numbered(1000));
	const tree = new Tree(join(base, "s.jsonl"), memory, async (a) => a.slice(0, 100));
	tree.kick();
	await tree.settled();
	for (const end of [0, 1, 7, 1000]) {
		const view = tree.view(end, 4000);
		assert.ok(view.length <= 4000);
		let next = 0;
		for (const line of view === "" ? [] : view.split("\n")) {
			const [, id, n] = /^(\d+)\+(\d+)\|/.exec(line) as RegExpExecArray;
			assert.equal(Number(id), next);
			next += Number(n);
		}
		assert.equal(next, end);
	}
	const sizes = tree.view(1000, 4000).split("\n").map((l) => Number(/\+(\d+)/.exec(l)?.[1]));
	assert.ok(sizes[0] > (sizes.at(-1) as number));
});

test("zoom opens a line down to the message", async () => {
	const { memory, base } = logOf(numbered(20));
	const tree = new Tree(join(base, "s.jsonl"), memory);
	assert.equal(tree.zoom(5, 1), "5|2026-12-25 13:05 user: message 5");
	assert.equal(tree.zoom(0, 8).split("\n").length, 8);
	assert.equal(tree.zoom(16, 16).split("\n").length, 4); // past the end of the log: nothing
	assert.match(tree.zoom(0, 16, 100), /^0\+8\|.*\n8\+8\|/);
	assert.throws(() => tree.zoom(3, 4), /bad line/);
	assert.throws(() => tree.zoom(0, 3), /bad line/);
	assert.throws(() => tree.zoom(20, 1), /no message 20/);
});

test("a failed summary does not break anything and is not retried at once", async () => {
	const { memory, base } = logOf(numbered(4, () => "あ".repeat(300)));
	let calls = 0;
	const tree = new Tree(join(base, "s.jsonl"), memory, async () => {
		calls++;
		throw new Error("429");
	});
	tree.kick();
	await tree.settled();
	const after = calls;
	tree.kick();
	await tree.settled();
	assert.equal(calls, after);
	assert.match(tree.view(4, 300), /not summarized yet/);
});

const status = (url: string, title: string, position: number, service = "youtube", duration = 2607) =>
	JSON.stringify({ service, player: { url, title, current_time: position, duration, state: "playing" } });

test("さっきのに戻して: the 12/25 case goes back to the show, past the videos that were on for seconds", async () => {
	const plays = new Plays(join(dir(), "plays.jsonl"));
	const seen = (minute: number, second: number, output: string) => plays.observe(parseSeen(output, new Date(Date.UTC(2026, 11, 25, 18, minute, second))) as never);
	const tver = "https://tver.jp/episodes/ep1";
	seen(22, 16, status(tver, "有吉自家製の梅干し", 4, "tver"));
	seen(31, 28, status(tver, "有吉自家製の梅干し", 555, "tver"));
	seen(31, 32, status("https://y/zelda1", "ゼルダ #1", 0));
	seen(31, 39, status("https://y/other", "別の動画", 0));
	seen(31, 53, status("https://y/zelda1", "ゼルダ #1", 0));
	const calls: string[][] = [];
	const run = watching(async (args) => {
		calls.push(args);
		return { ok: true, stdout: status(tver, "有吉自家製の梅干し", 555, "tver"), stderr: "" };
	}, plays);
	const { memory, base } = logOf([]);
	const tools = createTools(run, "m", [], undefined, { memory, plays, tree: new Tree(join(base, "s"), memory) });
	assert.match(await runTool(tools, "go_back", "{}"), /有吉自家製の梅干し/);
	assert.deepEqual(calls, [["open", tver, "--start", "555"]]);
	assert.match(await runTool(tools, "play_history", '{"query":"有吉"}'), /tver: "有吉自家製の梅干し", left at 9:15\/43:27 https:\/\/tver.jp\/episodes\/ep1/);
});

test("plays survive a restart with the place each was left", () => {
	const path = join(dir(), "plays.jsonl");
	const plays = new Plays(path);
	assert.equal(plays.previous(), undefined);
	const seen = (minute: number, output: string) => plays.observe(parseSeen(output, new Date(Date.UTC(2026, 11, 25, 18, minute))) as never);
	seen(0, status("a", "A", 0));
	seen(1, status("a", "A", 10)); // a small step: written when the item is left
	seen(5, status("b", "B", 0));
	const back = new Plays(path).previous();
	assert.equal(back?.url, "a");
	assert.equal(back?.position, 10);
	const play = { date: at(0), until: at(9), title: "t", duration: 100 };
	assert.deepEqual(reopen({ ...play, url: "u", service: "spotify", position: 50 }), ["open", "u"]);
	assert.deepEqual(reopen({ ...play, url: "u", service: "youtube", position: 95 }), ["open", "u"]);
	assert.equal(parseSeen('{"service":"tver","player":{"loaded":false,"url":"x","title":"TVer"}}'), undefined);
	assert.equal(parseSeen("not json"), undefined);
});

test("instructions carry the past and tell the agent to use it", () => {
	const text = buildInstructions({ recent: "9|r", history: "0+8|h", plays: "p" });
	assert.match(text, /Played last \(newest first\):\np\n/);
	assert.match(text, /zoom opens a line\):\n0\+8\|h\n/);
	assert.match(text, /The latest conversation \(from earlier sessions\):\n9\|r\n/);
	assert.match(text, /never say you cannot remember/);
});

test("condenseSearch shows what tells results apart", () => {
	const r = { kind: "title", title: "The Boys", url: "u", type: "series", published: "2019", availability: "Included with Prime", description: "d".repeat(200) };
	assert.equal(condenseSearch(JSON.stringify({ results: [r] })), `1. [title] The Boys (series, 2019, Included with Prime) u - ${"d".repeat(80)}…`);
	assert.match(condenseSearch('{"results":[{"kind":"video","title":"V","url":"u","latest":true}]}'), /newest of the channel/);
});
