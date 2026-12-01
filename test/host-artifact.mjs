import fs from 'node:fs';
import path from 'node:path';

// Read only the installed artifact; extraction is confined to a caller-owned test directory.
export function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  const prefix = Buffer.alloc(16); fs.readSync(fd, prefix, 0, 16, 0);
  const bytes = Buffer.alloc(prefix.readUInt32LE(12)); fs.readSync(fd, bytes, 0, bytes.length, 16);
  const root = JSON.parse(bytes.toString()), base = 8 + prefix.readUInt32LE(4);
  function entry(name) { return name.split('/').reduce((node, key) => node?.files?.[key], root); }
  function read(name) {
    const item = entry(name); if (!item || item.files || item.link) throw new Error('Missing artifact file: ' + name);
    if (item.unpacked) return fs.readFileSync(file + '.unpacked/' + name);
    const out = Buffer.alloc(item.size); fs.readSync(fd, out, 0, out.length, base + Number(item.offset)); return out;
  }
  function extract(prefix, destination) {
    const walk = (node, relative = '') => {
      for (const [name, value] of Object.entries(node.files || {})) {
        const rel = relative + name, target = path.resolve(destination, rel);
        if (!target.startsWith(path.resolve(destination) + path.sep)) throw new Error('Unsafe artifact entry');
        if (value.files) walk(value, rel + '/');
        else if (!value.link) { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, read(prefix + '/' + rel)); }
      }
    };
    walk(entry(prefix));
  }
  return { read, extract, list: prefix => Object.keys(entry(prefix)?.files || {}), close: () => fs.closeSync(fd) };
}
