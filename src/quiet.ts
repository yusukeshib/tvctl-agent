// Quiet mode ("喋るな"): the agent acts without a word until the user lifts it. Kept in a file, so it
// survives new sessions and restarts.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class Quiet {
	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	get on(): boolean {
		return existsSync(this.path);
	}

	set(on: boolean): void {
		if (on) {
			mkdirSync(dirname(this.path), { recursive: true });
			writeFileSync(this.path, "");
		} else rmSync(this.path, { force: true });
	}
}
