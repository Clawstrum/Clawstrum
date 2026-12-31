import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { listToolDescriptors } from '../src/dashboard.js';
import { parseCommand } from '../src/chat.js';
import {
  buildContext,
  CLAWSTRUM_ROOT,
  FEATURES_FILE,
  featureIndex,
  featureLines,
} from '../src/context.js';
import { fixture } from './helpers.js';

// templates/FEATURES.md is the one list of what Clawstrum can do, and every lead and subagent prompt
// carries a compact form of it. These tests read each user-facing name from the code that defines
// it, so a new config key, CLI command, chat command or tool cannot ship without a line there.
const features = fs.readFileSync(FEATURES_FILE, 'utf8');
/** Every `code span` in the index. */
const spans = [...features.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
/** Words of the spans that start with a prefix, split on spaces, `|`, `[` and `]`. */
const words = (prefix: string) =>
  new Set(
    spans
      .filter((s) => s.startsWith(prefix))
      .flatMap((s) => s.split(/[\s|[\]]+/))
      .filter(Boolean),
  );
const missing = (names: Iterable<string>, has: (name: string) => boolean) =>
  [...new Set(names)].filter((name) => !has(name)).sort();

// Names that are not features a user turns on or asks for. Keep this short and say why.
const IGNORED_CLI = new Set([
  'help', // prints the command list
  '--version', // prints the version
]);

test('every top-level config key and discord.* key has a line in FEATURES.md', () => {
  const schema = z.toJSONSchema(configSchema) as any;
  const top = Object.keys(schema.properties);
  const discord = Object.keys(schema.properties.discord.properties);
  assert.ok(top.includes('discord') && discord.includes('channelIds'), 'schema shape changed');
  assert.deepEqual(
    missing(top, (key) => spans.some((s) => s === key || s.startsWith(`${key}.`))),
    [],
    'config keys with no `key` or `key.x` mention in templates/FEATURES.md',
  );
  assert.deepEqual(
    missing(discord, (key) => new RegExp(`\`discord\\.${key}(?![A-Za-z0-9])`).test(features)),
    [],
    'discord.* keys with no mention in templates/FEATURES.md',
  );
});

test('every CLI command has a line in FEATURES.md', () => {
  const source = fs.readFileSync('src/cli-main.ts', 'utf8');
  const help = source.slice(
    source.indexOf('const HELP = `'),
    source.indexOf('`;', source.indexOf('const HELP = `')),
  );
  const fromHelp = [...help.matchAll(/^clawstrum ([a-z|-]+)/gm)].flatMap((m) => m[1]!.split('|'));
  const handled = [...source.matchAll(/command === '([a-z][a-z-]*)'/g)].map((m) => m[1]!);
  assert.ok(fromHelp.length > 20 && handled.includes('start'), 'CLI source shape changed');
  const listed = words('clawstrum ');
  assert.deepEqual(
    missing(
      [...fromHelp, ...handled].filter((c) => !IGNORED_CLI.has(c)),
      (c) => listed.has(c),
    ),
    [],
    'CLI commands with no `clawstrum COMMAND ...` mention in templates/FEATURES.md',
  );
});

test('every !clawstrum chat command and terminal control has a line in FEATURES.md', () => {
  const source = fs.readFileSync('src/chat.ts', 'utf8');
  const pattern = /\/\^!clawstrum(.*)\/\.exec/.exec(source)?.[1] ?? '';
  const commands = [...pattern.matchAll(/\(((?:[a-z]+\|)*[a-z]+)\)/g)].flatMap((m) =>
    m[1]!.split('|'),
  );
  assert.ok(commands.includes('status') && commands.includes('switch'), 'parser shape changed');
  for (const command of commands)
    assert.equal(
      parseCommand(command === 'switch' ? '!clawstrum switch acct' : `!clawstrum ${command}`)
        ?.command,
      command,
    );
  const listed = words('!clawstrum');
  assert.deepEqual(
    missing(commands, (c) => listed.has(c)),
    [],
    'chat commands with no `!clawstrum COMMAND` mention in templates/FEATURES.md',
  );
  // Exact-text controls (`t === '!reset'`), key tables (`'!enter': 'Enter'`) and prefix commands
  // (`/^!live`) in every src/terminal*.ts file.
  const terminal = fs
    .readdirSync('src')
    .filter((name) => /^terminal.*\.ts$/.test(name))
    .map((name) => fs.readFileSync(`src/${name}`, 'utf8'))
    .join('\n');
  const controls = [
    ...[...terminal.matchAll(/'(![a-z]+|\^[A-Z])'/g)].map((m) => m[1]!),
    ...[...terminal.matchAll(/\/\^(![a-z]+)/g)].map((m) => m[1]!),
  ];
  assert.ok(
    controls.includes('^C') && controls.includes('!reset'),
    'terminal control shape changed',
  );
  assert.deepEqual(
    missing(controls, (c) => spans.some((s) => s.split(/\s+/)[0] === c)),
    [],
    'terminal channel controls with no `control` mention in templates/FEATURES.md',
  );
});

test('every MCP tool a lead or subagent can get has a line in FEATURES.md', () => {
  // Every optional tool switched on, so conditional registrations are listed too.
  const config = configSchema.parse({
    version: 1,
    discord: { ownerIds: ['123456'], dashboard: { enabled: true } },
    accounts: [{ id: 'a', provider: 'codex', home: 'accounts/a' }],
    research: { enabled: true },
    groups: { enabled: true },
    voice: { enabled: true, speak: { enabled: true } },
    workAlone: { enabled: true },
  });
  const tools = [...listToolDescriptors(config, false), ...listToolDescriptors(config, true)].map(
    (t) => t.name,
  );
  assert.ok(tools.includes('send_message') && tools.includes('research_delegate'));
  assert.deepEqual(
    missing(tools, (name) => spans.includes(name)),
    [],
    'MCP tools with no `tool_name` mention in templates/FEATURES.md',
  );
});

test('the prompt form names the full index and the source folder, one line per feature', () => {
  const entries = features.split('\n').filter((line) => line.startsWith('- '));
  const lines = featureLines(features);
  assert.equal(
    lines.length,
    entries.length,
    'every "- " line needs the form "- Name: what. Use: how. Detail: where."',
  );
  const block = featureIndex();
  assert.ok(block.includes(FEATURES_FILE));
  assert.ok(block.includes(CLAWSTRUM_ROOT));
  assert.ok(fs.existsSync(`${CLAWSTRUM_ROOT}/package.json`));
  assert.ok(!/[\u2013\u2014]/.test(features), 'no em or en dashes');
  // Every lead and subagent prompt carries this block, so it stays small.
  assert.ok(Buffer.byteLength(block) < 4500, `feature block is ${Buffer.byteLength(block)} bytes`);
  assert.equal(featureIndex('/nonexistent/FEATURES.md'), '');
});

test('a lead context carries the feature index once, before the skill list', (t) => {
  const f = fixture(t);
  const context = buildContext(
    f.store,
    f.session,
    f.config.accounts[0]!,
    [],
    4000,
    100000,
    f.config.research,
  );
  const block = featureIndex();
  assert.equal(context.instructions.split(block).length - 1, 1);
  assert.ok(
    context.instructions.indexOf(block) < context.instructions.indexOf('Skills available:'),
  );
});
