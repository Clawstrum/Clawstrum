/**
 * Slack conversation ids, kept apart from src/slack.ts so code that only needs to tell platforms
 * apart does not load the Slack client.
 *
 * A Slack channel, private channel or direct message is its own Slack id (C…, G…, D…). A thread
 * is `<channel id>-<thread_ts>`. An inbound message id is `<channel id>-<ts>`. Discord ids are
 * all digits, so the two never collide.
 */
const CONVERSATION = /^([CDG][A-Z0-9]{2,40})(?:-(\d{6,12}\.\d{1,9}))?$/;
/** True for a Slack conversation or message id. */
export function isSlackConversation(id: string): boolean {
  return CONVERSATION.test(id);
}
export function slackConversation(channel: string, threadTs?: string): string {
  return threadTs ? `${channel}-${threadTs}` : channel;
}
export function parseSlackConversation(id: string): { channel: string; threadTs?: string } {
  const match = CONVERSATION.exec(id);
  if (!match) throw new Error(`Not a Slack conversation id: ${id}`);
  return match[2] ? { channel: match[1]!, threadTs: match[2] } : { channel: match[1]! };
}
/** Order two Slack timestamps ("seconds.micros") without floating point rounding. */
export function compareTs(a: string, b: string): number {
  const [as = '0', af = ''] = a.split('.');
  const [bs = '0', bf = ''] = b.split('.');
  const sec = BigInt(as) - BigInt(bs);
  if (sec) return sec < 0n ? -1 : 1;
  const fa = BigInt((af + '000000000').slice(0, 9));
  const fb = BigInt((bf + '000000000').slice(0, 9));
  return fa === fb ? 0 : fa < fb ? -1 : 1;
}
