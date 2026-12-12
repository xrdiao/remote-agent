
import os from 'node:os';
import path from 'node:path';

export function channelStateDir(kind = process.env.RA_CHANNEL_KIND || 'channel') {
  return path.resolve(process.env.RA_CHANNEL_STATE_DIR || path.join(os.homedir(), '.agent-remote', 'channels', kind));
}
