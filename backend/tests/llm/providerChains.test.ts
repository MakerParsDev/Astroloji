import { describe, expect, it, vi } from 'vitest';

import { buildDailyContentProviderChain } from '@/llm/dailyContentProviderChain';
import { buildReadingProviderChain } from '@/llm/readingProviderChain';

const request = {
  taskType: 'daily_content' as const,
  messages: [
    { role: 'system' as const, content: 'You are an astrology assistant.' },
    { role: 'user' as const, content: 'Write today\'s horoscope for Aries.' }
  ],
  maxOutputTokens: 200
};

function createFakeEnv(text: string) {
  const run = vi.fn(async () => ({ response: text }));
  const env = { AI: { run } } as unknown as Parameters<typeof buildDailyContentProviderChain>[0];
  return { env, run };
}

describe('buildDailyContentProviderChain', () => {
  it('returns one provider that calls the fake AI binding once and returns its text', async () => {
    const { env, run } = createFakeEnv('Today rewards a steady, focused start.');
    const providers = buildDailyContentProviderChain(env);

    expect(providers).toHaveLength(1);
    const result = await providers[0].generate(request);

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('@cf/meta/llama-3.1-8b-instruct-fast', {
      messages: request.messages,
      max_tokens: 200
    });
    expect(result.providerId).toBe('workers-ai');
    expect(result.text).toBe('Today rewards a steady, focused start.');
  });
});

describe('buildReadingProviderChain', () => {
  it('returns one provider that calls the fake AI binding once and returns its text', async () => {
    const { env, run } = createFakeEnv('A deeper reading for the days ahead.');
    const providers = buildReadingProviderChain(env);

    expect(providers).toHaveLength(1);
    const result = await providers[0].generate(request);

    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('@cf/meta/llama-3.1-8b-instruct-fast', {
      messages: request.messages,
      max_tokens: 200
    });
    expect(result.providerId).toBe('workers-ai');
    expect(result.text).toBe('A deeper reading for the days ahead.');
  });
});
