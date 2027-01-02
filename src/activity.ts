// What the agent hears and does, on the TV (`tvctl activity`): the words it understood, each tool call and how it
// went, and the turns it ignored. Without it a misheard word only shows in the wrong result.
import { clip } from "./text.ts";

export type Line = { icon?: string; text: string; state?: "done" | "busy" | "failed" | "faint" };

type Args = Record<string, unknown>;

/** One line: the newest thing. Never waits for the TV: of what came meanwhile only the last is sent. */
export class Activity {
	private readonly send: (lines: Line[]) => Promise<unknown>;
	private line: Line | undefined;
	private isListening = false;
	/** What was still worked on when someone began to speak: comes back if that was no turn for the agent. */
	private before: Line | undefined;
	private sending = false;
	private changed = false;

	constructor(send: (lines: Line[]) => Promise<unknown>) {
		this.send = send;
	}

	/** Someone speaks; the words come later. */
	listening(): void {
		if (this.isListening) return;
		this.before = this.line?.state === "busy" ? this.line : undefined;
		this.isListening = true;
		this.show({ icon: "mic", text: "聞いています…", state: "busy" });
	}

	/** A turn for the agent, busy until something is done for it. */
	heard(text: string): void {
		this.isListening = false;
		this.show({ icon: "mic", text, state: "busy" });
	}

	/** A turn that gets no answer; `tell` when the user may have meant it for the agent. */
	ignored(text: string, reason: string, tell: boolean): void {
		const was = this.isListening;
		this.isListening = false;
		if (tell && text.trim() !== "") this.show({ icon: "mic", text: `${text.trim()}（無視: ${reasons[reason] ?? reason}）`, state: "faint" });
		else if (was) this.show(this.before);
	}

	/** A tool runs; call the result with its output. */
	tool(name: string, argsJson: string): (output: string) => void {
		const line: Line = { ...describe(name, parse(argsJson)), state: "busy" };
		// Under "listening" it waits for what that turns out to be.
		if (this.isListening) this.before = line;
		else this.show(line);
		return (output) => {
			const failed = output.startsWith("error:");
			line.state = failed ? "failed" : "done";
			const result = failed ? clip(output.slice(6).trim(), 80) : outcome(name, output);
			if (result !== "") line.text += ` → ${result}`;
			if (this.line === line) this.show(line);
		};
	}

	/** Nothing more comes for the turn. */
	settled(): void {
		const line = this.isListening ? this.before : this.line;
		if (line?.state !== "busy") return;
		line.state = "done";
		if (this.line === line) this.show(line);
	}

	/** The session ended: nobody listens. */
	disconnected(): void {
		this.isListening = false;
		if (this.line !== undefined) this.show(undefined);
	}

	private show(line: Line | undefined): void {
		this.line = line;
		this.changed = true;
		if (!this.sending) void this.flush();
	}

	private async flush(): Promise<void> {
		this.sending = true;
		while (this.changed) {
			this.changed = false;
			await this.send(this.line ? [{ ...this.line }] : []).catch(() => {});
		}
		this.sending = false;
	}
}

const reasons: Record<string, string> = {
	"no request, while something plays": "再生中で、依頼に聞こえない",
	"no Japanese (likely noise)": "雑音らしい",
	"another language (likely noise)": "雑音らしい",
	filler: "相づち",
};

const SERVICES: Record<string, string> = { youtube: "YouTube", tver: "TVer", netflix: "Netflix", primevideo: "Prime Video", crunchyroll: "Crunchyroll", spotify: "Spotify" };

const PLAYBACK: Record<string, [string, string]> = {
	play: ["play", "再生"],
	pause: ["pause", "一時停止"],
	toggle: ["play", "再生 / 一時停止"],
	next: ["skip-forward", "次へ"],
	prev: ["skip-back", "前へ"],
	stop: ["square", "終了"],
};

function parse(json: string): Args {
	try {
		return (JSON.parse(json || "{}") ?? {}) as Args;
	} catch {
		return {};
	}
}

/** A tool call in words, with the arguments as the model gave them. */
export function describe(name: string, a: Args): Line {
	const v = (key: string) => (a[key] === undefined || a[key] === null ? "" : String(a[key]));
	switch (name) {
		case "search_media":
			return { icon: "search", text: `${SERVICES[v("service")] ?? v("service")}で「${v("query")}」を検索` };
		case "web_search":
			return { icon: "search", text: `ウェブで「${v("query")}」を検索` };
		case "play":
			return { icon: "play", text: `${v("result") !== "" ? `${v("result")}番を` : ""}再生${v("start") !== "" ? `（${v("start")}から）` : ""}` };
		case "playback": {
			const [icon, text] = PLAYBACK[v("action")] ?? ["play", v("action")];
			return { icon, text };
		}
		case "seek":
			return { icon: v("position").startsWith("-") ? "rotate-ccw" : "rotate-cw", text: `位置を移動: ${v("position")}` };
		case "volume":
			return v("level") !== "" ? { icon: "volume-2", text: `音量 ${v("level")}` } : { icon: v("mute") === "mute" ? "volume-x" : "volume-2", text: v("mute") === "mute" ? "ミュート" : "ミュート解除" };
		case "go_back":
			return { icon: "arrow-left", text: v("what") === "search" ? "前の検索結果に戻る" : "前に見ていたものに戻る" };
		case "recall":
			return { icon: "search", text: `記録を調べる${v("query") !== "" ? `: ${v("query")}` : ""}` };
		case "speak":
			return { icon: "message", text: v("text") };
		case "status":
			return { icon: "play", text: "再生中のものを確認" };
		case "home":
			return { icon: "house", text: "ホーム" };
		case "clear_search":
			return { icon: "x", text: "検索結果を消す" };
		case "subtitles":
			return { icon: "captions", text: `字幕: ${v("value")}` };
		case "fullscreen":
			return { icon: "maximize", text: "全画面の切り替え" };
		default: {
			const args = Object.values(a).map(String).join(" ");
			return { icon: "settings-2", text: args === "" ? name : `${name}: ${args}` };
		}
	}
}

/** What came of a call, where the screen does not show it at once. */
function outcome(name: string, output: string): string {
	if (name === "search_media") {
		const found = output.match(/^\d+\. /gm)?.length ?? 0;
		return found > 0 ? `${found}件` : "見つからない";
	}
	if (name === "play" || name === "go_back") return clip(/"([^"]+)"/.exec(output)?.[1] ?? "", 60);
	return "";
}
