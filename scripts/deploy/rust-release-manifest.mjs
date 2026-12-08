import path from 'node:path';
import { createReleaseManifest } from '../../lib/rust-provenance.mjs';

console.log((await createReleaseManifest(path.resolve(process.argv[2] || '.'))).trimEnd());
