import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildInstructions } from "../src/instructions.ts";
import { Memory } from "../src/memory.ts";
import { Notes } from "../src/notes.ts";
import { heardPart, rateLimitWait, Realtime } from "../src/realtime.ts";
import { cut } from "../src/text.ts";
import { createTools, playerState, runTool, type Tool } from "../src/tools.ts";
import { judgeUtterance } from "../src/utterance.ts";

test("judgeUtterance drops noise and fillers, keeps requests", () => {
	for (const noise of ["안녕하세요.", "Başlı.", "beginner", "ええ。", "お。", "うん", "  ", "Agrađe."]) {
		assert.equal(judgeUtterance(noise, "ja").answer, false, noise);
	}
	for (const request of ["次の曲。", "ちょっと、YouTube止めて。", "これ何なん?", "play some lo-fi music", "止"]) {
		assert.equal(judgeUtterance(request, "ja").answer, true, request);
	}
	assert.equal(judgeUtterance("beginner", "en").answer, true);
});

test("heardPart keeps what was heard of an interrupted answer", () => {
	assert.equal(heardPart("止めたよ。", 1), "止めたよ。");
	assert.equal(heardPart("あいうえおかきくけこ", 0.3), "あいう…（ここで遮られた）");
	assert.equal(heardPart("あいうえお", 0), "");
});

test("notes are kept, numbered, deduplicated and removable", async () => {
	const notes = new Notes(join(mkdtempSync(join(tmpdir(), "notes-")), "notes.txt"));
	const tools = createTools(async () => ({ ok: true, stdout: "{}", stderr: "" }), "m", [], notes);
	assert.equal(await runTool(tools, "remember", '{"note":"返事は最小限にする"}'), "1. 返事は最小限にする");
	await runTool(tools, "remember", '{"note":"返事は最小限にする"}');
	assert.equal(await runTool(tools, "remember", '{"note":"ドラマは字幕付き"}'), "1. 返事は最小限にする\n2. ドラマは字幕付き");
	assert.equal(await runTool(tools, "forget", '{"number":1}'), "1. ドラマは字幕付き");
	assert.equal(await runTool(tools, "remember", '{"note":"ドラマは字幕なし","replaces":1}'), "1. ドラマは字幕なし");
	await runTool(tools, "remember", '{"note":"ドラマは字幕付き","replaces":1}');
	assert.equal(await runTool(tools, "forget", '{"number":5}'), "error: no note 5");
	assert.match(buildInstructions({ notes: notes.list() }), /The user's notes \(always follow them\):\n1\. ドラマは字幕付き/);
});

test("playerState leaves out the position", async () => {
	const status = JSON.stringify({ service: "spotify", player: { title: "結び", state: "playing", current_time: 12, duration: 200, volume: 50, subtitles: null } });
	assert.equal(await playerState(async () => ({ ok: true, stdout: status, stderr: "" })), 'spotify: "結び"; playing; volume 50; subtitles off');
	assert.equal(await playerState(async () => ({ ok: false, stdout: "", stderr: "error: no player is open" })), "no player is open");
});

type Sent = Record<string, unknown>;

/** A Realtime session on a fake socket: returns what it sent. */
function session(state: () => Promise<string> | string, tools: Tool[] = [], instructions = () => "") {
	const dir = mkdtempSync(join(tmpdir(), "rt-"));
	const memory = new Memory(join(dir, "conversation.jsonl"));
	const sent: Sent[] = [];
	const rt = new Realtime(
		{
			model: "m",
			voice: "v",
			eagerness: "auto",
			noiseReduction: "near_field",
			transcribeModel: "t",
			language: "ja",
			instructions,
			tools,
			memory,
			playerState: async () => state(),
		},
		{ audio() {}, end() {}, stop() {} },
	);
	const internal = rt as unknown as { ws: unknown; handle(e: Sent): void; startSession(): void };
	internal.ws = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(JSON.parse(data) as Sent), close: () => sent.push({ type: "(closed)" }) };
	const memoryLines = () =>
		readFileSync(join(dir, "conversation.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => (JSON.parse(l) as { role: string; text: string }).text);
	const types = () => sent.map((e) => String(e.type));
	return { rt, sent, types, handle: (e: Sent) => internal.handle(e), newSession: () => internal.startSession(), memoryLines };
}

const tick = async (n = 3) => {
	for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};
const turn = (id: string, transcript: string) => ({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript });

test("noise is deleted from the conversation and gets no response", async () => {
	const s = session(() => "x");
	s.handle(turn("u0", "안녕하세요."));
	await tick();
	assert.deepEqual(s.sent, [{ type: "conversation.item.delete", item_id: "u0" }]);
	s.rt.close();
});

test("a meant turn gets the player state (when changed) and one response; turns meanwhile are queued once", async () => {
	let state = 'spotify: "結び"; playing';
	const s = session(() => state);
	s.handle(turn("u1", "次の曲。"));
	// Arrives while the player state is looked up: the coming response includes it.
	s.handle(turn("u2", "やっぱり止めて"));
	await tick();
	assert.deepEqual(s.types(), ["conversation.item.create", "response.create"]);
	assert.equal((s.sent[0].item as { content: { text: string }[] }).content[0].text, 'Player now: spotify: "結び"; playing');
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [] } });
	await tick();
	assert.deepEqual(s.types(), ["conversation.item.create", "response.create"]);

	// A turn during a response waits for it; the same state is not repeated.
	s.sent.length = 0;
	s.handle(turn("u3", "音量下げて"));
	await tick();
	s.handle({ type: "response.created", response: { id: "r2" } });
	s.handle(turn("u4", "もうちょっと"));
	await tick();
	assert.deepEqual(s.types(), ["response.create"]);
	s.handle({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
	await tick();
	assert.deepEqual(s.types(), ["response.create", "response.create"]);

	state = "no player is open";
	s.sent.length = 0;
	s.handle({ type: "response.done", response: { id: "r3", status: "completed", output: [] } });
	s.handle(turn("u5", "何か流して"));
	await tick();
	assert.deepEqual(s.types(), ["conversation.item.create", "response.create"]);
	assert.deepEqual(s.memoryLines(), ["次の曲。", "やっぱり止めて", "音量下げて", "もうちょっと", "何か流して"]);
	s.rt.close();
});

test("tool results continue through a fresh player state, refresh changed instructions, and absorb queued turns", async () => {
	let state = "paused";
	let notes = "none";
	const tool: Tool = {
		name: "remember",
		description: "",
		parameters: {},
		changesInstructions: true,
		run: async () => {
			notes = "1. 返事は最小限";
			state = "playing";
			return notes;
		},
	};
	const s = session(() => state, [tool], () => `notes: ${notes}`);
	s.handle(turn("u1", "返事は最小限にして"));
	await tick();
	s.handle({ type: "response.created", response: { id: "r1" } });
	s.sent.length = 0;
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "remember", call_id: "c1", arguments: "{}" }] } });
	s.handle(turn("u2", "あと字幕も")); // during the tool run
	await tick(6);
	assert.deepEqual(s.types(), ["conversation.item.create", "session.update", "conversation.item.create", "response.create"]);
	assert.equal((s.sent[1].session as { instructions: string }).instructions, "notes: 1. 返事は最小限");
	// What the tool answered is in the log, not only that it was called.
	assert.deepEqual(s.memoryLines(), ["返事は最小限にして", "remember {}", "あと字幕も", "1. 返事は最小限"]);
	assert.equal((s.sent[2].item as { content: { text: string }[] }).content[0].text, "Player now: playing");
	s.handle({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
	await tick();
	assert.equal(s.types().filter((t) => t === "response.create").length, 1);
	s.rt.close();
});

test("look-ups in the log are not logged", async () => {
	const tool: Tool = { name: "search_history", description: "", parameters: {}, readsLog: true, run: async () => "old" };
	const s = session(() => "x", [tool]);
	s.handle(turn("u1", "前に何見た?"));
	await tick();
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "search_history", call_id: "c1", arguments: "{}" }] } });
	await tick(6);
	const lines = s.memoryLines();
	s.rt.close();
	assert.deepEqual(lines, ["前に何見た?"]);
});

test("a new session starts idle even if the old one dropped mid-response", async () => {
	const s = session(() => "x");
	s.handle(turn("u1", "次の曲"));
	await tick();
	s.newSession(); // the socket closed before response.done
	s.sent.length = 0;
	s.handle(turn("u2", "止めて"));
	await tick();
	assert.deepEqual(s.types(), ["conversation.item.create", "response.create"]);
	s.rt.close();
});

test("an interrupted answer is remembered only as far as it was heard, counting audio that arrived later", async () => {
	const s = session(() => "x");
	const half = Buffer.alloc(24_000).toString("base64"); // 0.5 s
	s.handle({ type: "response.output_audio.delta", item_id: "a1", content_index: 0, delta: half });
	s.rt.stopped("a1", 300);
	// Not played, but it makes the answer 1 s long.
	s.handle({ type: "response.output_audio.delta", item_id: "a1", content_index: 0, delta: half });
	s.handle({ type: "response.output_audio_transcript.done", item_id: "a1", transcript: "あいうえおかきくけこ" });
	s.handle({ type: "response.done", response: { id: "r1", status: "cancelled", output: [{ type: "message", id: "a1" }] } });
	s.handle({ type: "response.output_audio.delta", item_id: "a2", content_index: 0, delta: half });
	s.handle({ type: "response.output_audio.done", item_id: "a2" });
	s.rt.spoken("a2");
	s.handle({ type: "response.output_audio_transcript.done", item_id: "a2", transcript: "止めたよ。" });
	assert.deepEqual(s.memoryLines(), ["あいう…（ここで遮られた）", "止めたよ。"]);
	s.rt.close();
});

test("notes read errors other than a missing file are not treated as no notes", () => {
	const dir = mkdtempSync(join(tmpdir(), "notes-"));
	const notes = new Notes(dir); // a directory: reading fails with EISDIR
	assert.throws(() => notes.add("x"));
	assert.deepEqual(new Notes(join(dir, "missing.txt")).list(), []);
});

test("script heuristics apply to Japanese only", () => {
	assert.equal(judgeUtterance("안녕하세요, 볼륨 낮춰 줘", "ko").answer, true);
	assert.equal(judgeUtterance("안녕하세요.", "ja").answer, false);
});

test("answers and actions are silent, only speak is heard", async () => {
	const tools = createTools(async () => ({ ok: true, stdout: "{}", stderr: "" }), "m", []);
	const s = session(() => "x", tools);
	const done = (id: string, name?: string, args = "{}") =>
		s.handle({ type: "response.done", response: { id, status: "completed", output: name ? [{ type: "function_call", name, call_id: id, arguments: args }] : [] } });
	const creates = () => s.sent.filter((e) => e.type === "response.create").map((e) => e.response);
	s.handle(turn("u1", "黙って"));
	await tick();
	const text = { output_modalities: ["text"] };
	assert.deepEqual(creates(), [text]);
	s.handle({ type: "response.output_text.done", item_id: "a0", text: "了解" });
	done("r1");
	await tick();
	assert.equal(creates().length, 1);
	s.handle(turn("u2", "止めて"));
	await tick();
	done("r2", "playback", '{"action":"pause"}');
	await tick(6);
	assert.deepEqual(creates().slice(1), [text, text]);
	s.handle({ type: "response.output_text.done", item_id: "a1", text: "止めたよ" });
	done("r3");
	s.handle(turn("u3", "これ何?"));
	await tick();
	done("r4", "speak", '{"text":"VIVANTだよ"}');
	await tick(6);
	const spoken = creates().at(-1) as { instructions: string; tool_choice: string };
	assert.match(spoken.instructions, /VIVANTだよ/);
	assert.equal(spoken.tool_choice, "none");
	done("r5");
	await tick();
	assert.equal(creates().length, 5);
	assert.equal(s.memoryLines().includes("止めたよ"), false);
	assert.equal(s.memoryLines().includes("了解"), false);
	s.rt.close();
});

const refusal = (wait: string) => ({ type: "failed", error: { type: "tokens", code: "rate_limit_exceeded", message: `Rate limit reached: Limit 200000. Please try again in ${wait}. Visit https://platform.openai.com` } });

test("rateLimitWait reads the wait from the refusal", () => {
	assert.equal(rateLimitWait(refusal("2.993s")), 3193);
	assert.equal(rateLimitWait(refusal("450ms")), 650);
	assert.equal(rateLimitWait(refusal("90s")), 20_000);
	assert.equal(rateLimitWait({ error: { code: "rate_limit_exceeded" } }), 2200);
	assert.equal(rateLimitWait({ error: { code: "server_error" } }), undefined);
	assert.equal(rateLimitWait(undefined), undefined);
});

test("a turn refused by the rate limit is answered after the wait, together with turns of meanwhile", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const s = session(() => "x");
	const creates = () => s.types().filter((x) => x === "response.create").length;
	const refuse = () => s.handle({ type: "response.done", response: { id: "r", status: "failed", status_details: refusal("2s"), output: [] } });
	s.handle(turn("u1", "1番再生して"));
	await tick();
	refuse();
	s.handle(turn("u2", "1番")); // said again while waiting
	await tick();
	assert.equal(creates(), 1);
	t.mock.timers.tick(2200);
	await tick();
	assert.equal(creates(), 2);
	s.handle({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
	await tick();
	assert.equal(creates(), 2);

	// Refused for good: it stops asking, and the next turn works.
	s.handle(turn("u3", "止めて"));
	await tick();
	for (let i = 0; i < 6; i++) {
		refuse();
		t.mock.timers.tick(2200);
		await tick();
	}
	assert.equal(creates(), 8);
	s.handle(turn("u4", "止めて"));
	await tick();
	assert.equal(creates(), 9);

	// The old session's retry does not reach a new one.
	refuse();
	s.newSession();
	t.mock.timers.tick(2200);
	await tick();
	assert.equal(creates(), 9);
	s.rt.close();
});

test("a sentence refused by the rate limit is still said", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const speak: Tool = { name: "speak", description: "", parameters: {}, speaks: true, run: async () => "VIVANTだよ" };
	const s = session(() => "x", [speak]);
	s.handle(turn("u1", "これ何?"));
	await tick();
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "speak", call_id: "c1", arguments: "{}" }] } });
	await tick(6);
	s.sent.length = 0;
	s.handle({ type: "response.done", response: { id: "r2", status: "failed", status_details: refusal("1s"), output: [] } });
	t.mock.timers.tick(1200);
	await tick();
	assert.match((s.sent[0].response as { instructions: string }).instructions, /VIVANTだよ/);
	s.rt.close();
});

test("a new search shortens the result of the one before in the conversation", async () => {
	let n = 0;
	const search: Tool = { name: "search_media", description: "", parameters: {}, outdates: true, run: async () => (++n === 2 ? Promise.reject(new Error("offline")) : `results ${n}`) };
	const s = session(() => "x", [search]);
	const run = async (i: number) => {
		s.handle(turn(`u${i}`, "検索して"));
		await tick();
		s.handle({ type: "response.done", response: { id: `r${i}`, status: "completed", output: [{ type: "function_call", id: `call${i}`, name: "search_media", call_id: `c${i}`, arguments: "{}" }] } });
		await tick(6);
		s.handle({ type: "response.done", response: { id: `s${i}`, status: "completed", output: [] } });
		await tick();
	};
	await run(1);
	await run(2); // failed: the first results are still on the screen
	assert.equal(s.types().includes("conversation.item.delete"), false);
	s.sent.length = 0;
	await run(3);
	const from = s.types().indexOf("conversation.item.delete");
	assert.deepEqual(s.sent.slice(from, from + 3), [
		{ type: "conversation.item.delete", item_id: "out_1" },
		{ type: "conversation.item.create", previous_item_id: "call1", item: { type: "function_call_output", call_id: "c1", output: "(outdated: replaced by a later call)" } },
		{ type: "conversation.item.create", item: { type: "function_call_output", call_id: "c3", output: "results 3", id: "out_2" } },
	]);
	s.rt.close();
});

test("cut never leaves half a character", () => {
	assert.equal(cut("ab🍎", 3), "ab");
	assert.equal(cut("ab🍎", 4), "ab🍎");
	assert.equal(cut("ab🍎c", 4), "ab🍎");
	const dir = mkdtempSync(join(tmpdir(), "cut-"));
	const memory = new Memory(join(dir, "log.jsonl"));
	memory.add("user", `${"a".repeat(999)}🍎`);
	assert.equal(memory.entries()[0].text, "a".repeat(999));
});

test("a broken character in an old log does not reach the API", () => {
	const s = session(() => "", [], () => "NYC VLOG \ud83c… 🍎");
	const rt = s.rt as unknown as { send(e: Sent): void; sessionUpdate(): Sent };
	rt.send(rt.sessionUpdate());
	s.rt.close();
	assert.equal((s.sent[0].session as { instructions: string }).instructions, "NYC VLOG \ufffd… 🍎");
});

test("no audio goes to a session without our settings, and one that refused them is closed", () => {
	const s = session(() => "");
	s.newSession();
	s.rt.appendAudio("AAAA");
	assert.deepEqual(s.types(), []);
	s.handle({ type: "error", error: { type: "invalid_request_error", code: "invalid_json" } });
	assert.deepEqual(s.types(), ["(closed)"]);
	s.newSession();
	s.handle({ type: "session.updated" });
	s.rt.appendAudio("AAAA");
	s.handle({ type: "error", error: { code: "other" } });
	assert.deepEqual(s.types(), ["(closed)", "input_audio_buffer.append"]);
	s.rt.close();
});
