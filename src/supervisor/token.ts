import * as crypto from "node:crypto";

export function tokenMatches(given: string | undefined | null, token: string): boolean {
	if (typeof given !== "string" || given.length === 0) return false;
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(token, "utf8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}
