import { writeFileSync } from 'node:fs';
import { agentCatalogScript } from '../server/agents/definitions.mjs';

writeFileSync(new URL('../app/js/agent-catalog.js', import.meta.url),
  '// Generated from driver manifests by scripts/generate-agent-catalog.mjs.\n' + agentCatalogScript());
