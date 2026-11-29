// Dependency-free ZIP of the direct-capture extension. Do not use the hosted
// packer here: its optional legacy API token must not enter this public ZIP.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "chrome-extension");
const output = path.join(root, "public", "thoughtflow-capture.zip");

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
      entries.push({ name: Buffer.from("thoughtflow-capture/" + relative), data });
    }
  }
  return entries;
}

// ZIP32, stored entries, UTF-8 filenames, deterministic DOS date (1980-01-01).
// The small extension is well below ZIP32 size/count limits.
const entries = collect(source);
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
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, Buffer.concat([...local, centralData, end]));
console.log("Generated public/thoughtflow-capture.zip (" + entries.length + " files)");
