// Generates the temporary StudyFlow logo: extension PNG icons and the shared SVG.
// Run: node scripts/studyflow-assets.mjs
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const iconDir = path.join(root, "chrome-extension", "icons");
fs.mkdirSync(iconDir, { recursive: true });

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="StudyFlow">
  <defs>
    <linearGradient id="sfg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#7c3aed"/>
      <stop offset="1" stop-color="#be185d"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="16" fill="url(#sfg)"/>
  <path d="M20 22 L44 22 M20 22 L32 44 M44 22 L32 44" fill="none" stroke="#ffffff" stroke-width="4" stroke-linecap="round" opacity="0.92"/>
  <circle cx="20" cy="22" r="7" fill="#ffffff"/>
  <circle cx="44" cy="22" r="7" fill="#ffffff"/>
  <circle cx="32" cy="44" r="7" fill="#ffffff"/>
</svg>
`;

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, pixels) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Signed distance helpers in a 64x64 design space.
function distSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  const cx = Math.max(x0 + r, Math.min(x1 - r, x));
  const cy = Math.max(y0 + r, Math.min(y1 - r, y));
  return Math.hypot(x - cx, y - cy) <= r || (x >= x0 && x <= x1 && y >= y0 && y <= y1);
}

function sample(x, y) {
  // returns [r,g,b,a] 0..255
  if (!inRoundedRect(x, y, 2, 2, 62, 62, 16)) return [0, 0, 0, 0];
  const t = Math.max(0, Math.min(1, (x + y - 4) / 120));
  let r = Math.round(0x7c + (0xbe - 0x7c) * t);
  let g = Math.round(0x3a + (0x18 - 0x3a) * t);
  let b = Math.round(0xed + (0x5d - 0xed) * t);
  const nodes = [[20, 22], [44, 22], [32, 44]];
  const lines = [[20, 22, 44, 22], [20, 22, 32, 44], [44, 22, 32, 44]];
  let white = 0;
  for (const [ax, ay, bx, by] of lines) {
    if (distSegment(x, y, ax, ay, bx, by) <= 2.1) white = 1;
  }
  for (const [nx, ny] of nodes) {
    if (Math.hypot(x - nx, y - ny) <= 7) white = 1;
  }
  if (white) return [255, 255, 255, 255];
  return [r, g, b, 255];
}

function render(size) {
  const SS = 4;
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = ((x + (sx + 0.5) / SS) / size) * 64;
          const py = ((y + (sy + 0.5) / SS) / size) * 64;
          const [sr, sg, sb, sa] = sample(px, py);
          r += sr * sa; g += sg * sa; b += sb * sa; a += sa;
        }
      }
      const i = (y * size + x) * 4;
      if (a > 0) {
        pixels[i] = Math.round(r / a);
        pixels[i + 1] = Math.round(g / a);
        pixels[i + 2] = Math.round(b / a);
        pixels[i + 3] = Math.round(a / (SS * SS));
      }
    }
  }
  return encodePng(size, pixels);
}

for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(path.join(iconDir, `icon${size}.png`), render(size));
}

const publicTargets = [
  path.join(root, "public", "studyflow-logo.svg"),
  path.join(root, "..", "QuestionFlow", "public", "studyflow-logo.svg"),
];
for (const target of publicTargets) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, SVG);
}
console.log("Generated StudyFlow icons and logo SVG");
