// The JS host does not own Hub SQLite, enrollment, policy or receipts.
// Load a matching Rust build lazily: standalone nodes need not load Hub code.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const require = createRequire(import.meta.url);
let loaded;
export function hubSourceDigest() {
  const root = fileURLToPath(new URL('../../crates/ra-hub/', import.meta.url));
  const names = ['Cargo.toml', 'Cargo.lock', 'build.rs', ...fs.readdirSync(path.join(root, 'src'), { withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => 'src/' + entry.name)].sort();
  const hash = createHash('sha256');
  for (const name of names) {
    const bytes = fs.readFileSync(path.join(root, name)), size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(name).update(Buffer.from([0])).update(size).update(bytes);
  }
  return hash.digest('hex');
}
export function hubNative() {
  if (loaded) return loaded;
  const file = process.env.RA_HUB_NATIVE_BIN || fileURLToPath(new URL('../../bin/ra-hub.node', import.meta.url));
  if (!path.isAbsolute(file)) throw Error('hub_native_path_must_be_absolute');
  try {
    const native = require(file);
    if (typeof native.NativeHubStore !== 'function' || typeof native.authorityJson !== 'function'
        || typeof native.policyJson !== 'function' || typeof native.directoryMatrix !== 'function'
        || native.sourceDigest?.() !== hubSourceDigest()) throw Error('hub_native_contract_mismatch');
    loaded = native;
    return loaded;
  } catch (error) {
    throw Object.assign(Error(error.message === 'hub_native_contract_mismatch' ? error.message : 'hub_native_unavailable'), { cause: error });
  }
}
export function nativeJson(method, ...args) {
  const native = hubNative();
  const value = JSON.parse(native[method](JSON.stringify(args)));
  return value === null ? undefined : value;
}
export function nativeAuthority(method, ...args) {
  const value = JSON.parse(hubNative().authorityJson(method, JSON.stringify(args)));
  return value === null ? undefined : value;
}

// Binary projection avoids materializing and serializing O(N²) Rust JSON objects.
export function nativeDirectory(nodes, sources) {
  const matrix = hubNative().directoryMatrix(JSON.stringify([nodes, sources]));
  if (matrix.length !== nodes.length * sources.length) throw Error('hub_native_contract_mismatch');
  return matrix;
}
