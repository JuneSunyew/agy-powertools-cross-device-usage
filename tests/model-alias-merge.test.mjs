import test from 'node:test';
import assert from 'node:assert/strict';
import { modelIdentity, modelDisplayName } from '../lib/dashboard.mjs';
import { estimateCost, canonicalRateModel } from '../lib/pricing.mjs';
import { shortModelName } from '../lib/context.mjs';
import { shortSubagentModel } from '../lib/subagents.mjs';

test('legacy "Gemini 4 X" labels and official "Gemini X" labels share one model id', () => {
  for (const name of ['Neon', 'Carbon', 'Argon', 'Hydrogen', 'Helium']) {
    const id = `gemini-${name.toLowerCase()}`;
    assert.equal(modelIdentity(`Gemini ${name} (High)`).id, id);
    assert.equal(modelIdentity(`Gemini 4 ${name} (High)`).id, id);
    assert.equal(modelIdentity(id).id, id);
    assert.equal(modelIdentity(`gemini-4-${name.toLowerCase()}`).id, id);
    assert.equal(shortModelName(`Gemini ${name} (High)`), name);
    assert.equal(shortModelName(`Gemini 4 ${name} (High)`), name);
    assert.equal(shortSubagentModel(`Gemini ${name} (High)`), name);
  }
  assert.equal(modelIdentity('Gemini Neon (XHigh)').effort, 'xhigh');
  assert.equal(modelIdentity('Claude Sonnet 4.5 (Thinking)').id, 'claude-sonnet-4-5');
});

test('model ids display with the official picker names', () => {
  assert.equal(modelDisplayName('gemini-neon'), 'Gemini Neon');
  assert.equal(modelDisplayName('gemini-hydrogen'), 'Gemini Hydrogen');
  assert.equal(modelDisplayName('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(modelDisplayName('claude-sonnet-5-5'), 'Claude Sonnet 5.5');
  assert.equal(modelDisplayName('claude-sonnet-4-5'), 'Claude Sonnet 4.5');
  assert.equal(modelDisplayName('gemini-3-pro'), 'gemini-3-pro');
  assert.equal(modelDisplayName(''), '');
});

test('rates resolve for both legacy and official model names regardless of how the rate is keyed', () => {
  const usage = { inputTokens: 1e6, cacheReadTokens: 0, outputTokens: 0 };
  for (const rateKey of ['gemini-neon', 'gemini-4-neon']) {
    const rates = [{ model: rateKey, input: 3, cache: 0.15, output: 15 }];
    for (const label of ['Gemini Neon (High)', 'Gemini 4 Neon (High)']) {
      assert.equal(estimateCost({ model: label, ...usage }, rates), 3, `${label} with rate ${rateKey}`);
    }
  }
  assert.equal(canonicalRateModel('gemini-4-hydrogen'), 'gemini-hydrogen');
  assert.equal(canonicalRateModel('gemini-hydrogen'), 'gemini-hydrogen');
  assert.equal(canonicalRateModel('gemini-3-pro'), 'gemini-3-pro');
});
