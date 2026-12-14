import { createPairing } from '../lib/auth.mjs';
import { runPairingTerminal } from '../lib/pairing-terminal.mjs';

const issuer = new URL(process.env.RD_MCP_PUBLIC_URL || process.env.RA_MCP_PUBLIC_URL);
const enrollment = createPairing(issuer.href, { headless: true, relay: issuer.origin });
console.log('在 OAuth 页面点击申请授权，然后在此终端核对并批准。');
await runPairingTerminal(enrollment, process.env.PORT || 3939);
