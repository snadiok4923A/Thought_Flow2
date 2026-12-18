// Builds the unified StudyFlow extension ZIP from the single canonical source
// (Thought_Flow2/chrome-extension) and writes the SAME bytes to both websites:
//   Thought_Flow2/public/StudyFlow.zip
//   ../QuestionFlow/public/StudyFlow.zip
// Dependency-free ZIP (stored entries, deterministic timestamps) so both files
// have the same SHA-256 hash. Tests and hosted credentials are not included.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "chrome-extension");
const tfOutput = path.join(root, "public", "StudyFlow.zip");
const qfOutput = path.join(root, "..", "QuestionFlow", "public", "StudyFlow.zip");
const PREFIX = "StudyFlow/";

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collect(dir, prefix = "") {
  const entries = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".") || (!prefix && entry.name === "test")) continue;
    const fullPath = path.join(dir, entry.name);
    const relative = prefix + entry.name;
    if (entry.isDirectory()) entries.push(...collect(fullPath, relative + "/"));
    else if (entry.isFile()) {
      const data = relative === "hosted-config.js"
        ? Buffer.from('globalThis.TF_HOSTED_CONFIG = { apiBase: "", token: "" };\n')
        : fs.readFileSync(fullPath);
      entries.push({ name: Buffer.from(PREFIX + relative), data });
    }
  }
  return entries;
}

function buildZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const crc = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, data);

    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8);
    directory.writeUInt16LE(0x21, 14);
    directory.writeUInt32LE(crc, 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, name);
    offset += header.length + name.length + data.length;
  }
  const centralData = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralData.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralData, end]);
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

const entries = collect(source);
const zip = buildZip(entries);
fs.mkdirSync(path.dirname(tfOutput), { recursive: true });
fs.writeFileSync(tfOutput, zip);
fs.mkdirSync(path.dirname(qfOutput), { recursive: true });
fs.writeFileSync(qfOutput, zip);

// Remove outdated packages from active download paths.
for (const old of [
  path.join(root, "public", "thoughtflow-capture.zip"),
  path.join(root, "dist", "thoughtflow-capture.zip"),
  path.join(root, "..", "QuestionFlow", "public", "thoughtflow-capture.zip"),
  path.join(root, "..", "QuestionFlow", "dist", "thoughtflow-capture.zip"),
]) {
  try { fs.rmSync(old, { force: true }); } catch { /* optional */ }
}

const tfHash = sha256(fs.readFileSync(tfOutput));
const qfHash = sha256(fs.readFileSync(qfOutput));
if (tfHash !== qfHash) throw new Error("StudyFlow.zip copies differ: " + tfHash + " vs " + qfHash);
console.log(`Generated StudyFlow.zip (${entries.length} files, sha256 ${tfHash})`);
console.log(`  ${tfOutput}`);
console.log(`  ${qfOutput}`);
