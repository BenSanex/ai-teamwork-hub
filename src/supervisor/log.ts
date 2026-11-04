// Rotating file logger shared by every part of the supervisor: `sup` for the supervisor's own
// messages, `host`/`host!` for the child's stdout/stderr.
import * as fs from "node:fs";
import * as path from "node:path";

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ROTATED = 5;
const MEMORY_LINES = 500;
const MAX_PRIME_BYTES = 1024 * 1024;
// Canvas/chat tokens are 64 hex chars; the host prints its own URLs with them in its stdout.
const TOKEN_RE = /\b[0-9a-f]{64}\b/g;

export interface Logger {
	readonly file: string;
	log(source: string, text: string): void;
	tail(n: number): string[];
}

function primeMemory(file: string): string[] {
	try {
		const size = fs.statSync(file).size;
		const readSize = Math.min(size, MAX_PRIME_BYTES);
		const fd = fs.openSync(file, "r");
		const buf = Buffer.alloc(readSize);
		fs.readSync(fd, buf, 0, readSize, size - readSize);
		fs.closeSync(fd);
		const lines = buf.toString("utf8").split(/\r?\n/).filter((l) => l.length > 0);
		return lines.slice(Math.max(0, lines.length - MEMORY_LINES));
	} catch {
		return [];
	}
}

export function createLogger(file: string): Logger {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// Primed from the existing file so /admin/logs isn't empty right after a supervisor restart.
	const memory: string[] = primeMemory(file);

	function rotatedName(i: number): string {
		const ext = path.extname(file);
		const base = file.slice(0, -ext.length);
		return `${base}.${i}${ext}`;
	}

	function rotate(): void {
		fs.rmSync(rotatedName(MAX_ROTATED), { force: true });
		for (let i = MAX_ROTATED - 1; i >= 1; i--) {
			if (fs.existsSync(rotatedName(i))) fs.renameSync(rotatedName(i), rotatedName(i + 1));
		}
		if (fs.existsSync(file)) fs.renameSync(file, rotatedName(1));
	}

	function ensureSize(): void {
		try {
			if (fs.statSync(file).size > MAX_BYTES) rotate();
		} catch {
			// no file yet
		}
	}

	function writeLine(rawLine: string): void {
		const line = rawLine.replace(TOKEN_RE, "<token>");
		ensureSize();
		try {
			fs.appendFileSync(file, line + "\n");
		} catch {
			// best effort: logging must never crash the supervisor
		}
		memory.push(line);
		if (memory.length > MEMORY_LINES) memory.splice(0, memory.length - MEMORY_LINES);
		process.stdout.write(line + "\n");
	}

	return {
		file,
		log(source: string, text: string): void {
			for (const part of text.split(/\r?\n/)) {
				if (part.length === 0) continue;
				writeLine(`${new Date().toISOString()} [${source}] ${part}`);
			}
		},
		tail(n: number): string[] {
			const count = Math.max(0, Math.min(n, MEMORY_LINES));
			return memory.slice(Math.max(0, memory.length - count));
		},
	};
}
