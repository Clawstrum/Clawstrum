import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Discord } from '../src/discord.js';
import { Engine } from '../src/engine.js';
import { heldInputsPreamble, holdInput } from '../src/held-inputs.js';
import { fixture, ok } from './helpers.js';

// Stands in for scripts/transcribe.py: the transcript is the audio file's own content, 'fail' makes it fail.
const FAKE = `import fs from 'node:fs';
const audio = process.argv[2];
fs.appendFileSync(audio + '.calls', 'x');
const text = fs.readFileSync(audio, 'utf8');
if (text === 'fail') { console.error('no module named sherpa_onnx'); process.exit(1); }
console.log(JSON.stringify({ text, duration_s: 2 }));
`;

function setup(t: any, voiceOn = true) {
  const f = fixture(t);
  (f.config.discord as any).respondToBots = true;
  (f.config.discord as any).allowAllSenders = true;
  const script = path.join(f.home, 'fake-transcriber.mjs');
  fs.writeFileSync(script, FAKE);
  f.config.voice = {
    enabled: voiceOn,
    python: process.execPath,
    asrDir: 'asr',
    script,
    speak: { enabled: false, voice: 'Toby' },
  };
  const discord = new Discord(
    f.config,
    f.store,
    new Engine(f.config, f.store, { claude: ok, codex: ok }),
  );
  (discord.client as any).user = { id: '999999', username: 'Rook' };
  const channel: any = {
    id: '987654',
    name: 'shared',
    isTextBased: () => true,
    isThread: () => false,
  };
  // The Discord CDN: the path of the URL is the audio content, and '/slow' answers late.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL) => {
    const body = decodeURIComponent(new URL(url).pathname.slice(1));
    if (body.startsWith('slow:')) await new Promise((r) => setTimeout(r, 150));
    return new Response(body.replace(/^slow:/, ''));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  let n = 0;
  const send = (
    content: string,
    opts: { bot?: boolean; audio?: string; file?: string; author?: string } = {},
  ) => {
    const attachments = new Map<string, any>();
    if (opts.audio)
      attachments.set('a', {
        name: 'voice-message.ogg',
        url: `https://cdn.discordapp.com/${encodeURIComponent(opts.audio)}`,
        size: opts.audio.length,
        contentType: 'audio/ogg',
      });
    if (opts.file)
      attachments.set('b', {
        name: opts.file,
        url: 'https://cdn.discordapp.com/x',
        size: 1,
        contentType: 'application/pdf',
      });
    return (discord as any).onMessage(
      {
        id: String(1000 + n++),
        createdTimestamp: Date.now() + n,
        author: {
          id: opts.bot ? '777777' : '123456',
          bot: !!opts.bot,
          displayName: opts.author ?? 'owner',
        },
        guildId: '555555',
        channelId: '987654',
        channel,
        content,
        attachments,
        mentions: { users: new Map(), roles: new Map() },
        react: async () => undefined,
      },
      false,
    );
  };
  const inbound = () =>
    f.store.all<any>('SELECT content,attachments FROM inbound ORDER BY created_at');
  return { f, discord, send, inbound };
}

test('a voice note that names this bot is answered, with its transcript kept for the turn', async (t) => {
  const { f, discord, send, inbound } = setup(t);
  try {
    await send('here', { bot: true, author: 'WREN' });
    await send('an aside', {});
    await send('', { audio: 'Rook, are you there?' });
    const rows = inbound();
    assert.equal(rows.length, 1);
    assert.match(rows[0].content, /owner: an aside/);
    const [a] = JSON.parse(rows[0].attachments);
    assert.equal(a.transcript, 'Rook, are you there?');
    assert.ok(a.path && fs.existsSync(a.path), 'downloaded, so the turn does not fetch it again');
    assert.equal(fs.readFileSync(a.path + '.calls', 'utf8').length, 1, 'transcribed once');
  } finally {
    await discord.close();
  }
  void f;
});

test('a voice note that does not name this bot is held with its transcript', async (t) => {
  const { discord, send, inbound } = setup(t);
  try {
    await send('here', { bot: true, author: 'WREN' });
    await send('', { audio: 'Wren, how did the run go?' });
    assert.equal(inbound().length, 0);
    await send('Rook, status?');
    const rows = inbound();
    assert.equal(rows.length, 1);
    assert.match(rows[0].content, /owner: \[voice note\] Wren, how did the run go\?/);
    assert.match(rows[0].content, /Rook, status\?$/);
  } finally {
    await discord.close();
  }
});

test('a voice message from another bot is held, not transcribed and not answered', async (t) => {
  const { discord, send, inbound } = setup(t);
  try {
    await send('here', { bot: true, author: 'WREN' });
    // Its words would name this bot, so a transcription would make it answer.
    await send('', { bot: true, author: 'WREN', audio: 'Rook, are you there?' });
    assert.equal(inbound().length, 0);
    await send('Rook, status?');
    const rows = inbound();
    assert.equal(rows.length, 1);
    assert.match(rows[0].content, /WREN: \[voice note, not transcribed\]\n/);
    assert.doesNotMatch(rows[0].content, /are you there/);
  } finally {
    await discord.close();
  }
});

test('a held voice note whose transcription fails, or with voice off, gets a placeholder', async (t) => {
  for (const voiceOn of [true, false]) {
    const { discord, send, inbound } = setup(t, voiceOn);
    try {
      await send('here', { bot: true, author: 'WREN' });
      await send('', { audio: 'fail' });
      assert.equal(inbound().length, 0);
      await send('Rook, status?');
      const rows = inbound();
      assert.equal(rows.length, 1, `voice ${voiceOn}`);
      assert.match(rows[0].content, /owner: \[voice note, not transcribed\]\n/);
    } finally {
      await discord.close();
    }
  }
});

test('a message sent while a voice note is being transcribed is handled after it', async (t) => {
  const { discord, send, inbound } = setup(t);
  try {
    await send('here', { bot: true, author: 'WREN' });
    const voice = send('', { audio: 'slow:Wren, a slow one' });
    const later = send('Rook, status?');
    await Promise.all([voice, later]);
    const rows = inbound();
    assert.equal(rows.length, 1);
    assert.match(rows[0].content, /owner: \[voice note\] Wren, a slow one/);
  } finally {
    await discord.close();
  }
});

test('a held message with no text shows its attachment names, never an empty line', (t) => {
  const f = fixture(t);
  holdInput(f.store, f.session.id, {
    id: '1',
    author: 'owner',
    text: '',
    attachments: [{ name: 'report.pdf' }, { name: 'plot.png' }],
    at: 1_000,
  });
  holdInput(f.store, f.session.id, {
    id: '2',
    author: 'owner',
    text: '  ',
    attachments: [],
    at: 2_000,
  });
  const lines = heldInputsPreamble(f.store, f.session.id).split('\n');
  assert.ok(
    lines.includes(
      '[1970-01-01T00:00:01.000Z] owner: [attachment: report.pdf] [attachment: plot.png]',
    ),
  );
  assert.ok(lines.includes('[1970-01-01T00:00:02.000Z] owner: [empty message]'));
  assert.ok(!lines.some((l) => /: $/.test(l)));
});
