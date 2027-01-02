// What the agent hears and does, on the TV (`tvctl activity`): the words it understood, each tool call and how it
// went, and the turns it ignored. Without it a misheard word only shows in the wrong result.
import { clip } from "./text.ts";

export type Line = { icon?: string; text: string; state?: "done" | "busy" | "failed" | "faint" };

type Args = Record<string, unknown>;

/** Runs in the order of events, but never waits for the TV: what piled up meanwhile is sent as one. */
export class Activity {
	private readonly send: (lines: Line[]) => Promise<unknown>;
	private lines: Line[] = [];
	private listeningLine: Line | undefined;
	/** The request still worked on when someone began to speak: comes back if that was no turn for the agent. */
	private before: Line[] = [];
	private sending = false;
	private changed = false;

	constructor(send: (lines: Line[]) => Promise<unknown>) {
		this.send = send;
	}

	/** Someone speaks; the words come later. What was done before is over. */
	listening(): void {
		if (this.listeningLine) return;
		this.before = this.lines.some((l) => l.state === "busy") ? this.lines : [];
		this.listeningLine = { icon: "mic", text: "聞いています…", state: "busy" };
		this.lines = [this.listeningLine];
		this.show();
	}

	/** A turn for the agent: a new card, busy until something is done for it. */
	heard(text: string): void {
		this.listeningLine = undefined;
		this.before = [];
		this.lines = [{ icon: "mic", text, state: "busy" }];
		this.show();
	}

	/** A turn that gets no answer; `tell` when the user may have meant it for the agent. */
	ignored(text: string, reason: string, tell: boolean): void {
		const was = this.listeningLine !== undefined;
		this.drop();
		if (tell && text.trim() !== "") {
			const line: Line = { icon: "mic", text: `${text.trim()}（無視: ${reasons[reason] ?? reason}）`, state: "faint" };
			this.lines = [...(this.lines.some((l) => l.state === "busy") ? this.lines : []), line];
		} else if (!was) return;
		this.show();
	}

	/** A tool runs; call the result with its output. */
	tool(name: string, argsJson: string): (output: string) => void {
		const lines = this.listeningLine ? this.before : this.lines;
		for (const line of lines) if (line.state === "busy") line.state = "done";
		const line: Line = { ...describe(name, parse(argsJson)), state: "busy" };
		lines.push(line);
		this.show();
		return (output) => {
			const failed = output.startsWith("error:");
			line.state = failed ? "failed" : "done";
			const result = failed ? clip(output.slice(6).trim(), 80) : outcome(name, output);
			if (result !== "") line.text += ` → ${result}`;
			this.show();
		};
	}

	/** Nothing more comes for the turn. */
	settled(): void {
		const busy = [...this.before, ...this.lines].filter((l) => l !== this.listeningLine && l.state === "busy");
		if (busy.length === 0) return;
		for (const line of busy) line.state = "done";
		this.show();
	}

	/** The session ended: nobody listens. */
	disconnected(): void {
		if (this.lines.length === 0) return;
		this.drop();
		this.settled();
		this.show();
	}

	/** Takes "listening" away. */
	private drop(): void {
		if (this.listeningLine === undefined) return;
		this.listeningLine = undefined;
		this.lines = this.before;
		this.before = [];
	}

	private show(): void {
		this.changed = true;
		if (!this.sending) void this.flush();
	}

	private async flush(): Promise<void> {
		this.sending = true;
		while (this.changed) {
			this.changed = false;
			// The newest lines, with the words they belong to.
			const lines = this.lines.length > 6 ? [this.lines[0], ...this.lines.slice(-5)] : this.lines;
			await this.send(lines.map((l) => ({ ...l }))).catch(() => {});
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
