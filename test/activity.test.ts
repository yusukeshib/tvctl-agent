import assert from "node:assert/strict";
import { test } from "node:test";
import { Activity, describe, type Line } from "../src/activity.ts";

const tick = () => new Promise((r) => setImmediate(r));
function card() {
	const sent: Line[][] = [];
	return { sent, a: new Activity(async (lines) => void sent.push(lines)), texts: () => sent.at(-1)?.map((l) => `${l.state}: ${l.text}`) };
}

test("a request is one card, from the first sound to the result", async () => {
	const { a, texts } = card();
	a.listening();
	assert.deepEqual(texts(), ["busy: 聞いています…"]); // at once
	await tick();
	a.heard("TVerでビバンって検索して");
	await tick();
	assert.deepEqual(texts(), ["busy: TVerでビバンって検索して"]);
	const end = a.tool("search_media", '{"service":"tver","query":"B番"}');
	await tick();
	assert.deepEqual(texts(), ["done: TVerでビバンって検索して", "busy: TVerで「B番」を検索"]);
	end("1. [episode] a\n2. [episode] b");
	await tick();
	assert.deepEqual(texts(), ["done: TVerでビバンって検索して", "done: TVerで「B番」を検索 → 2件"]);
	a.tool("play", '{"result":1}')("error: the user only agreed");
	await tick();
	assert.equal(texts()?.at(-1), "failed: 1番を再生 → the user only agreed");
	a.listening();
	a.heard("止めて");
	await tick();
	assert.deepEqual(texts(), ["busy: 止めて"]);
	a.settled();
	await tick();
	assert.deepEqual(texts(), ["done: 止めて"]);
});

test("an ignored turn is told only when it may have been meant", async () => {
	const { a, sent, texts } = card();
	a.listening();
	a.ignored("番組のセリフ", "no request, while something plays", false);
	await tick();
	assert.deepEqual(sent.at(-1), []);
	a.listening();
	a.ignored("ビバン15やんね。", "no request, while something plays", true);
	await tick();
	assert.deepEqual(texts(), ["faint: ビバン15やんね。（無視: 再生中で、依頼に聞こえない）"]);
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

test("every call has words", () => {
	assert.equal(describe("seek", { position: "+30m" }).text, "位置を移動: +30m");
	assert.equal(describe("speed", { rate: 1.5 }).text, "speed: 1.5");
	assert.equal(describe("play", {}).text, "再生");
});

test("one request at a time: the one before is gone from the first sound on", async () => {
	const { a, sent, texts } = card();
	a.heard("停止。");
	a.tool("playback", '{"action":"pause"}')("ok");
	a.settled();
	await tick();
	assert.deepEqual(texts(), ["done: 停止。", "done: 一時停止"]);
	a.listening();
	await tick();
	assert.deepEqual(texts(), ["busy: 聞いています…"]);
	// It was noise: nothing comes back.
	a.ignored("", "empty", true);
	await tick();
	assert.deepEqual(sent.at(-1), []);
	// Ignored turns do not pile up either.
	for (const w of ["あれ。", "それ。"]) {
		a.listening();
		a.ignored(w, "x", true);
	}
	await tick();
	assert.deepEqual(texts(), ["faint: それ。（無視: x）"]);
});

test("noise while a request is worked on does not lose it", async () => {
	const { a, texts } = card();
	a.heard("ニュース検索して");
	const end = a.tool("search_media", '{"service":"tver","query":"ニュース"}');
	a.listening();
	await tick();
	assert.deepEqual(texts(), ["busy: 聞いています…"]);
	end("1. a");
	a.ignored("", "empty", true);
	await tick();
	assert.deepEqual(texts(), ["done: ニュース検索して", "done: TVerで「ニュース」を検索 → 1件"]);
});
