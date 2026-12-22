import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getDecryptedBirthData } = vi.hoisted(() => ({
  getDecryptedBirthData: vi.fn()
}));

vi.mock('@/workers/birthData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/workers/birthData')>();
  return { ...actual, getDecryptedBirthData };
});

import { createApp } from '@/index';
import { DAILY_LLM_TOKEN_LIMIT } from '@/llm/budget';
import { buildChartFingerprint } from '@/services/chartReadingSummary';
import type { Env } from '@/types';
import { signAppJwt } from '@/utils/jwt';
import { authEntitlementStatement, createRateLimiterNamespace, createTestEnv } from '../helpers/env';

const NOW = new Date('2026-08-10T15:30:45.000Z');
const SECONDS_UNTIL_NEXT_UTC_MIDNIGHT = 30_555;
const BUDGET_KEY = 'llm-budget:2026-08-10:user-1';

const VALID_BIRTH_DATA = {
  plaintext: { timestamp: '1990-01-15T12:00:00.000Z', latitude: 41, longitude: 29, tzid: 'Europe/Istanbul' },
  timeCertainty: 'exact' as const
};

interface CreditLedgerRow {
  id?: string;
  user_id: string;
  delta: number;
}

function createDb(seed: { ledger?: CreditLedgerRow[] } = {}) {
  const ledger = [...(seed.ledger ?? [])];

  const db = {
    prepare(sql: string) {
      const entitlement = authEntitlementStatement(sql);
      if (entitlement) return entitlement;
      const normalized = sql.replace(/\s+/g, ' ').trim();
      const statement = {
        bindings: [] as unknown[],
        bind(...bindings: unknown[]) {
          statement.bindings = bindings;
          return statement;
        },
        async first() {
          if (normalized.startsWith('SELECT COALESCE(SUM(delta)')) {
            const userId = statement.bindings[0] as string;
            const balance = ledger.filter((row) => row.user_id === userId).reduce((sum, row) => sum + row.delta, 0);
            return { balance };
          }
          if (normalized.startsWith('SELECT 1 AS charged FROM credit_ledger')) {
            const [id, userId] = statement.bindings as [string, string];
            return ledger.some((row) => row.id === id && row.user_id === userId) ? { charged: 1 } : null;
          }
          return null;
        },
        async run() {
          if (normalized.startsWith('INSERT INTO credit_ledger') && normalized.includes("'spend'")) {
            const [, userId, delta, , , balanceUserId, amount] = statement.bindings as [
              string,
              string,
              number,
              string,
              string,
              string,
              number
            ];
            const balance = ledger.filter((row) => row.user_id === balanceUserId).reduce((sum, row) => sum + row.delta, 0);
            if (balance < amount) {
              return { success: true, meta: { changes: 0 } };
            }
            ledger.push({ id: statement.bindings[0] as string, user_id: userId, delta });
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        }
      };
      return statement;
    },
    async batch() {
      return [];
    }
  } as unknown as D1Database;

  return { db, ledger };
}

function createContentBucket(seed: Record<string, string> = {}) {
  const stored = new Map(Object.entries(seed));
  return {
    async get(key: string) {
      const text = stored.get(key);
      if (text === undefined) return null;
      return {
        text: async () => text,
        customMetadata: {}
      } as unknown as R2ObjectBody;
    },
    async put(key: string, value: string) {
      stored.set(key, value);
      return { key } as R2Object;
    }
  } as unknown as R2Bucket;
}

function createFakeAi(run: ReturnType<typeof vi.fn>): Env['AI'] {
  return { run } as unknown as Env['AI'];
}

describe('daily LLM limit HTTP responses', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    getDecryptedBirthData.mockReset();
    getDecryptedBirthData.mockResolvedValue(VALID_BIRTH_DATA);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function chatRequest(env: ReturnType<typeof createTestEnv>) {
    const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: true });
    return createApp().request(
      '/api/v1/chat/message',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'What does my chart say?', language: 'en' })
      },
      env
    );
  }

  async function readingRequest(env: ReturnType<typeof createTestEnv>) {
    const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
    return createApp().request(
      '/api/v1/reading/deep',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ language: 'en' })
      },
      env
    );
  }

  it('returns 429 DAILY_LIMIT_REACHED with a UTC midnight retry-after for chat without calling AI or deducting credits', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 20 }] });
    const run = vi.fn();
    const env = createTestEnv({ DB: db, AI: createFakeAi(run), CONTENT: createContentBucket() });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await chatRequest(env);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(String(SECONDS_UNTIL_NEXT_UTC_MIDNIGHT));
    await expect(response.json()).resolves.toEqual({
      error: { code: 'DAILY_LIMIT_REACHED', message: expect.any(String) }
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 20 }]);
  });

  it('keeps chat provider failures as 503 CHAT_UNAVAILABLE without deducting credits', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 20 }] });
    const run = vi.fn(async () => {
      throw new Error('provider down');
    });
    const env = createTestEnv({ DB: db, AI: createFakeAi(run), CONTENT: createContentBucket() });

    const response = await chatRequest(env);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'CHAT_UNAVAILABLE', message: expect.any(String) }
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 20 }]);
  });

  it('keeps the short-term chat rate limit as 429 RATE_LIMITED', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 20 }] });
    const run = vi.fn();
    const env = createTestEnv({
      DB: db,
      AI: createFakeAi(run),
      CONTENT: createContentBucket(),
      RATE_LIMITER: createRateLimiterNamespace(async () => ({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 120
      }))
    });

    const response = await chatRequest(env);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('120');
    await expect(response.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: expect.any(String) }
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 20 }]);
  });

  it('returns 429 DAILY_LIMIT_REACHED with a UTC midnight retry-after for deep readings without calling AI or deducting credits', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 40 }] });
    const run = vi.fn();
    const env = createTestEnv({ DB: db, AI: createFakeAi(run), CONTENT: createContentBucket() });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await readingRequest(env);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(String(SECONDS_UNTIL_NEXT_UTC_MIDNIGHT));
    await expect(response.json()).resolves.toEqual({
      error: { code: 'DAILY_LIMIT_REACHED', message: expect.any(String) }
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 40 }]);
  });

  it('still serves a stored deep reading when the daily limit is exhausted', async () => {
    const fingerprint = await buildChartFingerprint(
      VALID_BIRTH_DATA.plaintext.timestamp,
      VALID_BIRTH_DATA.plaintext.latitude,
      VALID_BIRTH_DATA.plaintext.longitude
    );
    const storageKey = `deep-reading/user-1/${fingerprint}.txt`;
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 40 }] });
    const run = vi.fn();
    const env = createTestEnv({
      DB: db,
      AI: createFakeAi(run),
      CONTENT: createContentBucket({ [storageKey]: 'A previously stored deep reading.' })
    });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await readingRequest(env);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      text: 'A previously stored deep reading.',
      cached: true,
      credits_spent: 0
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 40 }]);
  });

  it('keeps deep-reading provider failures as 503 DEEP_READING_UNAVAILABLE without deducting credits', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 40 }] });
    const run = vi.fn(async () => {
      throw new Error('provider down');
    });
    const env = createTestEnv({ DB: db, AI: createFakeAi(run), CONTENT: createContentBucket() });

    const response = await readingRequest(env);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: { code: 'DEEP_READING_UNAVAILABLE', message: expect.any(String) }
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 40 }]);
  });

  it('keeps the short-term deep-reading rate limit as 429 RATE_LIMITED', async () => {
    const { db, ledger } = createDb({ ledger: [{ id: 'seed', user_id: 'user-1', delta: 40 }] });
    const run = vi.fn();
    const env = createTestEnv({
      DB: db,
      AI: createFakeAi(run),
      CONTENT: createContentBucket(),
      RATE_LIMITER: createRateLimiterNamespace(async () => ({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 240
      }))
    });

    const response = await readingRequest(env);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('240');
    await expect(response.json()).resolves.toEqual({
      error: { code: 'RATE_LIMITED', message: expect.any(String) }
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: 'user-1', delta: 40 }]);
  });
});
