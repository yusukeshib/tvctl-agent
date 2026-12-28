// Lasting things the user asked the agent to remember ("keep replies short", "I watch Netflix in Japanese").
// Unlike the conversation log, notes never scroll out: every session's instructions include all of them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cut } from "./text.ts";

export class Notes {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
		mkdirSync(dirname(path), { recursive: true });
	}

	/** Only a missing file means no notes; other read errors propagate so nothing overwrites the file. */
	list(): string[] {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		return text
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line !== "");
	}

	add(note: string): string[] {
		const value = cut(note.replace(/\s+/g, " ").trim(), 300);
		const notes = this.list();
		if (value !== "" && !notes.includes(value)) notes.push(value);
		this.save(notes);
		return notes;
	}

	/** Removes the note at a 1-based position. */
	remove(position: number): string[] {
		const notes = this.list();
		if (!Number.isInteger(position) || position < 1 || position > notes.length) throw new Error(`no note ${position}`);
		notes.splice(position - 1, 1);
		this.save(notes);
		return notes;
	}

	private save(notes: string[]): void {
		writeFileSync(this.path, notes.length > 0 ? `${notes.join("\n")}\n` : "");
	}
}

/** Notes as a numbered list. */
export function formatNotes(notes: string[]): string {
	return notes.length === 0 ? "(none)" : notes.map((n, i) => `${i + 1}. ${n}`).join("\n");
}
