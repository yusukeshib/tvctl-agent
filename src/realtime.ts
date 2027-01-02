// One OpenAI Realtime conversation (speech to speech): the model hears the microphone, the server detects
// when the user has finished (semantic VAD), we decide from the transcript whether the turn is meant for
// the agent, and the model answers with its voice, calls our tools, and stops when interrupted.
// Sessions last at most 60 minutes, and the server may end one at any time; the next one is told the last
// minutes of the conversation, and answers the turn that got no answer.
// Every response is given (and billed for) the whole conversation, so it is kept short and none is asked
// for without need.
import type { Activity } from "./activity.ts";
import { Diagnostics } from "./diagnostics.ts";
import { openaiKey } from "./openai.ts";
import { clip, wireJson } from "./text.ts";
import { completed, runTool, type Tool } from "./tools.ts";
import { announces, isRequest, judgeUtterance } from "./utterance.ts";

type Event = { type: string; [key: string]: unknown };
type OutputItem = { type: string; id?: string; name?: string; call_id?: string; arguments?: string };

export type Speaker = {
	/** Streams speech (PCM16 24 kHz mono) for one assistant item. */
	audio(itemId: string, pcm: string): void;
	/** No more audio for the item. */
	end(itemId: string): void;
	/** Stop speaking now; `stopped` is called back with what was heard. */
	stop(): void;
};

export type RealtimeOptions = {
	model: string;
	voice: string;
	eagerness: string;
	noiseReduction: string;
	transcribeModel: string;
	language: string;
	/** Most tokens of conversation a response is given; past it the server drops the oldest half. */
	maxConversationTokens: number;
	/** Session instructions, built when a session starts. */
	instructions: () => string;
	tools: Tool[];
	/** Text only (tests): no audio in or out. */
	text?: boolean;
	/** The logs (readable lines and the trace). */
	diagnostics?: Diagnostics;
	/** What the player shows now (one line), told to the model before it answers a turn when it changed. */
	playerState?: () => Promise<string>;
	/** Whether something plays that the microphone may hear: only turns that sound like requests are answered then. */
	watching?: () => Promise<boolean>;
	/** The last minutes of the conversation, told to a session that takes over from another. */
	recent?: () => string;
	/** A request is dealt with: a moment for background work. */
	onAnswered?: () => void;
	/** Shows what is heard and done. */
	activity?: Activity;
	/** The user said something meant for the agent. */
	onHeard?: (text: string) => void;
};

/**
 * Responses are scheduled one at a time: `phase` is idle, preparing (looking up the player state),
 * responding (from our response.create until response.done or its error), or tools (running calls).
 * A user turn that arrives while not idle sets `pending` and is answered when the phase returns to idle.
 */
type Phase = "idle" | "preparing" | "responding" | "tools" | "waiting";

/** After a request (or a question of the agent), what follows is taken as meant for the agent this long. */
const FOLLOW_UP_MS = 20_000;

/** A turn left without an answer when its session ended is answered by the next one, if that starts this soon. */
const RESUME_MS = 15_000;

/** What the model gets instead of its announcement being said (see `announces`). */
const ANNOUNCED =
	"error: not said, because it only announces something. If the user asked for it, do it now with the tools. Otherwise say the answer itself, without what you are going to do.";

/** How often a response refused by the rate limit is asked for again. */
const RETRIES = 5;

/** Milliseconds to wait before asking again, when a response failed at the rate limit. */
export function rateLimitWait(details: unknown): number | undefined {
	const error = (details as { error?: { code?: string; message?: string } } | undefined)?.error;
	if (error?.code !== "rate_limit_exceeded") return undefined;
	const said = /try again in ([\d.]+)(ms|s)/.exec(error.message ?? "");
	const ms = said ? Number(said[1]) * (said[2] === "s" ? 1000 : 1) : 2000;
	return Math.min(Math.ceil(ms) + 200, 20_000);
}

/** The text a response wrote. */
function written(output: OutputItem[] = []): string {
	const parts = output.flatMap((item) => (item as { content?: { type?: string; text?: string }[] }).content ?? []);
	return parts.map((p) => p.text ?? "").join("").trim();
}

/** What a call of the speak tool says. */
function spokenText(call: OutputItem): string {
	try {
		return String((JSON.parse(call.arguments ?? "{}") as { text?: unknown }).text ?? "");
	} catch {
		return "";
	}
}

export class Realtime {
	private readonly options: RealtimeOptions;
	private readonly speaker: Speaker | undefined;
	private readonly diag: Diagnostics;
	private ws: WebSocket | undefined;
	/** Connection number; async work of an older connection must not touch the new one. */
	private session = 0;
	private openedAt = 0;
	private lastActivity = 0;
	private closing = false;
	/** The server took our settings. Without them it is a bare model: no tools, and it answers every sound aloud. */
	private configured = false;
	/** Sessions in a row whose settings were refused. */
	private misconfigured = 0;
	private phase: Phase = "idle";
	private pending = false;
	/** The last response only looked something up: what the model writes next is the answer. */
	private lookedUp = false;
	/** What the next response says aloud (the `speak` tool). */
	private speech: string | undefined;
	/** What the running response says aloud, kept for a retry. */
	private speaking: string | undefined;
	/** Times in a row the rate limit refused a response. */
	private refused = 0;
	/** Results of tools whose next call makes them useless (see Tool.outdates), by tool name. */
	private outputs = new Map<string, { id: string; callId: string; after?: string }>();
	private outputCount = 0;
	/** Responses that are done: the server reports one again, as cancelled, when the user speaks right after it. */
	private done = new Set<string>();
	/** When the turn came that has no answer yet. */
	private unansweredSince: number | undefined;
	/** An announcement was already refused since the user's last turn: the next is said, so that this ends. */
	private refusedAnnouncement = false;
	/** Assistant items whose audio was cut off: further deltas are not played. */
	private readonly cut = new Set<string>();
	private playing: { itemId: string; contentIndex: number } | undefined;
	/** The player state last told to the model this session. */
	private toldState = "";
	/** When the user last asked for something, or the agent asked them. */
	private askedAt = Number.NEGATIVE_INFINITY;
	private readonly timer: NodeJS.Timeout;
	/** Text mode: resolves when a response finishes without tool calls. */
	private onIdle: (() => void) | undefined;

	constructor(options: RealtimeOptions, speaker?: Speaker) {
		this.options = options;
		this.speaker = speaker;
		this.diag = options.diagnostics ?? new Diagnostics(undefined);
		// Renew the session ahead of the 60-minute limit, at a quiet moment.
		this.timer = setInterval(() => {
			if (this.ws && Date.now() - this.openedAt > 50 * 60_000 && this.phase === "idle" && Date.now() - this.lastActivity > 15_000) {
				this.diag.note("session", `#${this.session} renewing (age ${Math.round((Date.now() - this.openedAt) / 60_000)} min)`);
				this.ws.close();
			}
		}, 10_000);
	}

	connect(): Promise<void> {
		const key = openaiKey();
		if (!key) return Promise.reject(new Error("OPENAI_API_KEY is not set"));
		return new Promise((resolve, reject) => {
			const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(this.options.model)}`;
			const ws = new WebSocket(url, { headers: { authorization: `Bearer ${key}` } } as never);
			ws.onopen = () => {
				this.ws = ws;
				this.openedAt = Date.now();
				this.startSession();
				const update = this.sessionUpdate();
				this.diag.connected(this.session, this.options.model, String((update.session as { instructions: string }).instructions));
				this.send(update);
				resolve();
			};
			ws.onerror = (e) => {
				if (this.ws !== ws) reject(new Error(`realtime connection failed: ${String((e as ErrorEvent).message ?? "error")}`));
			};
			ws.onmessage = (m) => {
				if (this.ws === ws) this.handle(JSON.parse(String(m.data)) as Event);
			};
			ws.onclose = (e) => {
				if (this.ws !== ws) return;
				this.ws = undefined;
				this.playing = undefined;
				this.speaker?.stop();
				this.options.activity?.disconnected();
				this.diag.closed(e.code, e.reason, !this.closing);
				if (this.closing) return;
				this.reconnect(Math.min(1000 * 2 ** this.misconfigured, 30_000));
			};
		});
	}

	/** A new conversation: nothing of the old one's scheduling carries over. */
	private startSession(): void {
		this.session++;
		this.configured = false;
		this.phase = "idle";
		this.pending = false;
		this.lookedUp = false;
		this.speech = undefined;
		this.speaking = undefined;
		this.refused = 0;
		this.outputs = new Map();
		this.done = new Set();
		this.toldState = "";
	}

	/** Goes on where the session before this one ended. */
	private resume(): void {
		const recent = this.options.recent?.() ?? "";
		if (recent !== "") {
			const text = `The connection was renewed. The conversation until now, oldest first:\n${recent}`;
			this.send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text }] } });
		}
		const since = this.unansweredSince;
		// Once only: the turn itself may be what ended the session.
		this.unansweredSince = undefined;
		if (recent !== "" && since !== undefined && Date.now() - since < RESUME_MS) this.request();
	}

	private reconnect(delayMs: number): void {
		setTimeout(() => {
			this.connect().catch((error: unknown) => {
				this.diag.note("session", `reconnect failed: ${(error as Error).message}; retrying in ${Math.min(delayMs * 2, 30_000) / 1000} s`);
				this.reconnect(Math.min(delayMs * 2, 30_000));
			});
		}, delayMs);
	}

	close(): void {
		this.closing = true;
		clearInterval(this.timer);
		this.ws?.close();
	}

	/** Microphone audio, PCM16 24 kHz mono, base64. Dropped while disconnected or before the settings are taken. */
	appendAudio(pcm: string): void {
		if (this.ws?.readyState !== WebSocket.OPEN || !this.configured) return;
		this.diag.inputAudio(pcm);
		this.send({ type: "input_audio_buffer.append", audio: pcm });
	}

	/** The speaker stopped (interrupted): drop the unheard part of the answer from the conversation. */
	stopped(itemId: string, playedMs: number): void {
		this.cut.add(itemId);
		this.diag.interrupted(itemId, playedMs);
		if (this.playing?.itemId !== itemId) return;
		const contentIndex = this.playing.contentIndex;
		this.playing = undefined;
		this.send({ type: "conversation.item.truncate", item_id: itemId, content_index: contentIndex, audio_end_ms: Math.max(0, playedMs) });
	}

	/** The speaker finished the item: nothing left to interrupt. */
	spoken(itemId: string): void {
		if (this.playing?.itemId === itemId) this.playing = undefined;
	}

	/** Text mode: one user message; resolves when the reply (after any tool calls) is done. */
	say(text: string): Promise<void> {
		return new Promise((resolve) => {
			this.onIdle = resolve;
			this.meant(text);
			this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
			this.request();
		});
	}

	/** A turn meant for the agent. */
	private meant(text: string): void {
		this.unansweredSince = Date.now();
		this.refusedAnnouncement = false;
		this.options.onHeard?.(text);
		this.options.activity?.heard(text.trim());
	}

	/** Answers the latest turn now, or as soon as the current response or tool run finishes. */
	private request(): void {
		if (this.phase !== "idle") {
			this.pending = true;
			return;
		}
		void this.respond();
	}

	/** Tells the model what the player shows if that changed, then asks for a response. */
	private async respond(): Promise<void> {
		const session = this.session;
		this.phase = "preparing";
		if (this.options.playerState) {
			const state = await this.options.playerState().catch((error: unknown) => `unknown (${(error as Error).message})`);
			if (session !== this.session) return;
			if (state !== this.toldState) {
				this.toldState = state;
				this.send({ type: "conversation.item.create", item: { type: "message", role: "system", content: [{ type: "input_text", text: `Player now: ${state}` }] } });
			}
		}
		this.phase = "responding";
		const speech = this.speech;
		this.speech = undefined;
		this.speaking = speech;
		// Every turn received until now is in the conversation this response answers (one that only speaks a
		// given sentence answers none).
		if (speech === undefined) this.pending = false;
		if (speech !== undefined) {
			this.send({ type: "response.create", response: { tool_choice: "none", instructions: `Say exactly this in Japanese and nothing else: ${speech}` } });
		} else if (!this.options.text) this.send({ type: "response.create", response: { output_modalities: ["text"] } });
		else this.send({ type: "response.create" });
	}

	/** Back to idle: answer a turn that arrived meanwhile. */
	private idle(): void {
		this.phase = "idle";
		if (this.pending) this.request();
	}

	/** Asks again once the rate limit allows it; turns that arrive meanwhile are in that response too. */
	private retry(waitMs: number): void {
		const session = this.session;
		this.refused++;
		this.phase = "waiting";
		this.diag.note("response", `rate limit: asking again in ${waitMs} ms (${this.refused}/${RETRIES})`);
		setTimeout(() => {
			if (session !== this.session || this.closing) return;
			// A newer turn matters more than the sentence that was to be said.
			if (!this.pending) this.speech = this.speaking;
			void this.respond();
		}, waitMs);
	}

	/** Shortens the tool's previous result in the conversation: every response sends (and counts) all of it again. */
	private outdate(name: string): void {
		const old = this.outputs.get(name);
		if (old === undefined) return;
		this.outputs.delete(name);
		this.send({ type: "conversation.item.delete", item_id: old.id });
		this.send({
			type: "conversation.item.create",
			...(old.after !== undefined ? { previous_item_id: old.after } : {}),
			item: { type: "function_call_output", call_id: old.callId, output: "(outdated: replaced by a later call)" },
		});
	}

	private send(event: Event): void {
		if (this.ws === undefined) return;
		this.diag.client(event);
		this.ws.send(wireJson(event));
	}

	private sessionUpdate(): Event {
		const o = this.options;
		const tools = o.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));
		const session: Record<string, unknown> = {
			type: "realtime",
			model: o.model,
			instructions: o.instructions(),
			tools,
			tool_choice: "auto",
			// Half at once, not a little every time: what stays the same is cached.
			truncation: { type: "retention_ratio", retention_ratio: 0.5, token_limits: { post_instructions: o.maxConversationTokens } },
		};
		if (o.text) {
			session.output_modalities = ["text"];
			session.audio = { input: { turn_detection: null } };
		} else {
			session.output_modalities = ["audio"];
			session.audio = {
				input: {
					format: { type: "audio/pcm", rate: 24000 },
					noise_reduction: o.noiseReduction === "off" ? null : { type: o.noiseReduction },
					// No prompt or keywords: on noise and silence the models answer with those ("テレビをつけて").
					transcription: { model: o.transcribeModel, ...(/^gpt-(live-)?transcribe/.test(o.transcribeModel) ? { languages: [o.language] } : { language: o.language }) },
					// We create responses ourselves once the transcript shows the turn is meant for us (utterance.ts).
					turn_detection: { type: "semantic_vad", eagerness: o.eagerness, create_response: false, interrupt_response: true },
				},
				output: { format: { type: "audio/pcm", rate: 24000 }, voice: o.voice },
			};
		}
		return { type: "session.update", session };
	}

	private handle(event: Event): void {
		this.diag.server(event);
		switch (event.type) {
			case "session.updated": {
				const first = !this.configured;
				this.configured = true;
				this.misconfigured = 0;
				if (first && this.session > 1) this.resume();
				break;
			}
			case "input_audio_buffer.speech_started":
				this.lastActivity = Date.now();
				this.options.activity?.listening();
				// The user talks over the answer: stop at once (the server cancels the response).
				if (this.playing) this.speaker?.stop();
				break;
			case "input_audio_buffer.speech_stopped":
				this.lastActivity = Date.now();
				break;
			case "conversation.item.input_audio_transcription.completed":
				void this.heard(String(event.item_id), String(event.transcript ?? ""));
				break;
			case "conversation.item.input_audio_transcription.failed":
				this.options.activity?.ignored("", "", false);
				break;
			case "response.output_audio.delta": {
				const itemId = String(event.item_id);
				if (this.cut.has(itemId)) break;
				if (this.playing?.itemId !== itemId) this.playing = { itemId, contentIndex: Number(event.content_index ?? 0) };
				this.speaker?.audio(itemId, String(event.delta));
				break;
			}
			case "response.output_audio.done": {
				const itemId = String(event.item_id);
				if (!this.cut.has(itemId)) this.speaker?.end(itemId);
				break;
			}
			case "response.done": {
				this.lastActivity = Date.now();
				const response = event.response as { id?: string; status?: string; status_details?: unknown; output?: OutputItem[] };
				// Its calls have run already; running them again would do and say everything twice.
				if (this.done.has(String(response.id))) break;
				this.done.add(String(response.id));
				const wait = response.status === "failed" ? rateLimitWait(response.status_details) : undefined;
				if (wait !== undefined && this.refused < RETRIES) {
					this.retry(wait);
					break;
				}
				this.refused = 0;
				void this.finish(response);
				break;
			}
			case "error":
				if (!this.configured) {
					this.misconfigured++;
					this.diag.note("session", `#${this.session} settings refused; closing it`);
					this.ws?.close();
					break;
				}
				// A rejected response.create never gets a response.done.
				if (this.phase === "responding" && String((event.error as { code?: string } | undefined)?.code ?? "").includes("response")) this.idle();
				break;
			default:
				break;
		}
	}

	/** Answers a turn that is meant for the agent; the others leave the conversation, so they cannot steer later answers. */
	private async heard(itemId: string, text: string): Promise<void> {
		const session = this.session;
		const followsRequest = Date.now() - this.askedAt <= FOLLOW_UP_MS;
		const ignore = (reason: string) => {
			this.options.activity?.ignored(text, reason, followsRequest && reason !== "filler");
			this.diag.note("ignored", `${itemId}: "${text.trim()}" (${reason})`, { item_id: itemId, transcript: text, reason });
			this.send({ type: "conversation.item.delete", item_id: itemId });
		};
		const verdict = judgeUtterance(text, this.options.language, followsRequest);
		if (!verdict.answer) return ignore(verdict.reason);
		if (isRequest(text, this.options.language)) this.askedAt = Date.now();
		else if (this.options.watching && Date.now() - this.askedAt > FOLLOW_UP_MS) {
			const watching = await this.options.watching().catch(() => false);
			if (session !== this.session) return;
			if (watching) return ignore("no request, while something plays");
		}
		this.meant(text);
		this.request();
	}

	/** Runs the response's tool calls, then lets the model continue with their results unless all is done. */
	private async finish(response: { status?: string; output?: OutputItem[] }): Promise<void> {
		const session = this.session;
		const calls = (response.output ?? []).filter((item) => item.type === "function_call");
		const lookedUp = this.lookedUp;
		this.lookedUp = false;
		if (calls.length === 0) {
			const answer = response.status === "completed" ? written(response.output) : "";
			// Written is not heard: an answer it looked up is said, also when the model forgot the speak tool.
			if (lookedUp && answer !== "") return this.sayWritten(answer);
			this.settled(response.status !== "cancelled");
			return;
		}
		this.phase = "tools";
		let done = true;
		const toolOf = (call: OutputItem) => this.options.tools.find((t) => t.name === call.name);
		// Said alone, "検索するね" would end the turn with nothing done.
		const refuse = !this.refusedAnnouncement && calls.every((call) => toolOf(call)?.speaks && announces(spokenText(call)));
		if (refuse) this.refusedAnnouncement = true;
		for (const call of calls) {
			const tool = toolOf(call);
			const started = performance.now();
			const shown = refuse ? undefined : this.options.activity?.tool(String(call.name), String(call.arguments ?? ""));
			const output = refuse ? ANNOUNCED : await runTool(this.options.tools, String(call.name), String(call.arguments ?? ""));
			shown?.(output);
			if (session !== this.session) return;
			if (tool?.speaks && !this.options.text && !output.startsWith("error:")) {
				this.speech = output;
				if (/[?？]\s*$/.test(output)) this.askedAt = Date.now();
			}
			if (!completed(tool, String(call.arguments ?? ""), output)) done = false;
			this.diag.tool(String(call.name), String(call.arguments ?? ""), output, performance.now() - started);
			const item: Record<string, unknown> = { type: "function_call_output", call_id: call.call_id, output };
			if (tool?.outdates && !output.startsWith("error:")) {
				this.outdate(tool.name);
				item.id = `out_${++this.outputCount}`;
				this.outputs.set(tool.name, { id: String(item.id), callId: String(call.call_id), after: call.id });
			}
			this.send({ type: "conversation.item.create", item });
		}
		this.lookedUp = calls.every((call) => toolOf(call)?.informs === true);
		if (done) {
			this.settled(true);
			return;
		}
		// The continuation goes through the same path as a turn: fresh player state, pending turns included.
		this.phase = "idle";
		void this.respond();
	}

	/** Says a written answer through the speak tool, as if the model had called it. */
	private async sayWritten(answer: string): Promise<void> {
		const session = this.session;
		const speak = this.options.tools.find((t) => t.speaks);
		if (speak === undefined) return this.settled(true);
		this.phase = "tools";
		const args = JSON.stringify({ text: clip(answer, 200) });
		const started = performance.now();
		const shown = this.options.activity?.tool(speak.name, args);
		const output = await runTool(this.options.tools, speak.name, args);
		shown?.(output);
		if (session !== this.session) return;
		this.diag.tool(speak.name, args, output, performance.now() - started);
		if (this.options.text || output.startsWith("error:")) return this.settled(true);
		this.speech = output;
		this.phase = "idle";
		void this.respond();
	}

	/** The request is dealt with. */
	private settled(answered: boolean): void {
		if (answered && !this.pending) {
			this.unansweredSince = undefined;
			this.options.activity?.settled();
		}
		this.options.onAnswered?.();
		if (answered) this.onIdle?.();
		this.idle();
	}
}
