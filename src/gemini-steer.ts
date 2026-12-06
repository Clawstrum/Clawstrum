import type { Store } from './store.js';

/**
 * Mid-turn input for Gemini leads. agy (ACP) cannot take a new user message while a turn runs, so
 * the engine's offer (the same text steer() builds for Claude and Codex) waits in a metadata row
 * that the Clawstrum MCP server reads. The MCP server is a separate process that agy starts; the
 * first tool result of the run after the offer carries the text, and that claim is one atomic
 * transaction, so a message is handed over once whichever path (any tool, or check_messages) comes
 * first. The adapter sees the claim and only then reports the messages as injected.
 */
export interface SteerOffer {
  state: 'offered' | 'claimed';
  ids: string[];
  text: string;
  at: number;
}

export const steerKey = (runId: string) => `gemini-steer:${runId}`;

/** Offered text, for the lead's tool results. Appended to a tool result or returned by check_messages. */
export const WAITING_NOTE =
  'These user messages arrived while you were working. Send a quick acknowledgement with send_message, then take them into account in your work.';

/** Added to a Gemini lead's system prompt (or to the message of a resumed session). */
export const GEMINI_STEERING_INSTRUCTION = `# Messages that arrive while you work
The user can write to you in the middle of a turn, and you cannot see those messages unless you ask. Waiting messages appear in the result of any Clawstrum tool you call (send_message, history, research_status and the others) and in the result of check_messages. After every shell command or file step that took more than a few seconds, call check_messages before your next step, and call it once more before you write your final answer. When messages appear, first send a quick acknowledgement with send_message, then take them into account and carry on.`;

function parse(value: string | undefined): SteerOffer | undefined {
  if (!value) return undefined;
  try {
    const offer = JSON.parse(value) as SteerOffer;
    return offer && Array.isArray(offer.ids) && typeof offer.text === 'string' ? offer : undefined;
  } catch {
    return undefined;
  }
}

/** Put a new offer in the row. False when an earlier offer for this run is still outstanding. */
export function postOffer(store: Store, runId: string, ids: string[], text: string): boolean {
  return store.transaction(() => {
    const old = parse(
      store.get<{ value: string }>('SELECT value FROM metadata WHERE key=?', steerKey(runId))
        ?.value,
    );
    if (old) return false;
    const offer: SteerOffer = { state: 'offered', ids, text, at: Date.now() };
    store.exec(
      'INSERT INTO metadata(key,value) VALUES(?,?)',
      steerKey(runId),
      JSON.stringify(offer),
    );
    return true;
  });
}

/**
 * Take the offered text for this run, once. The row moves from "offered" to "claimed" inside one
 * transaction, so two processes asking at the same moment cannot both get it.
 */
export function claimOffer(store: Store, runId: string): string | undefined {
  return store.transaction(() => {
    const row = store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      steerKey(runId),
    );
    const offer = parse(row?.value);
    if (!offer || offer.state !== 'offered') return undefined;
    store.exec(
      'UPDATE metadata SET value=? WHERE key=?',
      JSON.stringify({ ...offer, state: 'claimed' }),
      steerKey(runId),
    );
    return offer.text;
  });
}

/**
 * Settle the run's offer. A claimed offer is consumed and returned as 'claimed'. An unclaimed one is
 * returned as 'pending', or withdrawn (row deleted, so no later tool call can claim it) and returned
 * as 'withdrawn' when `withdraw` is set.
 */
export function settleOffer(
  store: Store,
  runId: string,
  withdraw: boolean,
): { result: 'claimed' | 'withdrawn' | 'pending'; ids: string[] } | undefined {
  return store.transaction(() => {
    const row = store.get<{ value: string }>(
      'SELECT value FROM metadata WHERE key=?',
      steerKey(runId),
    );
    if (!row) return undefined;
    const offer = parse(row.value);
    if (!offer) {
      store.exec('DELETE FROM metadata WHERE key=?', steerKey(runId));
      return undefined;
    }
    if (offer.state === 'offered' && !withdraw) return { result: 'pending', ids: offer.ids };
    store.exec('DELETE FROM metadata WHERE key=?', steerKey(runId));
    return {
      result: offer.state === 'claimed' ? 'claimed' : 'withdrawn',
      ids: offer.ids,
    };
  });
}

/** Append the claimed text to a tool result, whatever shape its text blocks have. */
export function withWaiting<T>(out: T, text: string): T {
  const block = { type: 'text' as const, text: `${text}\n${WAITING_NOTE}` };
  const content = (out as { content?: unknown } | undefined)?.content;
  if (Array.isArray(content)) return { ...(out as object), content: [...content, block] } as T;
  return { content: [block] } as T;
}
