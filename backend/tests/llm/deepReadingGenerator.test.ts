import { describe, expect, it, vi } from 'vitest';

import { DAILY_LLM_TOKEN_LIMIT } from '@/llm/budget';
import { buildDeepReadingPrompt, generateDeepReading, type DeepReadingChartSummary } from '@/llm/deepReadingGenerator';
import { LlmProviderError, type LlmGenerateResult, type LlmProvider } from '@/llm/provider';

import { createBrokenBudgetContext, createBudgetTestEnv } from '../helpers/llmBudget';

const chart: DeepReadingChartSummary = {
  sunSign: 'leo',
  sunDegree: 12.3,
  moonSign: 'cancer',
  moonDegree: 4.5,
  ascendantSign: 'libra',
  ascendantDegree: 20.1,
  venusSign: 'virgo',
  venusDegree: 1.2,
  marsSign: 'aries',
  marsDegree: 27.8
};

function providerReturning(text: string): LlmProvider {
  return {
    id: 'stub',
    generate: vi.fn(
      async (): Promise<LlmGenerateResult> => ({
        providerId: 'stub',
        text,
        usage: { inputTokens: 10, outputTokens: 5 }
      })
    )
  };
}

function failingProvider(): LlmProvider {
  return {
    id: 'stub',
    generate: vi.fn(async () => {
      throw new LlmProviderError('stub', 'REQUEST_FAILED', true, 'stub failed');
    })
  };
}

describe('buildDeepReadingPrompt', () => {
  it('targets the deep_reading task and includes the chart placements', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'en' });

    expect(request.taskType).toBe('deep_reading');
    expect(request.messages[1]?.content).toContain('leo');
    expect(request.messages[1]?.content).toContain('cancer');
    expect(request.messages[1]?.content).toContain('libra');
  });

  it('writes the Turkish prompt in Turkish for tr requests', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'tr' });

    expect(request.messages[0]?.content).toMatch(/astroloji/i);
    expect(request.messages[1]?.content).toMatch(/Yükselen/);
  });

  it('writes the Spanish prompt in Spanish for es requests', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'es' });

    expect(request.messages[0]?.content).toMatch(/astrología/i);
    expect(request.messages[1]?.content).toMatch(/Ascendente/);
  });

  it('writes the Portuguese prompt in Portuguese for pt requests', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'pt' });

    expect(request.messages[0]?.content).toMatch(/astrologia/i);
    expect(request.messages[1]?.content).toMatch(/Ascendente/);
  });

  it('writes the German prompt in German for de requests', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'de' });

    expect(request.messages[0]?.content).toMatch(/Astrologie/i);
    expect(request.messages[1]?.content).toMatch(/Aszendent/);
  });

  it('writes the French prompt in French for fr requests', () => {
    const request = buildDeepReadingPrompt({ chart, language: 'fr' });

    expect(request.messages[0]?.content).toMatch(/astrologie/i);
    expect(request.messages[1]?.content).toMatch(/Ascendant/);
  });

  it('tells the model to skip the rising sign section when it is unavailable', () => {
    const request = buildDeepReadingPrompt({
      chart: { ...chart, ascendantSign: null, ascendantDegree: null },
      language: 'en'
    });

    expect(request.messages[1]?.content).toMatch(/not available because the birth time is unknown/);
  });
});

describe('generateDeepReading', () => {
  const longEnoughText = 'A '.repeat(150);

  it('returns the trimmed model text on success', async () => {
    const provider = providerReturning(`  ${longEnoughText}  `);

    const result = await generateDeepReading([provider], { chart, language: 'en' });

    expect(result.text).toBe(longEnoughText.trim());
    expect(result.attempts).toEqual([]);
    expect(result.budgetExceeded).toBe(false);
  });

  it('rejects a suspiciously short response instead of serving a low-quality reading', async () => {
    const provider = providerReturning('too short');

    const result = await generateDeepReading([provider], { chart, language: 'en' });

    expect(result.text).toBeNull();
    expect(result.attempts).toEqual([{ providerId: 'stub', error: 'Model response was too short.' }]);
    expect(result.budgetExceeded).toBe(false);
  });

  it('returns null with the router attempts when every provider fails', async () => {
    const provider = failingProvider();

    const result = await generateDeepReading([provider], { chart, language: 'en' });

    expect(result.text).toBeNull();
    expect(result.attempts).toEqual([{ providerId: 'stub', error: 'stub failed' }]);
    expect(result.budgetExceeded).toBe(false);
  });
});

describe('generateDeepReading budget', () => {
  const longEnoughText = 'A '.repeat(150);

  it('adds usage to the user budget after a successful generation', async () => {
    const { context, recordedTokens } = await createBudgetTestEnv();
    const provider = providerReturning(longEnoughText);

    const result = await generateDeepReading([provider], { chart, language: 'en' }, context);

    expect(result.text).toBe(longEnoughText.trim());
    expect(await recordedTokens()).toBe('15');
  });

  it('skips the provider once the daily budget is exhausted', async () => {
    const { context } = await createBudgetTestEnv({ usedTokens: DAILY_LLM_TOKEN_LIMIT });
    const provider = providerReturning(longEnoughText);

    const result = await generateDeepReading([provider], { chart, language: 'en' }, context);

    expect(result).toEqual({ text: null, attempts: [], budgetExceeded: true });
    expect(provider.generate).not.toHaveBeenCalled();
  });

  it('serves content when budget reads throw (fail open)', async () => {
    const provider = providerReturning(longEnoughText);

    const result = await generateDeepReading([provider], { chart, language: 'en' }, createBrokenBudgetContext());

    expect(result.text).toBe(longEnoughText.trim());
  });

  it('still returns content when usage recording fails after success', async () => {
    let reads = 0;
    const cache = {
      async get() {
        reads += 1;
        // First read is the budget check; allow it.
        if (reads === 1) return '0';
        throw new Error('kv unavailable');
      },
      async put() {
        throw new Error('kv unavailable');
      }
    } as unknown as KVNamespace;
    const provider = providerReturning(longEnoughText);

    const result = await generateDeepReading([provider], { chart, language: 'en' }, {
      env: { CACHE: cache },
      userId: 'user-1',
      dateKey: '2026-08-10'
    });

    expect(result.text).toBe(longEnoughText.trim());
  });
});
