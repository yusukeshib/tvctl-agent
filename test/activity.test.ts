import assert from "node:assert/strict";
import { test } from "node:test";
import { Activity, type Line } from "../src/activity.ts";

const tick = () => new Promise((r) => setImmediate(r));
function card() {
	const sent: Line[][] = [];
	return { sent, a: new Activity(async (lines) => void sent.push(lines)), texts: () => sent.at(-1)?.map((l) => `${l.state}: ${l.text}`) };
}

test("always one line, the newest thing, from the first sound to the result", async () => {
	const { a, sent, texts } = card();
	const now = async (want: string[]) => {
		await tick();
		assert.deepEqual(texts(), want);
	};
	a.listening();
	assert.deepEqual(texts(), ["busy: 聞いています…"]); // at once
	a.heard("TVerでビバンって検索して");
	await now(["busy: TVerでビバンって検索して"]);
	const end = a.tool("search_media", '{"service":"tver","query":"B番"}');
	a.command(["search", "tver", "B番", "--limit", "30", "--kind", "episode"]);
	a.command(["status"]); // only reads
	await now(["busy: search tver B番 --kind episode"]);
	end("1. [episode] a\n2. [episode] b");
	await now(["done: search tver B番 --kind episode"]); // no result: the screen shows it
	a.tool("play", '{"result":1}')("error: the user only agreed"); // refused before a command ran
	await now(["failed: play 1: the user only agreed"]);
	const seek = a.tool("seek", '{"position":"+30m"}');
	a.command(["forward", "30m"]);
	seek("error: nothing is playing");
	await now(["failed: forward 30m: nothing is playing"]);
	a.tool("web_search", '{"query":"VIVANT"}')("found");
	await now(["done: web_search VIVANT"]);
	a.listening();
	await now(["busy: 聞いています…"]);
	a.heard("止めて");
	a.settled();
	await now(["done: 止めて"]);
	assert.ok(sent.every((lines) => lines.length <= 1));
});

test("an ignored turn is told only when it may have been meant; what is over does not come back", async () => {
	const { a, sent, texts } = card();
	a.heard("停止。");
	a.settled();
	a.listening();
	a.ignored("番組のセリフ", "no request, while something plays", false);
	await tick();
	assert.deepEqual(sent.at(-1), []);
	a.listening();
	a.ignored("ビバン15やんね。", "no request, while something plays", true);
	await tick();
	assert.deepEqual(texts(), ["faint: ビバン15やんね。（無視: 再生中で、依頼に聞こえない）"]);
});

test("noise while something is worked on does not lose it", async () => {
	const { a, texts } = card();
	a.heard("ニュース検索して");
	const end = a.tool("search_media", '{"service":"tver","query":"ニュース"}');
	a.command(["search", "tver", "ニュース"]);
	a.listening();
	await tick();
	assert.deepEqual(texts(), ["busy: 聞いています…"]);
	end("1. a");
	a.ignored("", "empty", true);
	await tick();
	assert.deepEqual(texts(), ["done: search tver ニュース"]);
});

test("a slow TV gets the last state only, in order, and a failing one stops nothing", async () => {
	const sent: Line[][] = [];
	let free = () => {};
	const a = new Activity((lines) => {
		sent.push(lines);
		return new Promise((_, reject) => (free = () => reject(new Error("no TV"))));
	});
	a.heard("1");
	a.heard("2");
	a.heard("3");
	assert.equal(sent.length, 1);
	free();
	await tick();
	assert.deepEqual(sent.map((l) => l[0].text), ["1", "3"]);
});
