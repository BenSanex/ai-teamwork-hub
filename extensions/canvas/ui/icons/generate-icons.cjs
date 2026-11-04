'use strict';
// One-time icon generator: `node generate-icons.cjs` from this directory.
// Produces icon-192.png and icon-512.png: a rounded square filled with the app's accent
// gradient (see --accent/--accent-2 in app.css). No external packages; hand-rolled PNG
// (8-bit RGBA, filter type 0, zlib via node:zlib) since this only needs to run once.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ACCENT = [0x5c, 0xf2, 0xff]; // --accent
const ACCENT2 = [0x9b, 0x7b, 0xff]; // --accent-2
const BG = [0x07, 0x0a, 0x14]; // --bg0

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
	const typeBuf = Buffer.from(type, 'ascii');
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function lerp(a, b, t) {
	return Math.round(a + (b - a) * t);
}

function makeIcon(size) {
	const radius = Math.round(size * 0.22);
	const raw = Buffer.alloc(size * (1 + size * 4));
	let offset = 0;
	for (let y = 0; y < size; y++) {
		raw[offset++] = 0; // filter: none
		for (let x = 0; x < size; x++) {
			const t = (x + y) / (2 * (size - 1));
			let r = lerp(ACCENT[0], ACCENT2[0], t);
			let g = lerp(ACCENT[1], ACCENT2[1], t);
			let b = lerp(ACCENT[2], ACCENT2[2], t);
			let a = 255;
			const cx = x < radius ? radius : x >= size - radius ? size - 1 - radius : -1;
			const cy = y < radius ? radius : y >= size - radius ? size - 1 - radius : -1;
			if (cx >= 0 && cy >= 0) {
				const dx = x - cx;
				const dy = y - cy;
				if (dx * dx + dy * dy > radius * radius) {
					r = BG[0];
					g = BG[1];
					b = BG[2];
					a = 0;
				}
			}
			raw[offset++] = r;
			raw[offset++] = g;
			raw[offset++] = b;
			raw[offset++] = a;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // color type: RGBA
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	const idat = zlib.deflateSync(raw);
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

for (const size of [192, 512]) {
	const buf = makeIcon(size);
	fs.writeFileSync(path.join(__dirname, `icon-${size}.png`), buf);
	console.log(`wrote icon-${size}.png (${buf.length} bytes)`);
}
