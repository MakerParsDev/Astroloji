import { describe, expect, it, vi } from 'vitest';

import { buildLlmCacheKey } from '@/llm/cache';
import { enhanceDailyUploadsWithLlm } from '@/llm/dailyContentEnhancer';
import { DAILY_CONTENT_PROMPT_VERSION } from '@/llm/dailyContentGenerator';
import { LlmProviderError, type LlmGenerateResult, type LlmProvider } from '@/llm/provider';
import { SIGNS, type DailyContentDocument, type DailySignContent, type Sign } from '@/types';
import type { ContentSeedUpload } from '@/utils/contentSeed';

const validPayload: DailySignContent = {
  short: 'A bold, focused day.',
  full: 'Today favors decisive action. Trust your instincts and follow through on what you started.',
  love: 'Open, honest conversation strengthens a close bond.',
  career: 'A well-timed idea gets noticed.',
  money: 'A small, considered purchase pays off.',
  health: 'Short bursts of movement lift your energy.',
  lucky_number: 7,
  lucky_color: 'crimson',
  energy: 72,
  love_score: 65,
  career_score: 80,
  money_score: 58,
  health_score: 70,
  daily_tip: 'Pick one thing and finish it before starting the next.'
};

const deterministicFallback: DailySignContent = {
  short: 'fallback short',
  full: 'fallback full',
  love: 'fallback love',
  career: 'fallback career',
  money: 'fallback money',
  health: 'fallback health',
  lucky_number: 3,
  lucky_color: 'blue',
  energy: 50,
  love_score: 50,
  career_score: 50,
  money_score: 50,
  health_score: 50,
  daily_tip: 'fallback tip'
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

function createFakeKv() {
  const store = new Map<string, string>();
  const puts: Array<{ key: string; value: string }> = [];
  return {
    namespace: {
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async put(key: string, value: string) {
        store.set(key, value);
        puts.push({ key, value });
      },
      async delete(key: string) {
        store.delete(key);
      }
    } as unknown as KVNamespace,
    puts
  };
}

function createFakeR2(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  const puts: Array<{ key: string; value: string }> = [];
  return {
    bucket: {
      async get(key: string) {
        const value = store.get(key);
        if (value === undefined) return null;
        return { async text() { return value; } } as unknown as R2ObjectBody;
      },
      async put(key: string, value: string) {
        store.set(key, value);
        puts.push({ key, value });
      }
    } as unknown as R2Bucket,
    puts
  };
}

function makeDocument(overrides: Partial<DailyContentDocument> = {}): DailyContentDocument {
  const signs = Object.fromEntries(
    SIGNS.map((sign) => [sign, { ...deterministicFallback }])
  ) as Record<Sign, DailySignContent>;

  return {
    date: '2026-08-10',
    language: 'en',
    source_signals: ['deterministic'],
    signs,
    ...overrides
  };
}

function makeDailyUpload(document: DailyContentDocument = makeDocument()): ContentSeedUpload {
  return {
    key: 'content/daily/2026-08-10/en.json',
    payload: document
  };
}

describe('enhanceDailyUploadsWithLlm', () => {
  it('returns the uploads unchanged when no providers are configured', async () => {
    const upload = makeDailyUpload();
    const kv = createFakeKv();
    const r2 = createFakeR2();

    const result = await enhanceDailyUploadsWithLlm({ CACHE: kv.namespace, CONTENT: r2.bucket }, [], [upload]);

    expect(result).toEqual([upload]);
    expect(kv.puts).toEqual([]);
    expect(r2.puts).toEqual([]);
  });

  it('leaves non-daily uploads untouched', async () => {
    const provider = providerReturning(JSON.stringify(validPayload));
    const kv = createFakeKv();
    const r2 = createFakeR2();
    const upload: ContentSeedUpload = {
      key: 'content/weekly/2026-W33/en.json',
      payload: { week: '2026-W33', language: 'en', signs: {} }
    };

    const result = await enhanceDailyUploadsWithLlm({ CACHE: kv.namespace, CONTENT: r2.bucket }, [provider], [upload]);

    expect(result).toEqual([upload]);
    expect(result[0]).toBe(upload);
    expect(provider.generate).not.toHaveBeenCalled();
    expect(kv.puts).toEqual([]);
    expect(r2.puts).toEqual([]);
  });

  it('sets every sign from valid LLM output and adds llm once to source_signals', async () => {
    const provider = providerReturning(JSON.stringify(validPayload));
    const kv = createFakeKv();
    const r2 = createFakeR2();
    const upload = makeDailyUpload();

    const result = await enhanceDailyUploadsWithLlm({ CACHE: kv.namespace, CONTENT: r2.bucket }, [provider], [upload]);

    const enhanced = result[0];
    if (!enhanced) throw new Error('Expected an enhanced upload');

    const payload = enhanced.payload as DailyContentDocument;
    for (const sign of SIGNS) {
      expect(payload.signs[sign]).toEqual(validPayload);
    }

    expect(payload.source_signals).toEqual(['deterministic', 'llm']);
    expect(payload.source_signals?.filter((signal) => signal === 'llm')).toHaveLength(1);
    expect(provider.generate).toHaveBeenCalledTimes(SIGNS.length);
    expect(kv.puts).toHaveLength(SIGNS.length);
    expect(r2.puts).toHaveLength(SIGNS.length);
  });

  it('keeps deterministic fallbacks and caches nothing when every provider fails', async () => {
    const provider = failingProvider();
    const kv = createFakeKv();
    const r2 = createFakeR2();
    const document = makeDocument();
    const upload = makeDailyUpload(document);

    const result = await enhanceDailyUploadsWithLlm({ CACHE: kv.namespace, CONTENT: r2.bucket }, [provider], [upload]);

    const enhanced = result[0];
    if (!enhanced) throw new Error('Expected an enhanced upload');

    const payload = enhanced.payload as DailyContentDocument;
    for (const sign of SIGNS) {
      expect(payload.signs[sign]).toEqual(deterministicFallback);
    }

    expect(payload.source_signals).toEqual(['deterministic']);
    expect(provider.generate).toHaveBeenCalledTimes(SIGNS.length);
    expect(kv.puts).toEqual([]);
    expect(r2.puts).toEqual([]);
  });

  it('serves the second call from the cache without generating again', async () => {
    const kv = createFakeKv();
    const r2 = createFakeR2();
    const env = { CACHE: kv.namespace, CONTENT: r2.bucket };
    const upload = makeDailyUpload();
    const firstProvider = providerReturning(JSON.stringify(validPayload));

    const first = await enhanceDailyUploadsWithLlm(env, [firstProvider], [upload]);
    expect(firstProvider.generate).toHaveBeenCalledTimes(SIGNS.length);

    const secondProvider = providerReturning(JSON.stringify({ ...validPayload, short: 'different cached value' }));
    const second = await enhanceDailyUploadsWithLlm(env, [secondProvider], [upload]);

    expect(second).toEqual(first);
    expect(secondProvider.generate).not.toHaveBeenCalled();
    expect(kv.puts).toHaveLength(SIGNS.length);
    expect(r2.puts).toHaveLength(SIGNS.length);
  });

  it('regenerates and overwrites a corrupt cache entry', async () => {
    const kv = createFakeKv();
    const r2 = createFakeR2();
    const env = { CACHE: kv.namespace, CONTENT: r2.bucket };
    const upload = makeDailyUpload();
    const document = upload.payload as DailyContentDocument;

    for (const sign of SIGNS) {
      const key = await buildLlmCacheKey({
        promptVersion: DAILY_CONTENT_PROMPT_VERSION,
        taskType: 'daily_content',
        chartFingerprint: sign,
        date: document.date,
        language: document.language
      });
      await kv.namespace.put(key, '{corrupt json');
    }
    kv.puts.length = 0;

    const provider = providerReturning(JSON.stringify(validPayload));
    const result = await enhanceDailyUploadsWithLlm(env, [provider], [upload]);

    const enhanced = result[0];
    if (!enhanced) throw new Error('Expected an enhanced upload');

    const payload = enhanced.payload as DailyContentDocument;
    for (const sign of SIGNS) {
      expect(payload.signs[sign]).toEqual(validPayload);
    }

    expect(provider.generate).toHaveBeenCalledTimes(SIGNS.length);
    expect(kv.puts).toHaveLength(SIGNS.length);
    for (const put of kv.puts) {
      expect(JSON.parse(put.value)).toEqual(validPayload);
    }
  });
});
