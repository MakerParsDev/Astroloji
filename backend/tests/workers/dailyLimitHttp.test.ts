import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getDecryptedBirthData } = vi.hoisted(() => ({ getDecryptedBirthData: vi.fn() }));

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
const USER_ID = 'user-1';
const VALID_BIRTH_DATA = {
  plaintext: { timestamp: '1990-01-15T12:00:00.000Z', latitude: 41, longitude: 29, tzid: 'Europe/Istanbul' },
  timeCertainty: 'exact' as const
};

type LedgerEntry = { id?: string; user_id: string; delta: number };

function createLedgerDb(initial: LedgerEntry[] = []) {
  const ledger = initial.map((entry) => ({ ...entry }));
  const balanceOf = (userId: unknown) =>
    ledger.reduce((sum, entry) => (entry.user_id === userId ? sum + entry.delta : sum), 0);

  const prepare = (sql: string) => {
    const entitlement = authEntitlementStatement(sql);
    if (entitlement) return entitlement;
    const query = sql.replace(/\s+/g, ' ').trim();
    const args: unknown[] = [];
    const statement = {
      bind(...bindings: unknown[]) {
        args.splice(0, args.length, ...bindings);
        return statement;
      },
      async first() {
        if (query.startsWith('SELECT COALESCE(SUM(delta)')) {
          return { balance: balanceOf(args[0]) };
        }
        if (query.startsWith('SELECT 1 AS charged FROM credit_ledger')) {
          const found = ledger.some((entry) => entry.id === args[0] && entry.user_id === args[1]);
          return found ? { charged: 1 } : null;
        }
        return null;
      },
      async run() {
        if (query.startsWith('INSERT INTO credit_ledger') && query.includes("'spend'")) {
          const [id, userId, delta] = args as [string, string, number];
          if (balanceOf(args[5]) < Number(args[6])) {
            return { success: true, meta: { changes: 0 } };
          }
          ledger.push({ id, user_id: userId, delta });
          return { success: true, meta: { changes: 1 } };
        }
        return { success: true, meta: { changes: 0 } };
      }
    };
    return statement;
  };

  return {
    db: { prepare, batch: async () => [] } as unknown as D1Database,
    ledger
  };
}

function createContentBucket(files: Record<string, string> = {}) {
  const stored = new Map(Object.entries(files));
  return {
    async get(key: string) {
      const value = stored.get(key);
      return value === undefined
        ? null
        : ({ text: async () => value, customMetadata: {} } as unknown as R2ObjectBody);
    },
    async put(key: string, value: string) {
      stored.set(key, value);
      return { key, customMetadata: {} } as unknown as R2Object;
    }
  } as unknown as R2Bucket;
}

function makeEnv(options: {
  ledger?: LedgerEntry[];
  run?: ReturnType<typeof vi.fn>;
  files?: Record<string, string>;
  rateLimiter?: Env['RATE_LIMITER'];
}) {
  const { db, ledger } = createLedgerDb(options.ledger);
  const env = createTestEnv({
    DB: db,
    AI: { run: options.run ?? vi.fn() } as unknown as Env['AI'],
    CONTENT: createContentBucket(options.files),
    ...(options.rateLimiter ? { RATE_LIMITER: options.rateLimiter } : {})
  });
  return { env, ledger };
}

async function postAs(env: Env, path: string, payload: unknown, isPremium: boolean) {
  const jwt = await signAppJwt(env, { userId: USER_ID, isPremium });
  return createApp().request(
    path,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    },
    env
  );
}

const sendChat = (env: Env) =>
  postAs(env, '/api/v1/chat/message', { message: 'What does my chart say?', language: 'en' }, true);

const sendReading = (env: Env) => postAs(env, '/api/v1/reading/deep', { language: 'en' }, false);

async function expectDailyLimit(response: Response, run: ReturnType<typeof vi.fn>) {
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe(String(SECONDS_UNTIL_NEXT_UTC_MIDNIGHT));
  await expect(response.json()).resolves.toEqual({
    error: { code: 'DAILY_LIMIT_REACHED', message: expect.any(String) }
  });
  expect(run).not.toHaveBeenCalled();
}

async function expectRateLimited(response: Response, retryAfter: number, run: ReturnType<typeof vi.fn>) {
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe(String(retryAfter));
  await expect(response.json()).resolves.toEqual({
    error: { code: 'RATE_LIMITED', message: expect.any(String) }
  });
  expect(run).not.toHaveBeenCalled();
}

async function expectUnavailable(response: Response, code: string, run: ReturnType<typeof vi.fn>) {
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({
    error: { code, message: expect.any(String) }
  });
  expect(run).toHaveBeenCalledTimes(1);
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

  it('returns 429 DAILY_LIMIT_REACHED with a UTC midnight retry-after for chat without calling AI or deducting credits', async () => {
    const run = vi.fn();
    const { env, ledger } = makeEnv({ ledger: [{ id: 'seed', user_id: USER_ID, delta: 20 }], run });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await sendChat(env);

    await expectDailyLimit(response, run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 20 }]);
  });

  it('keeps chat provider failures as 503 CHAT_UNAVAILABLE without deducting credits', async () => {
    const run = vi.fn(async () => {
      throw new Error('provider down');
    });
    const { env, ledger } = makeEnv({ ledger: [{ id: 'seed', user_id: USER_ID, delta: 20 }], run });

    const response = await sendChat(env);

    await expectUnavailable(response, 'CHAT_UNAVAILABLE', run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 20 }]);
  });

  it('keeps the short-term chat rate limit as 429 RATE_LIMITED', async () => {
    const run = vi.fn();
    const { env, ledger } = makeEnv({
      ledger: [{ id: 'seed', user_id: USER_ID, delta: 20 }],
      run,
      rateLimiter: createRateLimiterNamespace(async () => ({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 120
      }))
    });

    const response = await sendChat(env);

    await expectRateLimited(response, 120, run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 20 }]);
  });

  it('returns 429 DAILY_LIMIT_REACHED with a UTC midnight retry-after for deep readings without calling AI or deducting credits', async () => {
    const run = vi.fn();
    const { env, ledger } = makeEnv({ ledger: [{ id: 'seed', user_id: USER_ID, delta: 40 }], run });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await sendReading(env);

    await expectDailyLimit(response, run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 40 }]);
  });

  it('still serves a stored deep reading when the daily limit is exhausted', async () => {
    const fingerprint = await buildChartFingerprint(
      VALID_BIRTH_DATA.plaintext.timestamp,
      VALID_BIRTH_DATA.plaintext.latitude,
      VALID_BIRTH_DATA.plaintext.longitude
    );
    const storageKey = `deep-reading/${USER_ID}/${fingerprint}.txt`;
    const run = vi.fn();
    const { env, ledger } = makeEnv({
      ledger: [{ id: 'seed', user_id: USER_ID, delta: 40 }],
      run,
      files: { [storageKey]: 'A previously stored deep reading.' }
    });
    await env.CACHE.put(BUDGET_KEY, String(DAILY_LLM_TOKEN_LIMIT));

    const response = await sendReading(env);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      text: 'A previously stored deep reading.',
      cached: true,
      credits_spent: 0
    });
    expect(run).not.toHaveBeenCalled();
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 40 }]);
  });

  it('keeps deep-reading provider failures as 503 DEEP_READING_UNAVAILABLE without deducting credits', async () => {
    const run = vi.fn(async () => {
      throw new Error('provider down');
    });
    const { env, ledger } = makeEnv({ ledger: [{ id: 'seed', user_id: USER_ID, delta: 40 }], run });

    const response = await sendReading(env);

    await expectUnavailable(response, 'DEEP_READING_UNAVAILABLE', run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 40 }]);
  });

  it('keeps the short-term deep-reading rate limit as 429 RATE_LIMITED', async () => {
    const run = vi.fn();
    const { env, ledger } = makeEnv({
      ledger: [{ id: 'seed', user_id: USER_ID, delta: 40 }],
      run,
      rateLimiter: createRateLimiterNamespace(async () => ({
        allowed: false,
        remaining: 0,
        retryAfterSeconds: 240
      }))
    });

    const response = await sendReading(env);

    await expectRateLimited(response, 240, run);
    expect(ledger).toEqual([{ id: 'seed', user_id: USER_ID, delta: 40 }]);
  });
});
