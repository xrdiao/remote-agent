import { CONFIG, PORT } from '../server/config.mjs';
import { createPairing } from '../lib/auth.mjs';
import { runPairingTerminal } from '../lib/pairing-terminal.mjs';

const publicUrl = process.env.RA_MCP_PUBLIC_URL || CONFIG.mcp?.publicUrl;
if (!publicUrl) throw Error('Configure RA_MCP_PUBLIC_URL or mcp.publicUrl before pairing');
const pairing = createPairing(new URL('/', publicUrl).href, { headless: true });
console.log('在 MCP OAuth 页面输入配对码：' + pairing.pairingCode);
await runPairingTerminal(pairing, PORT);
