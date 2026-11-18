import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deliveryPayloads, sendDelivery, type DeliveryPayload } from '../src/discord.js';
import { fixture } from './helpers.js';
import type { Outbound } from '../src/types.js';

test('a spoken reply goes out as one Discord voice message without text', () => {
  const row = { id: 'v1', content: '', origin: 'notice', file_path: '/tmp/x.ogg' } as Outbound;
  const plain = deliveryPayloads(row);
  const payloads = deliveryPayloads(row, false, { durationS: 2.5, waveform: 'AAEC' });
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]!.content, '');
  assert.equal(payloads[0]!.flags, 8192);
  assert.deepEqual(payloads[0]!.files, [
    { attachment: '/tmp/x.ogg', name: 'voice-message.ogg', waveform: 'AAEC', duration: 2.5 },
  ]);
  assert.equal(payloads[0]!.nonce, plain[0]!.nonce);
  assert.equal(plain[0]!.flags, undefined);
  assert.equal(plain[0]!.files[0]!.name, 'x.ogg');
  assert.match(plain[0]!.content, /Clawstrum notice/);
});

test('the outbox keeps voice metadata for a new row and delivery uses it', async (t) => {
  const f = fixture(t);
  const clip = path.join(f.home, 'clip.ogg');
  fs.writeFileSync(clip, 'ogg');
  const id = f.store.outbox(f.session.id, '', {
    file: clip,
    key: 'voice-key',
    voice: { durationS: 3.25, waveform: 'AQID' },
  });
  assert.deepEqual(f.store.outboxVoice(id), { durationS: 3.25, waveform: 'AQID' });
  const plain = f.store.outbox(f.session.id, 'text only');
  assert.equal(f.store.outboxVoice(plain), undefined);
  const row = f.store.get<Outbound>('SELECT * FROM outbox WHERE id=?', id)!;
  const sent: DeliveryPayload[] = [];
  await sendDelivery(f.store, row, async (payload) => {
    sent.push(payload);
    return { id: 'remote' };
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.flags, 8192);
  assert.equal(sent[0]!.files[0]!.duration, 3.25);
});

test('a rejected voice message goes out once as a plain audio file, also after a restart', async (t) => {
  const f = fixture(t);
  const clip = path.join(f.home, 'clip.ogg');
  fs.writeFileSync(clip, 'ogg');
  const id = f.store.outbox(f.session.id, '', {
    file: clip,
    key: 'voice-key',
    voice: { durationS: 2, waveform: 'AQID' },
  });
  const row = f.store.get<Outbound>('SELECT * FROM outbox WHERE id=?', id)!;
  const rejected = Object.assign(new Error('Invalid Form Body'), { status: 400 });
  const sent: DeliveryPayload[] = [];
  // The fallback itself fails transiently: the retry must resume it, not the voice message.
  await assert.rejects(
    sendDelivery(f.store, row, async (payload) => {
      sent.push(payload);
      throw payload.flags ? rejected : Object.assign(new Error('gateway'), { status: 502 });
    }),
  );
  const remote = await sendDelivery(f.store, row, async (payload) => {
    sent.push(payload);
    return { id: 'remote' };
  });
  assert.equal(remote, 'remote');
  assert.deepEqual(
    sent.map((p) => p.flags),
    [8192, undefined, undefined],
  );
  assert.deepEqual(sent[2]!.files, [{ attachment: clip, name: 'voice-message.ogg' }]);
  assert.equal(sent[1]!.nonce, sent[2]!.nonce);
  assert.notEqual(sent[0]!.nonce, sent[2]!.nonce);
});

test('a plain file rejected after the voice fallback fails the delivery', async (t) => {
  const f = fixture(t);
  const clip = path.join(f.home, 'clip.ogg');
  fs.writeFileSync(clip, 'ogg');
  const id = f.store.outbox(f.session.id, '', {
    file: clip,
    key: 'voice-key',
    voice: { durationS: 2, waveform: 'AQID' },
  });
  const row = f.store.get<Outbound>('SELECT * FROM outbox WHERE id=?', id)!;
  let calls = 0;
  await assert.rejects(
    sendDelivery(f.store, row, async () => {
      calls++;
      throw Object.assign(new Error('Missing Permissions'), { status: 403 });
    }),
    /Missing Permissions/,
  );
  assert.equal(calls, 2);
});
