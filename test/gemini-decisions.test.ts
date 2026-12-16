import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixture } from './helpers.js';
import { decisionsSchema, decisionKeyEnv, decisionUsdPerMillion } from '../src/decisions/config.js';
import {
  DecisionService,
  canonical,
  decisionEnvironment,
  type DecisionInput,
} from '../src/decisions/client.js';
import { decisionProfile } from '../src/decisions/profile.js';
import { geminiForbiddenEnv } from '../src/gemini-acp.js';
import { accountEnvironment } from '../src/providers.js';
import type { Account } from '../src/config.js';

const model = 'gemini-decision-2';
const env = { GEMINI_DECISIONS_API_KEY: 'private-gemini-key', GEMINI_API_KEY: 'agy-only' };
const state = { task: 'Plot the loss curve', b_context: ['one', 'two'] };
const input: DecisionInput = {
  feature: 'test',
  version: '1',
  scope: 'channel:one',
  state,
  questions: {
    yes: { type: 'noul', instructions: 'Is `task` about plotting?' },
    pick: {
      type: 'choice',
      instructions: 'Which skill fits `task`?',
      criteria: {
        none: 'No skill fits.',
        s0: {
          skill: 'plotting',
          what: 'Make figures.',
          not_for: 'Tables.',
          examples: ['plot loss', 'draw a "heatmap"'],
        },
      },
    },
    rate: { type: 'score', instructions: 'How clear is `task`?', criteria: ['low', 'mid', 'high'] },
  },
};
const answers = {
  yes: { type: 'noul', noul: 0.97, confidence: 0.97 },
  pick: {
    type: 'choice',
    choice: 's0',
    confidence: 0.9,
    probabilities: { none: 0.1, s0: 0.9 },
  },
  rate: {
    type: 'score',
    score: 1.8,
    confidence: 0.82,
    legend: { '0': 'low', '1': 'mid', '2': 'high' },
    probabilities: { '0': 0.02, '1': 0.16, '2': 0.82 },
  },
};
function reply(body: unknown) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
}
const usage = {
  input_tokens_by_modality: [{ modality: 'text', tokens: 152 }],
  total_input_tokens: 152,
  total_output_tokens: 0,
  total_tokens: 152,
};

test('gemini-decision model selects the Gemini key name and price; Jev defaults are unchanged', () => {
  const jev = decisionsSchema.parse({});
  assert.equal(decisionKeyEnv(jev), 'JEV_API_KEY');
  assert.equal(decisionUsdPerMillion(jev), 0.042);
  const gemini = decisionsSchema.parse({ model });
  assert.equal(decisionKeyEnv(gemini), 'GEMINI_DECISIONS_API_KEY');
  assert.equal(decisionUsdPerMillion(gemini), 0.1);
  assert.equal(decisionUsdPerMillion({ ...gemini, inputUsdPerMillion: 0.5 }), 0.5);
  assert.equal(decisionKeyEnv({ ...gemini, apiKeyEnv: 'OTHER' }), 'OTHER');
  for (const bad of ['gemini-decision', 'gemini-2.5-pro', 'jev-latest'])
    assert.equal(decisionsSchema.safeParse({ model: bad }).success, false, bad);
  // MCP gets only the decisions key, never GEMINI_API_KEY (which agy must not see either).
  assert.deepEqual(decisionEnvironment(gemini, env), {
    GEMINI_DECISIONS_API_KEY: 'private-gemini-key',
  });
  assert.deepEqual(decisionEnvironment(gemini, { GEMINI_API_KEY: 'agy-only' }), {});
});

test('the Gemini decisions key never reaches the agy process environment', () => {
  assert.ok(geminiForbiddenEnv.includes('GEMINI_DECISIONS_API_KEY'));
  const account: Account = { id: 'g', provider: 'gemini', home: '/h/g' };
  const out = accountEnvironment(account, [account], { PATH: '/bin', ...env });
  assert.equal(out.GEMINI_DECISIONS_API_KEY, undefined);
  assert.equal(out.GEMINI_API_KEY, undefined);
});

test('Gemini request: URL, key header, text input and flattened choice criteria', async (t) => {
  const f = fixture(t);
  let seen: { url: unknown; headers: Headers; body: any } | undefined;
  const transport: typeof fetch = async (url, options) => {
    seen = {
      url,
      headers: new Headers(options?.headers),
      body: JSON.parse(String(options?.body)),
    };
    assert.equal(options?.redirect, 'error');
    return reply({ answers, usage });
  };
  const service = new DecisionService(f.store, decisionsSchema.parse({ model }), transport, env);
  const result = await service.decide(input);
  assert.equal(result.status, 'decision');
  assert.equal(seen!.url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(seen!.headers.get('x-goog-api-key'), 'private-gemini-key');
  assert.equal(seen!.headers.get('authorization'), null);
  assert.equal(seen!.headers.get('content-type'), 'application/json');
  const body = seen!.body;
  assert.deepEqual(Object.keys(body).sort(), ['input', 'model', 'questions']);
  assert.equal(body.model, model);
  assert.equal(body.input, canonical(state));
  assert.deepEqual(body.questions.yes, input.questions.yes);
  assert.deepEqual(body.questions.rate, input.questions.rate);
  assert.equal(body.questions.pick.criteria.none, 'No skill fits.');
  assert.equal(
    body.questions.pick.criteria.s0,
    'Skill: plotting\nMake figures.\nNot for: Tables.\nExamples: "plot loss"; "draw a \\"heatmap\\""',
  );
  // A string state is sent as is, not JSON-quoted.
  await service.decide({ ...input, state: 'plain text' });
  assert.equal(seen!.body.input, 'plain text');
});

test('Gemini answers of all three types, usage mapping, missing model and cache', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    return reply({ answers, usage });
  };
  const make = () => new DecisionService(f.store, decisionsSchema.parse({ model }), transport, env);
  const result = await make().decide(input);
  assert.ok(result.status === 'decision');
  assert.equal(result.response.model, model);
  // Output keeps the existing Answer shape: noul has no confidence, score has no legend.
  assert.deepEqual(result.response.answers.yes, { type: 'noul', noul: 0.97 });
  assert.deepEqual(result.response.answers.pick, answers.pick);
  assert.deepEqual(result.response.answers.rate, {
    type: 'score',
    score: 1.8,
    confidence: 0.82,
    probabilities: answers.rate.probabilities,
  });
  assert.deepEqual(result.response.usage, { input_tokens: 152, output_tokens: 0 });
  const again = await make().decide(input);
  assert.ok(again.status === 'decision' && again.cached);
  assert.equal(calls, 1);
  const [cached, first] = decisionProfile(f.store).records;
  assert.equal(first!.requestedModel, model);
  assert.equal(first!.resolvedModel, model);
  assert.equal(first!.reportedInputTokens, 152);
  assert.equal(first!.reportedOutputTokens, 0);
  assert.equal(first!.usageUnknownAttempts, 0);
  assert.ok(Math.abs(first!.estimatedUsd - (152 * 0.1) / 1e6) < 1e-12);
  assert.equal(cached!.cached, true);
  for (const row of decisionProfile(f.store).records)
    if (row.artifact)
      assert.doesNotMatch(fs.readFileSync(row.artifact, 'utf8'), /private-gemini-key/);
});

test('Gemini block_reason, missing answers and missing usage are handled', async (t) => {
  const f = fixture(t);
  let body: unknown;
  const transport: typeof fetch = async () => reply(body);
  const service = new DecisionService(f.store, decisionsSchema.parse({ model }), transport, env);
  body = { answers: {}, usage, prompt_feedback: { block_reason: 'safety' } };
  const blocked = await service.decide(input);
  assert.equal(blocked.status === 'unavailable' && blocked.reason, 'blocked');
  // Tokens of a blocked request are still counted against the budget.
  assert.equal(decisionProfile(f.store).records[0]!.reportedInputTokens, 152);
  body = { answers: { yes: answers.yes }, usage };
  const partial = await service.decide({ ...input, scope: 'two' });
  assert.equal(partial.status === 'unavailable' && partial.reason, 'invalid_response');
  body = { answers: { ...answers, pick: { ...answers.pick, choice: 'unknown' } } };
  const wrong = await service.decide({ ...input, scope: 'three' });
  assert.equal(wrong.status === 'unavailable' && wrong.reason, 'invalid_response');
  // No usage: the reservation stays and the attempt counts as unknown usage.
  assert.equal(decisionProfile(f.store).records[0]!.usageUnknownAttempts, 1);
});
