
import { channelStateDir } from '../state.mjs';

process.umask(0o077);
process.env.RA_CHANNEL_STATE_DIR = channelStateDir('weixin');
process.env.RA_CHANNEL_REDIRECT_URI ??= 'http://127.0.0.1:48719/ra-weixin/oauth/callback';
process.env.RA_CHANNEL_NAME ??= 'RA Weixin';
const { oauthCli } = await import('../hub-client.mjs');
await oauthCli();
