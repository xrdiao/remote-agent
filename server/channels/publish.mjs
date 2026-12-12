
import { callRa } from './hub-client.mjs';

const [route_id, client_request_id, format] = process.argv.slice(2);
try {
  if (!process.env.RA_CHANNEL_STATE_DIR || !route_id || !client_request_id || (format && format !== '--json'))
    throw Error('Use the producer state directory. publish ROUTE_ID REQUEST_ID [--json] < result');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString();
    if (input.length > 24000) throw Error('channel_notice_input_too_long');
  }
  const { text, artifacts } = format ? JSON.parse(input) : { text: input.trim() };
  const result = await callRa('publish_channel_notice', { route_id, client_request_id, text,
    ...(artifacts && { artifacts }) });
  if (result.error) throw Error(result.error);
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
