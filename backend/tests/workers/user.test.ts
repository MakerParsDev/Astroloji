import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { deleteFirebaseUserMock, verifyFirebaseIdTokenMock } = vi.hoisted(() => ({
  deleteFirebaseUserMock: vi.fn(),
  verifyFirebaseIdTokenMock: vi.fn()
}));

vi.mock('@/services/firebaseAuth', async () => {
  const actual = await vi.importActual<typeof import('@/services/firebaseAuth')>(
    '@/services/firebaseAuth'
  );
  return {
    ...actual,
    deleteFirebaseUser: deleteFirebaseUserMock
  };
});

vi.mock('@/utils/jwt', async () => {
  const actual = await vi.importActual<typeof import('@/utils/jwt')>('@/utils/jwt');
  return {
    ...actual,
    verifyFirebaseIdToken: verifyFirebaseIdTokenMock
  };
});

import { createApp } from '@/index';
import { FirebaseAccountDeletionError } from '@/services/firebaseAuth';
import { signAppJwt, verifyAppJwt } from '@/utils/jwt';
import { createRateLimiterNamespace, createTestEnv } from '../helpers/env';

function createDeletionDb() {
  const batched: Array<{ sql: string; bindings: unknown[] }> = [];

  const db = {
    prepare(sql: string) {
      const statement = {
        sql,
        bindings: [] as unknown[],
        bind(...bindings: unknown[]) {
          statement.bindings = bindings;
          return statement;
        },
        async first() {
          if (sql === 'SELECT firebase_uid FROM account_deletion_jobs WHERE user_id = ?') {
            return { firebase_uid: 'firebase-1' };
          }
          return sql.includes('SELECT is_premium, subscription_state, premium_expires_at FROM users') ? { ok: 1, is_premium: 0, subscription_state: 'none', premium_expires_at: null } : null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true, meta: {} };
        }
      };
      return statement;
    },
    async batch(statements: Array<{ sql: string; bindings: unknown[] }>) {
      batched.push(...statements.map((statement) => ({
        sql: statement.sql,
        bindings: statement.bindings
      })));
      return statements.map(() => ({ success: true, meta: {} }));
    }
  } as unknown as D1Database;

  return { db, batched };
}

function deleteAccountRequest(env: ReturnType<typeof createTestEnv>, jwt: string) {
  return createApp().request(
    '/api/v1/users/me',
    { method: 'DELETE', headers: { authorization: `Bearer ${jwt}` } },
    env
  );
}

describe('user routes', () => {
  it.each([
    ['denied', async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 9 }), 429, 'RATE_LIMITED'],
    ['unavailable', async () => { throw new Error('rate limiter unavailable'); }, 503, 'RATE_LIMIT_UNAVAILABLE']
  ])('fails closed before registration auth or mutation when strict limiter is %s', async (_name, check, status, code) => {
    const limiterCheck = vi.fn(check);
    const env = createTestEnv({ RATE_LIMITER: createRateLimiterNamespace(limiterCheck) });
    const response = await createApp().request(
      '/api/v1/users/register',
      {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.9', 'content-type': 'application/json' },
        body: JSON.stringify({ sign: 'aries', language: 'tr', utc_offset: 3, platform: 'android' })
      },
      env
    );
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expect(limiterCheck).toHaveBeenCalledTimes(1);
    expect(verifyFirebaseIdTokenMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    deleteFirebaseUserMock.mockReset();
    deleteFirebaseUserMock.mockResolvedValue(undefined);
    verifyFirebaseIdTokenMock.mockReset();
    verifyFirebaseIdTokenMock.mockResolvedValue({
      aud: 'demo-project',
      iss: 'https://securetoken.google.com/demo-project',
      sub: 'firebase-1'
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });


  it.each([
    ['no delivery target', null, false, 9],
    ['explicitly disabled target', { notification_enabled: 0, notification_hour: 8 }, false, 8],
    ['explicitly enabled target', { notification_enabled: 1, notification_hour: 10 }, true, 10]
  ] as const)(
    'returns truthful notification status for %s',
    async (_description, target, expectedEnabled, expectedHour) => {
      const user = {
        id: 'user-1', firebase_uid: 'firebase-1',
        sign: 'aries', language: 'tr', utc_offset: 3,
        is_premium: 0, subscription_state: 'none', premium_expires_at: null
      };
      const db = {
        prepare(sql: string) {
          return {
            bind() { return this; },
            async first() {
              if (sql.includes('SELECT * FROM users WHERE id = ?')) return user;
              if (sql.includes('SELECT * FROM fcm_tokens WHERE user_id = ?')) return target;
              if (sql.includes('SELECT is_premium, subscription_state, premium_expires_at FROM users')) {
                return user;
              }
              return null;
            }
          };
        }
      } as unknown as D1Database;
      const env = createTestEnv({ DB: db });
      const jwt = await signAppJwt(env, {
        userId: user.id, isPremium: false, firebaseUid: user.firebase_uid
      });
      const response = await createApp().request('/api/v1/users/me', {
        method: 'GET',
        headers: { authorization: `Bearer ${jwt}` }
      }, env);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        user_id: user.id,
        notification_enabled: expectedEnabled,
        notification_hour: expectedHour
      });
    }
  );

  it('registers a user without creating an FCM token row when no token is available', async () => {
    const user = {
      id: 'user-1',
      firebase_uid: 'firebase-1',
      sign: 'aries',
      language: 'tr',
      utc_offset: 3,
      is_premium: 0,
      subscription_state: 'none',
      premium_expires_at: null,
      created_at: '2026-07-26T00:00:00.000Z',
      last_seen_at: '2026-07-26T00:00:00.000Z'
    };
    const executedSql: string[] = [];
    const env = createTestEnv({
      DB: {
        prepare(sql: string) {
          const statement = {
            bindings: [] as unknown[],
            bind(...bindings: unknown[]) {
              statement.bindings = bindings;
              return statement;
            },
            async first() {
              if (sql.includes('SELECT * FROM users WHERE firebase_uid = ?')) {
                return user;
              }
              if (sql.includes('SELECT * FROM users WHERE id = ?')) {
                return user;
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              executedSql.push(sql.replace(/\s+/g, ' ').trim());
              return { success: true, meta: {} };
            }
          };
          return statement;
        },
        async batch() {
          return [];
        }
      } as unknown as D1Database
    });

    const response = await createApp().request(
      '/api/v1/users/register',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer firebase-id-token',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          sign: 'aries',
          language: 'tr',
          notification_hour: 9,
          utc_offset: 3,
          platform: 'android'
        })
      },
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      user_id: 'user-1',
      is_premium: false,
      subscription_state: 'none'
    });
    expect(executedSql.some((sql) => sql.includes('fcm_tokens'))).toBe(false);
  });

  it.each([false, true, undefined])('registers Firebase installation with notification preference %s', async (enabled) => {
    const user = {
      id: 'user-1',
      firebase_uid: 'firebase-1',
      sign: 'aries',
      language: 'tr',
      utc_offset: 3,
      is_premium: 0,
      subscription_state: 'none',
      premium_expires_at: null,
      created_at: '2026-07-26T00:00:00.000Z',
      last_seen_at: '2026-07-26T00:00:00.000Z'
    };
    const executed: Array<{ sql: string; bindings: unknown[] }> = [];
    const env = createTestEnv({
      DB: {
        prepare(sql: string) {
          const statement = {
            bindings: [] as unknown[],
            bind(...bindings: unknown[]) {
              statement.bindings = bindings;
              return statement;
            },
            async first() {
              if (sql.includes('SELECT * FROM users WHERE firebase_uid = ?')) return user;
              if (sql.includes('SELECT * FROM users WHERE id = ?')) return user;
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              executed.push({ sql: sql.replace(/\s+/g, ' ').trim(), bindings: statement.bindings });
              return { success: true, meta: {} };
            }
          };
          return statement;
        },
        async batch() {
          return [];
        }
      } as unknown as D1Database
    });

    const response = await createApp().request(
      '/api/v1/users/register',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer [REDACTED]',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          sign: 'aries',
          language: 'tr',
          firebase_installation_id: 'fid-123',
          notification_enabled: enabled,
          notification_hour: 9,
          utc_offset: 3,
          platform: 'android'
        })
      },
      env
    );

    expect(response.status).toBe(200);
    expect(executed).toContainEqual({
      sql: 'DELETE FROM fcm_tokens WHERE user_id = ? AND platform = ? AND target_type <> ?',
      bindings: ['user-1', 'android', 'fid']
    });
    // An onboarding 'Not now' choice must not default a newly inserted
    // delivery target to opt-in on the backend.
    const insertedTarget = executed.find(({ sql }) =>
      sql.startsWith('INSERT INTO fcm_tokens')
    );
    // Missing field is the legacy signed-client contract; keep it compatible.
    expect(insertedTarget?.bindings[5]).toBe(Number(enabled ?? true));
    expect(executed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sql: expect.stringContaining(
            'INSERT INTO fcm_tokens (id, user_id, token, target_type, platform'
          ),
          bindings: expect.arrayContaining(['user-1', 'fid-123', 'fid', 'android'])
        })
      ])
    );
  });

  it.each([
    ['re-registration user write', 'POST', 'UPDATE users', false, 'none'],
    ['initial registration insert', 'POST', 'INSERT INTO users', true, 'none'],
    ['profile user write', 'PUT', 'UPDATE users', false, 'none'],
    ['obsolete notification cleanup', 'POST', 'DELETE FROM fcm_tokens', false, 'new'],
    ['new notification target', 'POST', 'INSERT INTO fcm_tokens', false, 'new'],
    ['existing notification target', 'POST', 'UPDATE fcm_tokens', false, 'existing'],
    ['notification preferences', 'PUT', 'UPDATE fcm_tokens', false, 'none']
  ])('rejects an unconfirmed D1 write for %s', async (_case, method, failingSql, newUser, targetMode) => {
    const user = {
      id: 'user-1',
      firebase_uid: 'firebase-1',
      sign: 'aries',
      language: 'tr',
      utc_offset: 3,
      is_premium: 0,
      subscription_state: 'none',
      premium_expires_at: null,
      created_at: '2026-07-26T00:00:00.000Z',
      last_seen_at: '2026-07-26T00:00:00.000Z'
    };
    const env = createTestEnv({
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() { return statement; },
            async first() {
              if (sql.includes('SELECT is_premium, subscription_state, premium_expires_at FROM users')) {
                return { ok: 1, is_premium: 0, subscription_state: 'none', premium_expires_at: null };
              }
              if (sql.includes('SELECT * FROM users WHERE firebase_uid = ?')) {
                return newUser ? null : user;
              }
              if (sql.includes('SELECT * FROM users WHERE id = ?')) return user;
              if (sql.includes('SELECT id FROM fcm_tokens')) {
                return targetMode === 'existing' ? { id: 'target-1' } : null;
              }
              return null;
            },
            async run() {
              return sql.includes(failingSql)
                ? { success: false, meta: { changes: 1 } }
                : { success: true, meta: {} };
            }
          };
          return statement;
        }
      } as unknown as D1Database
    });
    const token = method === 'POST'
      ? 'firebase-id-token'
      : await signAppJwt(env, { userId: user.id, firebaseUid: user.firebase_uid, isPremium: false });
    const payload: Record<string, unknown> = {
      sign: 'taurus', language: 'en', utc_offset: 0, platform: 'android'
    };
    if (targetMode !== 'none') payload.firebase_installation_id = 'fid-123';
    if (method === 'PUT' && targetMode === 'none') payload.notification_enabled = false;

    const response = await createApp().request(
      method === 'POST' ? '/api/v1/users/register' : '/api/v1/users/me',
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      },
      env
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'USER_SYNC_FAILED' } });
  });

  it('does not regrant expired Premium during a Firebase re-registration', async () => {
    const user = {
      id: 'user-1',
      firebase_uid: 'firebase-1',
      sign: 'aries',
      language: 'tr',
      utc_offset: 3,
      is_premium: 1,
      subscription_state: 'active',
      premium_expires_at: '2020-01-01T00:00:00.000Z',
      created_at: '2019-01-01T00:00:00.000Z',
      last_seen_at: '2019-01-01T00:00:00.000Z'
    };
    const env = createTestEnv({
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() { return statement; },
            async first() {
              return sql.includes('SELECT * FROM users') ? user : null;
            },
            async run() { return { success: true, meta: {} }; }
          };
          return statement;
        },
        async batch() { return []; }
      } as unknown as D1Database
    });
    const response = await createApp().request('/api/v1/users/register', {
      method: 'POST',
      headers: {
        authorization: 'Bearer firebase-test-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ sign: 'aries', language: 'tr', utc_offset: 3, platform: 'android' })
    }, env);
    expect(response.status).toBe(200);
    const result = await response.json() as { is_premium: boolean; jwt: string };
    expect(result.is_premium).toBe(false);
    expect((await verifyAppJwt(env, result.jwt)).is_premium).toBe(false);
  });

  it('refreshes the app JWT with the effective middleware entitlement despite a stale stored flag', async () => {
    const user = {
      id: 'user-1',
      firebase_uid: 'firebase-1',
      sign: 'aries',
      language: 'tr',
      utc_offset: 3,
      is_premium: 1,
      subscription_state: 'grace_period',
      premium_expires_at: '2026-04-15T12:00:00.000Z',
      created_at: '2026-04-10T10:00:00.000Z',
      last_seen_at: '2026-04-10T10:00:00.000Z'
    };
    const env = createTestEnv({
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() {
              return statement;
            },
            async first() {
              if (sql.includes('SELECT is_premium, subscription_state, premium_expires_at FROM users')) return { ok: 1, is_premium: 0, subscription_state: 'none', premium_expires_at: null };
              if (sql.includes('SELECT * FROM users WHERE id = ?')) {
                return user;
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              return { success: true, meta: {} };
            }
          };
          return statement;
        },
        async batch() {
          return [];
        }
      } as unknown as D1Database
    });
    const app = createApp();
    const jwt = await signAppJwt(env, {
      userId: user.id,
      isPremium: false,
      firebaseUid: user.firebase_uid
    });

    const response = await app.request(
      '/api/v1/users/refresh-token',
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`
        }
      },
      env
    );

    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      jwt: string;
      is_premium: boolean;
      subscription_state: string;
    };
    const claims = await verifyAppJwt(env, body.jwt);

    expect(body.is_premium).toBe(false);
    expect(body.subscription_state).toBe('grace_period');
    expect(claims.is_premium).toBe(false);
    expect(claims.user_id).toBe(user.id);
    expect(claims.firebase_uid).toBe(user.firebase_uid);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(60 * 60);
  });

  it('deletes user data, reward keys, and the Firebase account', async () => {
    const { db, batched } = createDeletionDb();
    const deletedKeys: string[] = [];
    const list = vi.fn().mockResolvedValue({
      keys: [{ name: 'reward:user-1:daily:2026-07-20' }],
      list_complete: true,
      cacheStatus: null
    });
    const cache = {
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete(key: string) {
        deletedKeys.push(key);
      },
      list
    } as unknown as KVNamespace;
    const env = createTestEnv({ DB: db, CACHE: cache });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false,
      firebaseUid: 'firebase-1'
    });

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      user_id: 'user-1',
      firebase_account_deleted: true
    });
    expect(batched.map((statement) => statement.sql.replace(/\s+/g, ' ').trim())).toEqual([
      'DELETE FROM subscription_events WHERE user_id = ?',
      'DELETE FROM user_events WHERE user_id = ?',
      'DELETE FROM reward_challenges WHERE user_id = ?',
      'DELETE FROM fcm_tokens WHERE user_id = ?',
      'DELETE FROM subscriptions WHERE user_id = ?',
      'DELETE FROM user_birth_data WHERE user_id = ?',
      'DELETE FROM credit_ledger WHERE user_id = ?',
      'DELETE FROM mood_logs WHERE user_id = ?',
      'DELETE FROM friendships WHERE user_a = ? OR user_b = ?',
      'DELETE FROM invite_codes WHERE owner_user_id = ?',
      'UPDATE invite_codes SET redeemed_by = NULL, redeemed_at = NULL WHERE redeemed_by = ?',
      'DELETE FROM users WHERE id = ?',
      'DELETE FROM account_deletion_jobs WHERE user_id = ?'
    ]);
    expect(batched.every((statement) => statement.bindings[0] === 'user-1')).toBe(true);
    expect(list).toHaveBeenCalledWith({ prefix: 'reward:user-1:' });
    expect(deletedKeys).toEqual(['reward:user-1:daily:2026-07-20']);
    expect(deleteFirebaseUserMock).toHaveBeenCalledWith(env, 'firebase-1');
  });

  it('deletes stored deep readings from R2 during account deletion', async () => {
    const { db } = createDeletionDb();
    const deletedR2Keys: string[] = [];
    const r2List = vi.fn().mockResolvedValue({
      objects: [{ key: 'deep-reading/user-1/abc123' }],
      truncated: false,
      cursor: undefined
    });
    const content = {
      async head() {
        return { size: 1 } as R2Object;
      },
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete(key: string) {
        deletedR2Keys.push(key);
      },
      list: r2List
    } as unknown as R2Bucket;
    const cache = {
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete() {
        return;
      },
      async list() {
        return { keys: [], list_complete: true, cacheStatus: null };
      }
    } as unknown as KVNamespace;
    const env = createTestEnv({ DB: db, CONTENT: content, CACHE: cache });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false,
      firebaseUid: 'firebase-1'
    });

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(200);
    expect(r2List).toHaveBeenCalledWith({ prefix: 'deep-reading/user-1/' });
    expect(deletedR2Keys).toEqual(['deep-reading/user-1/abc123']);
  });

  it('preserves account identity when deep reading cleanup fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { db } = createDeletionDb();
    const content = {
      async head() {
        return { size: 1 } as R2Object;
      },
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete() {
        return;
      },
      async list() {
        throw new Error('r2 unavailable');
      }
    } as unknown as R2Bucket;
    const cache = {
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete() {
        return;
      },
      async list() {
        return { keys: [], list_complete: true, cacheStatus: null };
      }
    } as unknown as KVNamespace;
    const env = createTestEnv({ DB: db, CONTENT: content, CACHE: cache });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false,
      firebaseUid: 'firebase-1'
    });

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(503);
    expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledOnce();
  });

  it('preserves account identity when reward cache cleanup fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { db } = createDeletionDb();
    const cache = {
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete() {
        return;
      },
      async list() {
        throw new Error('kv unavailable');
      }
    } as unknown as KVNamespace;
    const env = createTestEnv({ DB: db, CACHE: cache });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false,
      firebaseUid: 'firebase-1'
    });

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'ACCOUNT_CLEANUP_FAILED' } });
    expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledOnce();
  });

  it('rejects account deletion when the app JWT lacks a Firebase UID', async () => {
    const { db, batched } = createDeletionDb();
    const env = createTestEnv({ DB: db });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false
    });

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'FIREBASE_IDENTITY_MISSING',
        message: 'Firebase identity is required to delete the account.'
      }
    });
    expect(batched).toEqual([]);
    expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
  });

  it.each([
    'throws', 'reports failure', 'missing readback', 'wrong Firebase identity'
  ] as const)('never deletes Firebase without a confirmed durable intent: %s', async (failure) => {
    const { db, batched } = createDeletionDb();
    const guardedDb = {
      ...db,
      prepare(sql: string) {
        if (sql.includes('INSERT OR IGNORE INTO account_deletion_jobs') &&
            (failure === 'throws' || failure === 'reports failure')) {
          return {
            bind() {
              return {
                async run() {
                  if (failure === 'throws') throw new Error('D1 unavailable');
                  return { success: false, meta: { changes: 0 } };
                }
              };
            }
          };
        }
        if (sql === 'SELECT firebase_uid FROM account_deletion_jobs WHERE user_id = ?' &&
            (failure === 'missing readback' || failure === 'wrong Firebase identity')) {
          return {
            bind() {
              return { async first() {
                return failure === 'missing readback' ? null : { firebase_uid: 'firebase-other' };
              } };
            }
          };
        }
        return db.prepare(sql);
      }
    } as unknown as D1Database;
    const env = createTestEnv({ DB: guardedDb });
    const token = await signAppJwt(env, {
      userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
    });
    const response = await createApp().request('/api/v1/users/me', {
      method: 'DELETE', headers: { authorization: `Bearer ${token}` }
    }, env);
    expect(response.status).toBe(500);
    expect(batched).toEqual([]);
    expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
  });

  it('returns a safe 502 response when Firebase account deletion fails', async () => {
    const { db, batched } = createDeletionDb();
    const cache = {
      async get() {
        return null;
      },
      async put() {
        return;
      },
      async delete() {
        return;
      },
      async list() {
        return { keys: [], list_complete: true, cacheStatus: null };
      }
    } as unknown as KVNamespace;
    const env = createTestEnv({ DB: db, CACHE: cache });
    const jwt = await signAppJwt(env, {
      userId: 'user-1',
      isPremium: false,
      firebaseUid: 'firebase-1'
    });
    deleteFirebaseUserMock.mockRejectedValue(new FirebaseAccountDeletionError(403));

    const response = await createApp().request(
      '/api/v1/users/me',
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${jwt}` }
      },
      env
    );

    expect(response.status).toBe(502);
    expect(batched).toEqual([]);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: 'FIREBASE_DELETION_FAILED',
        message: 'Firebase account deletion failed. Retry the request.'
      }
    });
  });

  it.each(['throws', 'reports unsuccessful result'] as const)(
    'returns a safe 500 response when user data deletion %s',
    async (failure) => {
      const { db } = createDeletionDb();
      const failingDb = {
        ...db,
        async batch(statements: D1PreparedStatement[]) {
          if (failure === 'throws') throw new Error('sensitive database details');
          return statements.map((_statement, index) => ({
            success: index !== 0,
            meta: { changes: 0 }
          }));
        }
      } as unknown as D1Database;
      const env = createTestEnv({ DB: failingDb });
      const jwt = await signAppJwt(env, {
        userId: 'user-1',
        isPremium: false,
        firebaseUid: 'firebase-1'
      });

      const response = await createApp().request(
        '/api/v1/users/me',
        {
          method: 'DELETE',
          headers: { authorization: `Bearer ${jwt}` }
        },
        env
      );

      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toEqual({
        error: {
          code: 'ACCOUNT_DELETION_FAILED',
          message: 'Account data could not be deleted. Retry the request.'
        }
      });
      expect(JSON.stringify(body)).not.toContain('sensitive database details');
      // Firebase removal is idempotent; the durable D1 job enables Cron retries.
      expect(deleteFirebaseUserMock).toHaveBeenCalledWith(env, 'firebase-1');
    }
  );

  it.each(['KV', 'R2'] as const)(
    'does not delete identity when %s pagination cannot be completed',
    async (storage) => {
      const { db, batched } = createDeletionDb();
      const storageOverride = storage === 'KV'
        ? {
            CACHE: {
              async list() {
                return { keys: [], list_complete: false, cursor: undefined };
              }
            } as unknown as KVNamespace
          }
        : {
            CONTENT: {
              async list() {
                return { objects: [], truncated: true, cursor: undefined };
              }
            } as unknown as R2Bucket
          };
      const env = createTestEnv({ DB: db, ...storageOverride });
      const token = await signAppJwt(env, {
        userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const response = await createApp().request('/api/v1/users/me', {
        method: 'DELETE', headers: { authorization: `Bearer ${token}` }
      }, env);
      expect(response.status).toBe(503);
      expect(batched).toEqual([]);
      expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledOnce();
    }
  );

  it.each(['KV', 'R2'] as const)(
    'fails closed when %s pagination repeats the same cursor',
    async (storage) => {
      const { db, batched } = createDeletionDb();
      const list = vi.fn(async () => {
        // Bound the mock to expose a real infinite-pagination regression
        // without allowing a test process to hang.
        if (list.mock.calls.length > 2) {
          throw new Error('Repeated pagination cursor was not rejected.');
        }
        return storage === 'KV'
          ? { keys: [], list_complete: false, cursor: 'repeated-cursor' }
          : { objects: [], truncated: true, cursor: 'repeated-cursor' };
      });
      const env = createTestEnv({
        DB: db,
        ...(storage === 'KV'
          ? { CACHE: { list } as unknown as KVNamespace }
          : { CONTENT: { list } as unknown as R2Bucket })
      });
      const token = await signAppJwt(env, {
        userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
      });
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const response = await createApp().request('/api/v1/users/me', {
        method: 'DELETE', headers: { authorization: `Bearer ${token}` }
      }, env);
      expect(response.status).toBe(503);
      expect(list).toHaveBeenCalledTimes(2);
      expect(batched).toEqual([]);
      expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledOnce();
    }
  );

  it.each(['KV', 'R2'] as const)(
    'completes %s cleanup across distinct pagination cursors',
    async (storage) => {
      const { db, batched } = createDeletionDb();
      const prefix = storage === 'KV' ? 'reward:user-1:' : 'deep-reading/user-1/';
      const deleted: string[] = [];
      const list = vi.fn(async ({ cursor }: { cursor?: string }) => {
        const key = prefix + (cursor ? 'second' : 'first');
        return storage === 'KV'
          ? {
              keys: [{ name: key }], list_complete: Boolean(cursor),
              ...(cursor ? {} : { cursor: 'next-page' })
            }
          : {
              objects: [{ key }], truncated: !cursor,
              ...(cursor ? {} : { cursor: 'next-page' })
            };
      });
      const remove = vi.fn(async (key: string) => { deleted.push(key); });
      const env = createTestEnv({
        DB: db,
        ...(storage === 'KV'
          ? { CACHE: { list, delete: remove } as unknown as KVNamespace }
          : { CONTENT: { list, delete: remove } as unknown as R2Bucket })
      });
      const token = await signAppJwt(env, {
        userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
      });
      const response = await createApp().request('/api/v1/users/me', {
        method: 'DELETE', headers: { authorization: 'Bearer ' + token }
      }, env);
      expect(response.status).toBe(200);
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenNthCalledWith(1, { prefix });
      expect(list).toHaveBeenNthCalledWith(2, { prefix, cursor: 'next-page' });
      expect(deleted).toEqual([prefix + 'first', prefix + 'second']);
      expect(batched.length).toBeGreaterThan(0);
      expect(deleteFirebaseUserMock).toHaveBeenCalledOnce();
    }
  );

  it('executes Firebase deletion before the final database transaction', async () => {
    const { db } = createDeletionDb();
    const order: string[] = [];
    const originalBatch = db.batch.bind(db);
    const originalPrepare = db.prepare.bind(db);
    const orderedDb = {
      ...db,
      prepare(sql: string) {
        if (sql.includes('INSERT OR IGNORE INTO account_deletion_jobs')) {
          return {
            bind() {
              return { async run() { order.push('intent'); return { success: true, meta: { changes: 1 } }; } };
            }
          };
        }
        return originalPrepare(sql);
      },
      async batch(statements: D1PreparedStatement[]) {
        order.push('database');
        return originalBatch(statements);
      }
    } as unknown as D1Database;
    deleteFirebaseUserMock.mockImplementation(async () => { order.push('firebase'); });
    const env = createTestEnv({ DB: orderedDb });
    const jwt = await signAppJwt(env, {
      userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
    });

    const response = await createApp().request('/api/v1/users/me', {
      method: 'DELETE', headers: { authorization: `Bearer ${jwt}` }
    }, env);
    expect(response.status).toBe(200);
    expect(order).toEqual(['intent', 'firebase', 'database']);
  });

  it('requires authentication for account deletion', async () => {
    const response = await createApp().request(
      '/api/v1/users/me',
      { method: 'DELETE' },
      createTestEnv()
    );

    expect(response.status).toBe(401);
  });

  it.each([
    ['denied', async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 12 }), 429, 'RATE_LIMITED'],
    ['unavailable', async () => { throw new Error('rate limiter unavailable'); }, 503, 'RATE_LIMIT_UNAVAILABLE']
  ])('fails closed before account deletion when limiter is %s', async (_name, check, status, code) => {
    const { db, batched } = createDeletionDb();
    const limiterCheck = vi.fn(check);
    const cacheList = vi.fn();
    const contentList = vi.fn();
    const env = createTestEnv({
      DB: db,
      RATE_LIMITER: createRateLimiterNamespace(limiterCheck),
      CACHE: { list: cacheList } as unknown as KVNamespace,
      CONTENT: { list: contentList } as unknown as R2Bucket
    });
    const jwt = await signAppJwt(env, {
      userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
    });

    const response = await deleteAccountRequest(env, jwt);

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    if (status === 429) expect(response.headers.get('retry-after')).toBe('12');
    expect(limiterCheck).toHaveBeenCalledTimes(1);
    expect(cacheList).not.toHaveBeenCalled();
    expect(contentList).not.toHaveBeenCalled();
    expect(batched).toEqual([]);
    expect(deleteFirebaseUserMock).not.toHaveBeenCalled();
  });

  it('applies the per-user 5 per minute limit within quota and still deletes the account', async () => {
    const { db, batched } = createDeletionDb();
    const checks: Array<{ limit: number; windowSeconds: number }> = [];
    const env = createTestEnv({
      DB: db,
      RATE_LIMITER: {
        getByName() {
          return {
            async check(input: { limit: number; windowSeconds: number }) {
              checks.push(input);
              return { allowed: true, remaining: 4, retryAfterSeconds: 0 };
            }
          };
        }
      } as unknown as ReturnType<typeof createTestEnv>['RATE_LIMITER']
    });
    const jwt = await signAppJwt(env, {
      userId: 'user-1', isPremium: false, firebaseUid: 'firebase-1'
    });

    const response = await deleteAccountRequest(env, jwt);

    expect(response.status).toBe(200);
    expect(checks).toEqual([{ limit: 5, windowSeconds: 60 }]);
    expect(batched.length).toBeGreaterThan(0);
    expect(deleteFirebaseUserMock).toHaveBeenCalledWith(env, 'firebase-1');
  });
});
