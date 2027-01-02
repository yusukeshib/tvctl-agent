// What the agent hears and calls, on the TV (`tvctl activity`), as it happens and as it is: the words it understood
// and the commands it runs. So one sees at once whether it misheard, called the wrong thing or did not react.
import { clip } from "./text.ts";

export type Line = { icon?: string; text: string; state?: "done" | "busy" | "failed" | "faint" };

/** One line: the newest thing. Never waits for the TV: of what came meanwhile only the last is sent. */
export class Activity {
	private readonly send: (lines: Line[]) => Promise<unknown>;
	private line: Line | undefined;
	private isListening = false;
	/** What was still worked on when someone began to speak: comes back if that was no turn for the agent. */
	private before: Line | undefined;
	/** What the running tool shows. */
	private call: Line | undefined;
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

	/** A tvctl command runs, shown as it is; what only reads is left out. */
	command(args: string[]): void {
		if (READS.has(args[0])) return;
		const limit = args.indexOf("--limit");
		this.call = { icon: "chevron-right", text: (limit < 0 ? args : args.toSpliced(limit, 2)).join(" "), state: "busy" };
		this.place(this.call);
	}

	/** A tool runs: its tvctl commands show it, or its name if it has none. Call the result with its output. */
	tool(name: string, argsJson: string): (output: string) => void {
		const words: Line = { icon: "chevron-right", text: [name, ...values(argsJson)].join(" "), state: "busy" };
		this.call = undefined;
		if (WITHOUT_TVCTL.has(name)) this.place((this.call = words));
		return (output) => {
			const line = this.call ?? words;
			if (output.startsWith("error:")) {
				line.state = "failed";
				line.text += `: ${clip(output.slice(6).replace(/^\s*error:/, "").trim(), 80)}`;
				// Refused before any command ran: not shown yet.
				if (this.call === undefined) this.place(line);
			} else line.state = "done";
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

	/** Under "listening" it waits for what that turns out to be. */
	private place(line: Line): void {
		if (this.isListening) this.before = line;
		else this.show(line);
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

/** Commands that change nothing; `status` runs before every answer. */
const READS = new Set(["status", "recent", "plugins"]);

/** Tools that run no tvctl command. */
const WITHOUT_TVCTL = new Set(["web_search", "recall", "speak"]);

function values(json: string): string[] {
	try {
		return Object.values((JSON.parse(json || "{}") ?? {}) as Record<string, unknown>).map(String);
	} catch {
		return [json];
	}
}
