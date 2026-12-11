import path from 'node:path';
import { createReleaseManifest, stageReleaseCandidate } from '../../lib/rust-provenance.mjs';

const [flag, staging] = process.argv.slice(2);
const manifest = flag === '--candidate-snapshot'
  ? await stageReleaseCandidate(process.cwd(), path.resolve(staging))
  : await createReleaseManifest(path.resolve(flag || '.'));
process.stdout.write(manifest);
