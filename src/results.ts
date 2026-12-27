// Search results by number. The model plays "result 41" instead of copying a URL: it has miscopied one
// (epl73txtxx as eplat73txtxx), which cost 30 seconds and looked like an ended stream. Numbers go on
// from search to search and are kept on disk, so a number in an older part of the conversation never
// means something else.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const KEEP = 1000;

type State = { next: number; urls: [number, string][] };

export class Results {
	private readonly path: string | undefined;
	private state: State = { next: 1, urls: [] };

	/** Without a path, kept in memory only (tests). */
	constructor(path?: string) {
		this.path = path;
		if (path === undefined) return;
		mkdirSync(dirname(path), { recursive: true });
		try {
			this.state = JSON.parse(readFileSync(path, "utf8")) as State;
		} catch (error) {
			// Losing old numbers is harmless; reusing them is not: start far above any used before.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.state = { next: Math.floor(Date.now() / 1000), urls: [] };
		}
	}

	/** Numbers the URLs in order; returns the first number. */
	add(urls: string[]): number {
		const first = this.state.next;
		this.state = {
			next: first + urls.length,
			urls: [...this.state.urls, ...urls.map((url, i): [number, string] => [first + i, url])].slice(-KEEP),
		};
		if (this.path !== undefined) writeFileSync(this.path, JSON.stringify(this.state));
		return first;
	}

	url(number: number): string {
		const found = this.state.urls.find(([n]) => n === number);
		if (found === undefined) throw new Error(`no search result ${number}; search again`);
		return found[1];
	}
}
