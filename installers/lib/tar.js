// @ts-check
'use strict';

// Minimal POSIX tar (ustar + pax long names) writer, gzip-compressed. The
// macOS package is built on any OS, and a Windows file system has no execute
// bit: writing the archive here lets the build set 0755 on node, tokscale and
// the .command files explicitly. Regular files and directories only.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');

const BLOCK = 512;

/**
 * @param {Buffer} buffer @param {number} offset @param {number} length @param {string} value
 */
function writeString(buffer, offset, length, value) {
  buffer.write(value, offset, Math.min(Buffer.byteLength(value), length), 'utf8');
}

/** @param {Buffer} buffer @param {number} offset @param {number} length @param {number} value */
function writeOctal(buffer, offset, length, value) {
  writeString(buffer, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

/**
 * @param {{ name: string, mode: number, size: number, mtime: number, type: '0' | '5' | 'x' }} entry
 */
function header({ name, mode, size, mtime, type }) {
  const block = Buffer.alloc(BLOCK);
  writeString(block, 0, 100, name);
  writeOctal(block, 100, 8, mode);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, mtime);
  block.fill(' ', 148, 156);
  writeString(block, 156, 1, type);
  writeString(block, 257, 6, 'ustar\0');
  writeString(block, 263, 2, '00');
  let sum = 0;
  for (const byte of block) sum += byte;
  writeString(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

/** @param {Buffer} data */
function padding(data) {
  const rest = data.length % BLOCK;
  return rest ? Buffer.alloc(BLOCK - rest) : Buffer.alloc(0);
}

/**
 * @param {string} name archive path, '/'-separated
 * @param {number} mtime
 * @returns {Buffer[]} a pax header carrying the full path when ustar cannot
 */
function longNameRecords(name, mtime) {
  if (Buffer.byteLength(name) < 100) return [];
  const body = (/** @type {number} */ length) => `${length} path=${name}\n`;
  let length = Buffer.byteLength(body(0));
  while (Buffer.byteLength(body(length)) !== length) length = Buffer.byteLength(body(length));
  const data = Buffer.from(body(length));
  return [header({ name: 'PaxHeader', mode: 0o644, size: data.length, mtime, type: 'x' }), data, padding(data)];
}

/**
 * Writes `<out>` (.tar.gz) from a directory tree.
 * @param {{ root: string, prefix: string, out: string, modeFor: (relative: string, isDirectory: boolean) => number }} options
 *   prefix: top-level folder name inside the archive; modeFor: POSIX mode per entry
 */
async function writeTarGz({ root, prefix, out, modeFor }) {
  const mtime = Math.floor(Date.now() / 1000);
  /** @returns {Generator<Buffer>} */
  function* entries(/** @type {string} */ dir, /** @type {string} */ relative) {
    const name = relative ? `${prefix}/${relative}/` : `${prefix}/`;
    yield* longNameRecords(name, mtime);
    yield header({ name: name.slice(0, 99), mode: modeFor(relative, true), size: 0, mtime, type: '5' });
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRelative = relative ? `${relative}/${item.name}` : item.name;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        yield* entries(full, childRelative);
      } else if (item.isFile()) {
        const data = fs.readFileSync(full);
        const fileName = `${prefix}/${childRelative}`;
        yield* longNameRecords(fileName, mtime);
        yield header({ name: fileName.slice(0, 99), mode: modeFor(childRelative, false), size: data.length, mtime, type: '0' });
        yield data;
        yield padding(data);
      } else {
        throw new Error(`Unsupported file type in package (symlink?): ${full}`);
      }
    }
  }
  function* archive() {
    yield* entries(root, '');
    yield Buffer.alloc(BLOCK * 2);
  }
  await pipeline(archive, zlib.createGzip({ level: 9 }), fs.createWriteStream(out));
}

module.exports = { writeTarGz };
