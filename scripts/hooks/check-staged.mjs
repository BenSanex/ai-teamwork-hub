// Pre-commit check: blocks staged images outside the allowlist and staged content or file
// names matching the denylist. Run by scripts/hooks/pre-commit; `node scripts/hooks/check-staged.mjs --all`
// checks every file in the index instead of the staged changes.
//
// Denylist patterns (one JavaScript regex per line, case-insensitive, '#' comments) are read from
// every file that exists of: $WORKHUB_DENYLIST_FILE, <repo>/.denylist (gitignored),
// <git common dir>/info/denylist. The built-in patterns below always apply.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const IMAGE_ALLOWLIST = [/^extensions\/canvas\/ui\/icons\/[^/]+\.png$/, /^extensions\/canvas\/ui\/zen\/[^/]+\.webp$/];
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|tiff?|svg|heic|avif)$/i;
const BUILTIN = [
	String.raw`\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b`,
	String.raw`\b192\.168\.\d{1,3}\.\d{1,3}\b`,
	String.raw`\b172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b`,
	String.raw`\b[a-z]:[\\/]+users[\\/]+(?!public\b|default\b|<)[a-z0-9._-]+`,
	String.raw`/home/(?!user\b|<)[a-z0-9._-]+/`,
	String.raw`(?<![a-z0-9])/users/(?!shared\b|<)[a-z0-9._-]+/`,
	String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`,
	String.raw`\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b`,
];

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const gitBytes = (...args) => execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
const root = git("rev-parse", "--show-toplevel").trim();
const commonDir = path.resolve(root, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim());
const all = process.argv.includes("--all");

const sources = [process.env.WORKHUB_DENYLIST_FILE, path.join(root, ".denylist"), path.join(commonDir, "info", "denylist")];
const deny = BUILTIN.map((p) => new RegExp(p, "i"));
for (const file of sources) {
	if (!file || !fs.existsSync(file)) continue;
	for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const p = line.trim();
		if (!p || p.startsWith("#")) continue;
		try {
			deny.push(new RegExp(p, "i"));
		} catch {
			console.error(`pre-commit: bad denylist pattern in ${file}: ${p}`);
			process.exit(1);
		}
	}
}

// Both modes read blobs from the index, so what is checked is exactly what would be committed.
const files = (all ? git("ls-files", "-z") : git("diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"))
	.split("\0")
	.filter(Boolean);
const problems = [];
for (const file of files) {
	for (const re of deny) if (re.test(file)) problems.push(`${file}: file name matches ${re.source}`);
	if (IMAGE_EXT.test(file)) {
		if (!IMAGE_ALLOWLIST.some((re) => re.test(file))) problems.push(`${file}: image outside the allowlist`);
		continue;
	}
	const blob = gitBytes("show", `:${file}`);
	if (blob.subarray(0, 8192).includes(0)) continue;
	blob.toString("utf8").split(/\r?\n/).forEach((line, i) => {
		for (const re of deny) if (re.test(line)) problems.push(`${file}:${i + 1}: matches ${re.source}`);
	});
}

if (problems.length) {
	console.error("pre-commit: blocked\n" + problems.map((p) => "  " + p).join("\n"));
	console.error("Fix the lines above, or commit with --no-verify if you are sure.");
	process.exit(1);
}
