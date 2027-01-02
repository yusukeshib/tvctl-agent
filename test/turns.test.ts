process.env.TZ = "America/New_York";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Activity } from "../src/activity.ts";
import { rateLimitWait, Realtime } from "../src/realtime.ts";
import { cut } from "../src/text.ts";
import { completed, createTools, isWatching, playerState, runTool, type Tool, shownUrl } from "../src/tools.ts";
import { calendar } from "../src/text.ts";
import { announces, isRequest, judgeUtterance, meansPause, notPicking } from "../src/utterance.ts";

test("judgeUtterance drops noise and fillers, keeps requests", () => {
	for (const noise of ["안녕하세요.", "Başlı.", "beginner", "ええ。", "お。", "うん", "  ", "Agrađe."]) {
		assert.equal(judgeUtterance(noise, "ja").answer, false, noise);
	}
	for (const request of ["次の曲。", "ちょっと、YouTube止めて。", "これ何なん?", "play some lo-fi music", "止"]) {
		assert.equal(judgeUtterance(request, "ja").answer, true, request);
	}
	assert.equal(judgeUtterance("beginner", "en").answer, true);
});

test("playerState leaves out the position", async () => {
	const status = JSON.stringify({ service: "spotify", player: { title: "結び", state: "playing", current_time: 12, duration: 200, volume: 50, subtitles: null } });
	assert.equal(await playerState(async () => ({ ok: true, stdout: status, stderr: "" })), 'spotify: "結び"; playing; volume 50; subtitles off');
	assert.equal(await playerState(async () => ({ ok: false, stdout: "", stderr: "error: no player is open" })), "no player is open");
});

type Sent = Record<string, unknown>;

/** A Realtime session on a fake socket: returns what it sent. */
function session(state: () => Promise<string> | string, tools: Tool[] = [], instructions = () => "", watching?: () => Promise<boolean>, recent?: () => string) {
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
			maxConversationTokens: 9000,
			watching,
			recent,
			playerState: async () => state(),
		},
		{ audio() {}, end() {}, stop() {} },
	);
	const internal = rt as unknown as { ws: unknown; handle(e: Sent): void; startSession(): void };
	internal.ws = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(JSON.parse(data) as Sent), close: () => sent.push({ type: "(closed)" }) };
	const types = () => sent.map((e) => String(e.type));
	return { rt, sent, types, handle: (e: Sent) => internal.handle(e), newSession: () => internal.startSession() };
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
	s.rt.close();
});

test("tool results continue through a fresh player state and absorb queued turns", async () => {
	let state = "paused";
	const tool: Tool = {
		name: "subtitles",
		description: "",
		parameters: {},
		run: async () => {
			state = "playing";
			return "ok";
		},
	};
	const s = session(() => state, [tool]);
	s.handle(turn("u1", "字幕を出して"));
	await tick();
	s.handle({ type: "response.created", response: { id: "r1" } });
	s.sent.length = 0;
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "subtitles", call_id: "c1", arguments: "{}" }] } });
	s.handle(turn("u2", "あと字幕も")); // during the tool run
	await tick(6);
	assert.deepEqual(s.types(), ["conversation.item.create", "conversation.item.create", "response.create"]);
	assert.equal((s.sent[1].item as { content: { text: string }[] }).content[0].text, "Player now: playing");
	s.handle({ type: "response.done", response: { id: "r2", status: "completed", output: [] } });
	await tick();
	assert.equal(s.types().filter((t) => t === "response.create").length, 1);
	s.rt.close();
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
	// Paused: nothing is left to say, so nothing more is asked for.
	assert.deepEqual(creates().slice(1), [text]);
	s.handle(turn("u3", "これ何?"));
	await tick();
	done("r4", "speak", '{"text":"VIVANTだよ"}');
	await tick(6);
	const spoken = creates().at(-1) as { instructions: string; tool_choice: string };
	assert.match(spoken.instructions, /VIVANTだよ/);
	assert.equal(spoken.tool_choice, "none");
	done("r5");
	await tick();
	assert.equal(creates().length, 4);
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
	let n = 0;
	const refuse = () => s.handle({ type: "response.done", response: { id: `refused${++n}`, status: "failed", status_details: refusal("2s"), output: [] } });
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
});

test("a broken character does not reach the API", () => {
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

test("isRequest tells what is said to the TV from what is said near it", () => {
	for (const request of ["次の曲。", "止めて。", "八番", "3", "相席食堂にして。", "これ何?", "YouTubeでニュース", "あと3分伸ばして。", "うるさい。", "違う、マセマティクスのマス。"]) {
		assert.equal(isRequest(request, "ja"), true, request);
	}
	for (const other of ["ね。", "はい。", "でもそれは", "気になる。", "ボールで決まってますがな。", "これがいくらしたかに関しては、", "Where do you put the knife?"]) {
		assert.equal(isRequest(other, "ja"), false, other);
	}
	assert.equal(isRequest("ne", "en"), true);
});

test("while something plays, only a request and what follows it are answered", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	let watching = true;
	const s = session(() => "x", [], () => "", async () => watching);
	const creates = () => s.types().filter((x) => x === "response.create").length;
	const say = async (id: string, text: string) => {
		s.handle(turn(id, text));
		await tick();
		s.handle({ type: "response.done", response: { id, status: "completed", output: [] } });
		await tick();
	};
	await say("u1", "気になる。");
	assert.deepEqual(s.sent, [{ type: "conversation.item.delete", item_id: "u1" }]);
	await say("u2", "検索して");
	assert.equal(creates(), 1);
	t.mock.timers.tick(15_000);
	await say("u3", "たそがれモードやで。");
	assert.equal(creates(), 2);
	// What followed did not extend the time.
	t.mock.timers.tick(10_000);
	await say("u4", "気になる。");
	assert.equal(creates(), 2);
	watching = false;
	await say("u5", "気になる。");
	assert.equal(creates(), 3);
	s.rt.close();
});

test("a turn judged after its session ended does not reach the next one", async () => {
	const s = session(() => "x", [], () => "", async () => true);
	s.handle(turn("u1", "気になる。"));
	s.newSession();
	await tick();
	assert.deepEqual(s.sent, []);
	s.rt.close();
});

test("isWatching: a video plays in view", async () => {
	const at = (v: unknown, ok = true) => isWatching(async () => ({ ok, stdout: JSON.stringify(v), stderr: "" }));
	assert.equal(await at({ home: false, player: { state: "playing" } }), true);
	assert.equal(await at({ home: true, player: { state: "playing" } }), false);
	assert.equal(await at({ home: false, player: { state: "paused" } }), false);
	assert.equal(await at({ home: true, player: null }), false);
	assert.equal(await at({}, false), false);
});

test("a call completes its request only when nothing is left to tell", () => {
	const tools = createTools(async () => ({ ok: true, stdout: "{}", stderr: "" }), "m", []);
	const is = (name: string, args = "{}", output = "ok") => completed(tools.find((x) => x.name === name), args, output);
	assert.equal(is("play", '{"url":"u"}', 'tver: "x"; playing'), true);
	assert.equal(is("playback", '{"action":"pause"}'), true);
	assert.equal(is("playback", '{"action":"next"}'), false);
	assert.equal(is("volume", '{"level":30}', "error: no player is open"), false);
	assert.equal(is("play", '{"url":"u"}', 'tver: "x"; paused; pending: loading'), false);
	assert.equal(is("play", '{"url":"u"}', "warning: not signed in"), false);
	for (const name of ["subtitles", "audio_track", "status", "web_search", "speak"]) assert.equal(is(name), false, name);
});

test("a turn that arrives while a completing tool runs is still answered", async () => {
	const pause: Tool = { name: "playback", description: "", parameters: {}, completes: () => true, run: async () => "paused" };
	const s = session(() => "x", [pause]);
	s.handle(turn("u1", "止めて"));
	await tick();
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "playback", call_id: "c1", arguments: "{}" }] } });
	s.handle(turn("u2", "字幕つけて"));
	await tick(6);
	assert.equal(s.types().filter((x) => x === "response.create").length, 2);
	s.rt.close();
});

test("the server is told to keep the conversation short", () => {
	const s = session(() => "");
	const { session: settings } = (s.rt as unknown as { sessionUpdate(): { session: Sent } }).sessionUpdate();
	assert.deepEqual(settings.truncation, { type: "retention_ratio", retention_ratio: 0.5, token_limits: { post_instructions: 9000 } });
	s.rt.close();
});

test("止めて pauses; only words for ending end", () => {
	for (const w of ["止めて", "ちょっと、YouTube止めて。", "ストップ"]) assert.equal(meansPause(w), true, w);
	for (const w of ["終了して", "再生止めて消して", "閉じて", "次の曲"]) assert.equal(meansPause(w), false, w);
});

test("an answer that was looked up and only written is said; other writing stays silent", async () => {
	const tools: Tool[] = [
		{ name: "recall", description: "", parameters: {}, informs: true, run: async () => "x" },
		{ name: "next", description: "", parameters: {}, run: async () => "x" },
		{ name: "speak", description: "", parameters: {}, speaks: true, run: async (a) => String(a.text) },
	];
	const s = session(() => "x", tools);
	const text = (t: string) => [{ type: "message", content: [{ type: "output_text", text: t }] }];
	let n = 0;
	const done = async (output: object[], status = "completed") => {
		s.handle({ type: "response.done", response: { id: `r${++n}`, status, output } });
		await tick(6);
	};
	const call = (name: string) => [...text("確認するね"), { type: "function_call", name, call_id: "c", arguments: "{}" }];
	const spoken = () => s.sent.filter((e) => /Say exactly/.test(String((e.response as { instructions?: string } | undefined)?.instructions))).length;
	const ask = async (name: string) => {
		s.handle(turn("u", "これ何?"));
		await tick();
		await done(call(name));
	};
	await ask("recall");
	await done(text("キューバのニュースだよ"));
	assert.match((s.sent.at(-1)?.response as { instructions: string }).instructions, /キューバのニュースだよ/);
	await done(text("キューバのニュースだよ")); // the spoken response itself
	assert.equal(spoken(), 1);
	await ask("next");
	await done(text("次にしたよ"));
	await ask("recall");
	await done(text("途中"), "cancelled");
	s.handle(turn("u", "黙って"));
	await tick();
	await done(text("了解"));
	assert.equal(spoken(), 1);
	s.rt.close();
});

test("calendar counts the days for the model, over a new year too", () => {
	assert.equal(calendar(new Date("2026-12-31T17:00:00-05:00")), "Today is 2026-12-31, yesterday was 2026-12-30, the day before 2026-12-29. This week began on 2026-12-28; last week was 2026-12-21 to 2026-12-27.");
	assert.match(calendar(new Date("2027-01-03T09:00:00-05:00")), /This week began on 2026-12-28; last week was 2026-12-21 to 2026-12-27/);
});

test("play takes the search as the player state names it, not another one", () => {
	const status = JSON.stringify({ home: true, search: { service: "youtube", query: "しげ旅", results: [{ url: "u" }] } });
	for (const q of ["しげ旅", 'youtube: "しげ旅"', undefined]) assert.equal(shownUrl(status, 1, q), "u");
	assert.throws(() => shownUrl(status, 1, "しげ旅 スペイン"), /search again/);
});

test("announces tells a promise from an answer, an offer and a question", () => {
	for (const w of ["Netflixで「アニメ」を検索して、候補を出すね。ちょっと待ってみて。", "違ったか…また探し直すね.", "見つからなかったよ。別の名前で探してみるね。", "1番を選んで再生するね"]) assert.equal(announces(w), true, w);
	for (const w of ["VIVANTだよ", "見つからなかったよ。別の言い方で探してみる？", "タイトルを教えてくれたら探すよ。", "番組の番号を選ぶと再生するよ。", "再生を止めたよ。", "止める、戻す、どれか言って。"]) assert.equal(announces(w), false, w);
});

const speakCall = (id: string, text: string, status = "completed") => ({
	type: "response.done",
	response: { id, status, output: [{ type: "function_call", name: "speak", call_id: `c-${id}`, arguments: JSON.stringify({ text }) }] },
});
const outputs = (sent: Sent[]) => sent.map((e) => e.item as { type?: string; output?: string } | undefined).filter((i) => i?.type === "function_call_output").map((i) => String(i?.output));
const says = (sent: Sent[]) => sent.filter((e) => /Say exactly/.test(String((e.response as { instructions?: string } | undefined)?.instructions))).length;

test("an announcement is not said but sent back to be done, once a turn", async () => {
	const said: string[] = [];
	const speak: Tool = { name: "speak", description: "", parameters: {}, speaks: true, run: async (a) => (said.push(String(a.text)), String(a.text)) };
	const s = session(() => "x", [speak]);
	s.handle(turn("u1", "Netflixでアニメって検索して。"));
	await tick();
	s.handle(speakCall("r1", "アニメを検索するね。"));
	await tick(6);
	assert.deepEqual(said, []);
	assert.match(outputs(s.sent)[0], /do it now/);
	assert.equal(says(s.sent), 0);
	// Asked again, with the tools.
	assert.deepEqual(s.sent.at(-1), { type: "response.create", response: { output_modalities: ["text"] } });
	// It insists: said, so that this ends.
	s.handle(speakCall("r2", "アニメを検索するね。"));
	await tick(6);
	assert.equal(says(s.sent), 1);
	s.handle({ type: "response.done", response: { id: "r3", status: "completed", output: [] } });
	s.handle(turn("u2", "早く検索して"));
	await tick();
	s.handle(speakCall("r4", "検索するね。"));
	await tick(6);
	assert.equal(said.length, 1);
	s.rt.close();
});

test("a response reported done twice runs its calls once", async () => {
	let runs = 0;
	const search: Tool = { name: "search_media", description: "", parameters: {}, run: async () => `results ${++runs}` };
	const s = session(() => "x", [search]);
	const done = (status: string) => s.handle({ type: "response.done", response: { id: "r1", status, output: [{ type: "function_call", name: "search_media", call_id: "c1", arguments: "{}" }] } });
	s.handle(turn("u1", "検索して"));
	await tick();
	done("completed");
	done("cancelled");
	await tick(6);
	done("cancelled");
	await tick(6);
	assert.equal(runs, 1);
	assert.equal(s.types().filter((x) => x === "response.create").length, 2);
	s.rt.close();
});

test("a session that takes over knows the conversation and answers the open turn once", async () => {
	const s = session(() => "x", [], () => "", undefined, () => "user: ドッキリ大晦日やで。");
	const creates = () => s.types().filter((x) => x === "response.create").length;
	s.newSession();
	s.handle({ type: "session.updated" });
	assert.equal(s.sent.length, 0); // the first session has nothing to take over
	s.handle(turn("u1", "ドッキリ大晦日やで。違う"));
	await tick();
	assert.equal(creates(), 1);
	s.newSession();
	s.sent.length = 0;
	s.handle({ type: "session.updated" });
	await tick();
	assert.match((s.sent[0].item as { content: { text: string }[] }).content[0].text, /oldest first:\nuser: ドッキリ大晦日やで。/);
	assert.equal(creates(), 1);
	// It ended the session again: not a third time.
	s.newSession();
	s.sent.length = 0;
	s.handle({ type: "session.updated" });
	await tick();
	assert.equal(creates(), 0);
	// An answered turn is not answered again.
	s.handle(turn("u2", "止めて"));
	await tick();
	s.handle({ type: "response.done", response: { id: "r9", status: "completed", output: [] } });
	s.newSession();
	s.sent.length = 0;
	s.handle({ type: "session.updated" });
	await tick();
	assert.equal(creates(), 0);
	s.rt.close();
});

test("the transcriber gets the language the way its model takes it, and no hints", () => {
	const s = session(() => "");
	const rt = s.rt as unknown as { options: { transcribeModel: string }; sessionUpdate(): { session: { audio: { input: { transcription: unknown } } } } };
	const settings = (model: string) => {
		rt.options.transcribeModel = model;
		return rt.sessionUpdate().session.audio.input.transcription;
	};
	assert.deepEqual(settings("gpt-transcribe"), { model: "gpt-transcribe", languages: ["ja"] });
	assert.deepEqual(settings("gpt-4o-mini-transcribe"), { model: "gpt-4o-mini-transcribe", language: "ja" });
	s.rt.close();
});

test("a service said unclearly is still a request", () => {
	assert.equal(isRequest("あ、ティーバでビバン。", "ja"), true);
	assert.equal(isRequest("チーバーでビーバン", "ja"), true);
});

test("a name said in letters counts right after a request only", () => {
	for (const w of ["VIA、VIBANT。", "VIVANT"]) {
		assert.equal(judgeUtterance(w, "ja", true).answer, true, w);
		assert.equal(judgeUtterance(w, "ja").answer, false, w);
	}
	for (const w of ["OK.", "Başlı.", "beginner", "안녕하세요."]) assert.equal(judgeUtterance(w, "ja", true).answer, false, w);
});

test("agreeing picks no search result, unless it answers a question or goes with a request to watch", () => {
	const shown = "もうTVerで「B」の検索結果を表示してるよ。見たい番号を言ってくれたら再生するね。";
	assert.match(notPicking(["そう。", "リーバでビバンって検索して。"], shown) ?? "", /only agreed/);
	assert.match(notPicking(["うん、そう。"], undefined) ?? "", /only agreed/);
	assert.equal(notPicking(["そう。", "ビバンって検索して。"], "1番を再生する？"), undefined);
	assert.equal(notPicking(["うん。", "VIVANT見せて。"], undefined), undefined);
	assert.equal(notPicking(["はい。", "3番。"], undefined), undefined);
	for (const w of ["一番。", "それ。", "そう、2番。", "再生して。"]) assert.equal(notPicking([w, "ビバンって検索して。"], shown), undefined, w);
	assert.equal(notPicking([], undefined), undefined);
});

test("the TV shows a turn from its first sound to the end of its tools", async () => {
	const search: Tool = { name: "search_media", description: "", parameters: {}, run: async () => "1. [episode] a", completes: () => true };
	const s = session(() => "x", [search]);
	const shown: string[] = [];
	(s.rt as unknown as { options: { activity: Activity } }).options.activity = new Activity(async (lines) => void shown.push(lines.map((l) => `${l.state} ${l.text}`).join(" | ")));
	s.handle({ type: "input_audio_buffer.speech_started", item_id: "u1" });
	assert.deepEqual(shown, ["busy 聞いています…"]);
	await tick();
	s.handle(turn("u1", "TVerでビバンって検索して"));
	await tick();
	s.handle({ type: "response.done", response: { id: "r1", status: "completed", output: [{ type: "function_call", name: "search_media", call_id: "c1", arguments: '{"service":"tver","query":"B番"}' }] } });
	await tick(8);
	assert.equal(shown.at(-1), "done TVerでビバンって検索して | done TVerで「B番」を検索 → 1件");
	s.handle({ type: "input_audio_buffer.speech_started", item_id: "u2" });
	s.handle(turn("u2", "Başlı."));
	await tick(8);
	assert.match(shown.at(-1) ?? "", /faint Başlı.（無視: 雑音らしい）$/);
	s.rt.close();
});
