// Draws the Meridian Ember avatar: a glowing ember sun crossed by meridian
// arcs over a dusk gradient. Pure Node, writes a 512x512 PNG.
// Usage: node tools/avatar.mjs <output.png>
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const SIZE = 512;
const raw = Buffer.alloc(SIZE * (SIZE * 3 + 1));

function mix(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

for (let y = 0; y < SIZE; y += 1) {
  const row = y * (SIZE * 3 + 1);
  raw[row] = 0; // filter: none
  for (let x = 0; x < SIZE; x += 1) {
    const u = x / SIZE;
    const v = y / SIZE;
    let rgb = mix([18, 16, 48], [92, 32, 72], v); // dusk gradient
    const dx = u - 0.5;
    const dy = v - 0.54;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.3) {
      const glow = 1 - dist / 0.3;
      rgb = mix([240, 120, 40], [255, 205, 110], glow * glow); // ember core
    }
    // Meridian arcs: ellipses around the ember, drawn as bright rims.
    for (const squash of [0.32, 0.58, 0.85]) {
      const ellipse = Math.hypot(dx / (0.42 * squash + 0.08), dy / 0.42);
      if (Math.abs(ellipse - 1) < 0.012) rgb = [255, 226, 170];
    }
    if (Math.abs(dist - 0.42) < 0.006) rgb = [255, 190, 120]; // outer ring
    if (v > 0.86) rgb = mix(rgb, [10, 8, 30], (v - 0.86) / 0.14); // horizon shade
    const at = row + 1 + x * 3;
    raw[at] = rgb[0];
    raw[at + 1] = rgb[1];
    raw[at + 2] = rgb[2];
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 2; // colour type RGB
const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);
const out = process.argv[2] ?? "avatar.png";
writeFileSync(out, png);
console.log(`wrote ${out} (${png.length} bytes, ${SIZE}x${SIZE})`);
