import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// Content-addressed image store: <imagesDir>/<sha256>.<ext>. The browser files mirror this regex.
export const IMAGE_SRC_RE = /^\/images\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES_DIR_BYTES = 1024 * 1024 * 1024;

export type ImageExt = "png" | "jpg" | "gif" | "webp";

export const IMAGE_CONTENT_TYPES: Record<ImageExt, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};

const FILE_NAME_RE = /^[0-9a-f]{64}\.(png|jpg|gif|webp)$/;
const PATHNAME_PARTS_RE = /^\/images\/([0-9a-f]{64})\.(png|jpg|gif|webp)$/;

/** Magic bytes only: the file name and any claimed type are never trusted. */
export function sniffImage(buf: Buffer): ImageExt | null {
	if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
	if (buf.length >= 6) {
		const head = buf.subarray(0, 6).toString("latin1");
		if (head === "GIF87a" || head === "GIF89a") return "gif";
	}
	if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
	return null;
}

export type ImportResult =
	| { ok: true; src: string; sha256: string; ext: ImageExt; bytes: number }
	| { ok: false; error: string };

function dirBytes(dir: string): number {
	let total = 0;
	for (const name of fs.readdirSync(dir)) {
		if (!FILE_NAME_RE.test(name)) continue;
		try {
			total += fs.statSync(path.join(dir, name)).size;
		} catch {
			// vanished between readdir and stat
		}
	}
	return total;
}

/** `maxDirBytes` is a parameter only so tests can use a small cap. */
export function importImage(
	imagesDir: string,
	input: { path: string } | { buffer: Buffer },
	maxDirBytes = MAX_IMAGES_DIR_BYTES,
): ImportResult {
	let buf: Buffer;
	if ("path" in input) {
		try {
			const st = fs.statSync(input.path);
			if (!st.isFile()) return { ok: false, error: `not a regular file: ${input.path}` };
			if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: `image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB` };
			buf = fs.readFileSync(input.path);
		} catch (err) {
			return { ok: false, error: `cannot read ${input.path}: ${(err as Error).message}` };
		}
	} else {
		buf = input.buffer;
	}
	if (buf.length === 0) return { ok: false, error: "image is empty" };
	if (buf.length > MAX_IMAGE_BYTES) return { ok: false, error: `image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB` };
	const ext = sniffImage(buf);
	if (!ext) return { ok: false, error: "not a png, jpg, gif or webp image" };

	const sha256 = createHash("sha256").update(buf).digest("hex");
	const src = `/images/${sha256}.${ext}`;
	const target = path.join(imagesDir, `${sha256}.${ext}`);
	try {
		fs.mkdirSync(imagesDir, { recursive: true });
		if (fs.existsSync(target)) return { ok: true, src, sha256, ext, bytes: buf.length };
		if (dirBytes(imagesDir) + buf.length > maxDirBytes) return { ok: false, error: "the images folder is full" };
		const tmp = path.join(imagesDir, `.tmp-${randomBytes(6).toString("hex")}`);
		try {
			fs.writeFileSync(tmp, buf);
			fs.renameSync(tmp, target);
		} catch (err) {
			fs.rmSync(tmp, { force: true });
			throw err;
		}
	} catch (err) {
		return { ok: false, error: `cannot store image: ${(err as Error).message}` };
	}
	return { ok: true, src, sha256, ext, bytes: buf.length };
}

/** Absolute file for a request path, built from the regex groups; null unless it matches the route exactly. */
export function imageFileFor(imagesDir: string, pathname: string): string | null {
	const m = PATHNAME_PARTS_RE.exec(pathname);
	if (!m) return null;
	return path.join(imagesDir, `${m[1]}.${m[2]}`);
}
