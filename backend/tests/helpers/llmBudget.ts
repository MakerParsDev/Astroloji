import type { Env } from '@/types';

import { createTestEnv } from './env';

const BUDGET_USER = 'user-1';
const BUDGET_DATE = '2026-08-10';
const BUDGET_KEY = `llm-budget:${BUDGET_DATE}:${BUDGET_USER}`;

export async function createBudgetTestEnv(options: { usedTokens?: number } = {}) {
  const env = createTestEnv();
  if (options.usedTokens !== undefined) {
    await env.CACHE.put(BUDGET_KEY, String(options.usedTokens));
  }
  return {
    context: { env, userId: BUDGET_USER, dateKey: BUDGET_DATE },
    async recordedTokens() {
      return env.CACHE.get(BUDGET_KEY, 'text');
    }
  };
}

export function createBrokenBudgetContext() {
  const reject = async (): Promise<never> => {
    throw new Error('KV outage');
  };
  return {
    env: {
      CACHE: { get: reject, put: reject } as unknown as KVNamespace
    } as Pick<Env, 'CACHE'>,
    userId: BUDGET_USER,
    dateKey: BUDGET_DATE
  };
}
