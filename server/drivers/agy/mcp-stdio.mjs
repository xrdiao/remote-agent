// Native agy starts this fixed executable as the session's MCP stdio server.
// The per-session Unix socket is inside an owner-only directory.
import { createConnection } from 'node:net';

const address = process.env.RA_AGY_FUSION_SOCKET;
if (!address) process.exit(1);
const socket = createConnection(address);
socket.on('error', () => { process.exitCode = 1; process.stdin.pause(); });
socket.on('close', () => process.stdin.pause());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
