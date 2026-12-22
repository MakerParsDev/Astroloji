import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getSubscriptionStatusMock, verifySubscriptionPurchaseMock, acknowledgeSubscriptionPurchaseMock } = vi.hoisted(() => ({
  getSubscriptionStatusMock: vi.fn(),
  verifySubscriptionPurchaseMock: vi.fn(),
  acknowledgeSubscriptionPurchaseMock: vi.fn()
}));

vi.mock('@/services/playBilling', async () => {
  const actual = await vi.importActual<typeof import('@/services/playBilling')>(
    '@/services/playBilling'
  );
  return {
    ...actual,
    getSubscriptionStatus: getSubscriptionStatusMock,
    verifySubscriptionPurchase: verifySubscriptionPurchaseMock,
    acknowledgeSubscriptionPurchase: acknowledgeSubscriptionPurchaseMock
  };
});

const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.url)('miniflare') as typeof import('miniflare');

import { createApp } from '@/index';
import type { GooglePlaySubscription } from '@/types';
import type { SubscriptionRouteDependencies } from '@/workers/subscription';
import { signAppJwt } from '@/utils/jwt';
import { createRateLimiterNamespace, createTestEnv } from '../helpers/env';

interface RecordingDbOptions {
  pendingRows?: Array<{ purchase_token: string; user_id: string }>;
  subscriptionOwner?: string | null;
  failBatchAtIndex?: number;
}

function createRecordingDb(options: RecordingDbOptions = {}) {
  const writes: Array<{ sql: string; bindings: unknown[] }> = [];
  const reads: Array<{ sql: string; bindings: unknown[] }> = [];
  let batchCalls = 0;
  let projected = {
    is_premium: 0,
    subscription_state: 'none',
    premium_expires_at: null as string | null
  };

  return {
    writes,
    reads,
    getBatchCalls: () => batchCalls,
    db: {
      prepare(sql: string) {
        let bindings: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) {
            bindings = values;
            return statement;
          },
          async first() {
            reads.push({ sql, bindings });
            if (sql.includes('SELECT is_premium, subscription_state, premium_expires_at FROM users')) {
              return { ...projected };
            }
            if (sql.includes('SELECT user_id FROM subscriptions')) {
              const owner = options.subscriptionOwner === undefined ? 'user-1' : options.subscriptionOwner;
              return owner ? { user_id: owner } : null;
            }
            return null;
          },
          async all() {
            reads.push({ sql, bindings });
            if (sql.includes('SELECT DISTINCT purchase_token')) {
              return { results: options.pendingRows ?? [] };
            }
            return { results: [] };
          },
          async run() {
            writes.push({ sql, bindings });
            return { success: true, meta: { changes: 1 } };
          }
        };
        return statement;
      },
      async batch(statements: D1PreparedStatement[]) {
        batchCalls += 1;
        const originalWrites = writes.length;
        try {
          const results = [];
          for (const [index, statement] of statements.entries()) {
            if (index === options.failBatchAtIndex) throw new Error('Injected subscription batch failure');
            results.push(await statement.run());
          }
          // The recording fake has no SQL engine; mirror the single-token
          // projection after a successful batch. Multi-token behavior is
          // covered separately with real Miniflare/D1.
          const projection = writes.slice(originalWrites).find(({ sql }) => sql.startsWith('UPDATE users SET'));
          if (projection) {
            const status = String(projection.bindings[2]);
            const expiresAt = projection.bindings[4] as string | null;
            projected = {
              is_premium: ['active', 'cancelled', 'grace_period'].includes(status) &&
                expiresAt !== null && Date.parse(expiresAt) > Date.now() ? 1 : 0,
              subscription_state: status,
              premium_expires_at: expiresAt
            };
          }
          return results;
        } catch (error) {
          // Simulate D1 transactional rollback for the recording fake.
          writes.length = originalWrites;
          throw error;
        }
      }
    } as unknown as D1Database
  };
}

function activeWeeklySubscription(
  purchaseToken = 'weekly-purchase-token'
): GooglePlaySubscription {
  const now = Date.now();
  const startsAt = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const expiresAt = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
  return {
    purchaseToken,
    productId: 'premium_weekly',
    status: 'active',
    startsAt,
    expiresAt,
    autoRenewing: true,
    cancelReason: null,
    raw: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [
        {
          productId: 'premium_weekly',
          expiryTime: expiresAt,
          autoRenewingPlan: {}
        }
      ]
    }
  };
}

interface RtdnClaimState {
  message_id: string;
  package_name: string;
  message_fingerprint: string;
  status: 'processing' | 'processed';
  lease_token: string;
  lease_expires_at: string;
  outcome?: string | null;
}

interface RtdnDbOptions {
  subscriptionOwner?: string | null;
  subscriptionOwners?: Record<string, string | null>;
  initialClaim?: Omit<RtdnClaimState, 'lease_token' | 'lease_expires_at'> &
    Partial<Pick<RtdnClaimState, 'lease_token' | 'lease_expires_at'>>;
  stealLeaseBeforeBatch?: boolean;
}

function createRtdnDb(options: RtdnDbOptions = {}) {
  const writes: Array<{ sql: string; bindings: unknown[] }> = [];
  const batchWrites: Array<{ sql: string; bindings: unknown[] }> = [];
  const appliedBatchWrites: Array<{ sql: string; bindings: unknown[] }> = [];
  const reads: Array<{ sql: string; bindings: unknown[] }> = [];
  const claims = new Map<string, RtdnClaimState>();
  const owners = new Map(Object.entries(options.subscriptionOwners ?? {}));
  if (options.initialClaim) {
    claims.set(options.initialClaim.message_id, {
      lease_token: 'seed-lease',
      lease_expires_at: '2099-01-01T00:00:00.000Z',
      ...options.initialClaim
    });
  }

  function leaseMatches(bindings: unknown[]) {
    const [messageId, fingerprint, leaseToken, checkedAt] = bindings.slice(-4).map(String);
    const row = claims.get(messageId);
    return Boolean(
      row && row.message_fingerprint === fingerprint && row.lease_token === leaseToken &&
      row.status === 'processing' && row.lease_expires_at > checkedAt
    );
  }

  function makeStatement(sql: string) {
    let bindings: unknown[] = [];
    const normalized = sql.replace(/\s+/g, ' ').trim();
    const statement = {
      _sql: sql,
      _bindings: bindings,
      bind(...values: unknown[]) {
        bindings = values;
        statement._bindings = values;
        return statement;
      },
      async first() {
        reads.push({ sql, bindings });
        if (normalized.includes('SELECT user_id FROM subscriptions')) {
          const token = String(bindings[0]);
          const owner = owners.has(token) ? owners.get(token)
            : options.subscriptionOwner === undefined ? 'user-1' : options.subscriptionOwner;
          return owner ? { user_id: owner } : null;
        }
        if (normalized.startsWith('SELECT package_name, message_fingerprint, status')) {
          return claims.get(String(bindings[0])) ?? null;
        }
        if (normalized.startsWith('SELECT outcome FROM play_rtdn_messages')) {
          const row = claims.get(String(bindings[0]));
          return row ? { outcome: row.outcome ?? null } : null;
        }
        return null;
      },
      async all() { return { results: [] }; },
      async run() {
        writes.push({ sql, bindings });
        if (normalized.startsWith('INSERT INTO play_rtdn_messages')) {
          const [messageId, packageName, fingerprint, _notificationType, leaseToken, receivedAt, leaseExpiresAt] = bindings.map(String);
          if (claims.has(messageId)) return { success: true, meta: { changes: 0 } };
          claims.set(messageId, {
            message_id: messageId, package_name: packageName, message_fingerprint: fingerprint,
            status: 'processing', lease_token: leaseToken, lease_expires_at: leaseExpiresAt
          });
          void receivedAt;
          return { success: true, meta: { changes: 1 } };
        }
        if (normalized.startsWith('UPDATE play_rtdn_messages SET outcome')) {
          const [messageId, fingerprint] = bindings.map(String);
          const row = claims.get(messageId);
          const matches = row?.message_fingerprint === fingerprint &&
            row.status === 'processed' && row.outcome === 'ack_pending';
          if (matches && row) row.outcome = 'processed';
          return { success: true, meta: { changes: matches ? 1 : 0 } };
        }
        if (normalized.startsWith('UPDATE play_rtdn_messages SET lease_token')) {
          const [leaseToken, leaseExpiresAt, _receivedAt, messageId, packageName, fingerprint, checkedAt] = bindings.map(String);
          const row = claims.get(messageId);
          const matches = row?.package_name === packageName && row.message_fingerprint === fingerprint &&
            row.status === 'processing' && row.lease_expires_at <= checkedAt;
          if (matches && row) { row.lease_token = leaseToken; row.lease_expires_at = leaseExpiresAt; }
          return { success: true, meta: { changes: matches ? 1 : 0 } };
        }
        if (normalized.startsWith('DELETE FROM play_rtdn_messages')) {
          const [messageId, fingerprint, leaseToken] = bindings.map(String);
          const row = claims.get(messageId);
          const matches = row?.message_fingerprint === fingerprint && row.lease_token === leaseToken && row.status === 'processing';
          if (matches) claims.delete(messageId);
          return { success: true, meta: { changes: matches ? 1 : 0 } };
        }
        if (normalized.startsWith('UPDATE play_rtdn_messages')) {
          const [processedAt, outcome, messageId, fingerprint, leaseToken, checkedAt] = bindings.map(String);
          const row = claims.get(messageId);
          const matches = row?.message_fingerprint === fingerprint && row.lease_token === leaseToken &&
            row.status === 'processing' && row.lease_expires_at > checkedAt;
          if (matches && row) { row.status = 'processed'; row.outcome = outcome; }
          void processedAt;
          return { success: true, meta: { changes: matches ? 1 : 0 } };
        }
        return { success: true, meta: { changes: 1 } };
      }
    };
    return statement;
  }

  const db = {
    prepare: makeStatement,
    async batch(statements: D1PreparedStatement[]) {
      if (options.stealLeaseBeforeBatch) {
        const current = [...claims.values()].find((row) => row.status === 'processing');
        if (current) {
          current.lease_token = 'other-worker-lease';
          current.lease_expires_at = '2099-01-01T00:00:00.000Z';
        }
      }
      const results: Array<{ success: boolean; meta: { changes: number } }> = [];
      for (const raw of statements as Array<D1PreparedStatement & { _sql: string; _bindings: unknown[] }>) {
        batchWrites.push({ sql: raw._sql, bindings: raw._bindings });
        const normalized = raw._sql.replace(/\s+/g, ' ').trim();
        if (normalized.startsWith('UPDATE play_rtdn_messages')) {
          const [processedAt, outcome, messageId, fingerprint, leaseToken, checkedAt] = raw._bindings.map(String);
          const row = claims.get(messageId);
          const matches = row?.message_fingerprint === fingerprint && row.lease_token === leaseToken &&
            row.status === 'processing' && row.lease_expires_at > checkedAt;
          if (matches && row) { row.status = 'processed'; row.outcome = outcome; }
          void processedAt;
          results.push({ success: true, meta: { changes: matches ? 1 : 0 } });
          continue;
        }
        const guarded = /EXISTS \( ?SELECT 1 FROM play_rtdn_messages/.test(normalized);
        const changes = guarded ? Number(leaseMatches(raw._bindings)) : 1;
        if (changes === 1) {
          appliedBatchWrites.push({ sql: raw._sql, bindings: raw._bindings });
          if (normalized.startsWith('INSERT INTO subscriptions')) {
            owners.set(String(raw._bindings[2]), String(raw._bindings[1]));
          }
        }
        results.push({ success: true, meta: { changes } });
      }
      return results;
    }
  } as unknown as D1Database;

  return { db, writes, batchWrites, appliedBatchWrites, reads, claims };
}

function playPushEnvelope(messageId: string, notification: unknown) {
  return { message: { messageId, data: btoa(JSON.stringify(notification)) } };
}

function playTestNotification(packageName = 'com.parsfilo.astrology') {
  return { version: '1.0', packageName, eventTimeMillis: '1786147200000', testNotification: { version: '1.0' } };
}

function playSubscriptionNotification(packageName = 'com.parsfilo.astrology', purchaseToken = 'weekly-purchase-token') {
  return {
    version: '1.0', packageName, eventTimeMillis: '1786147200000',
    subscriptionNotification: {
      version: '1.0', notificationType: 4, purchaseToken, subscriptionId: 'premium_weekly'
    }
  };
}

async function testMessageFingerprint(notification: unknown) {
  const decoded = new TextEncoder().encode(JSON.stringify(notification));
  const packageName = String((notification as { packageName?: string }).packageName ?? '');
  const prefix = new TextEncoder().encode(packageName);
  const input = new Uint8Array(prefix.length + 1 + decoded.length);
  input.set(prefix); input[prefix.length] = 0; input.set(decoded, prefix.length + 1);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function acceptingVerifier() {
  return vi.fn(async () => undefined) as unknown as SubscriptionRouteDependencies['verifyPlayRtdnIdentity'];
}

async function authenticatedSubscriptionRequest(
  path: '/api/v1/subscriptions/verify' | '/api/v1/subscriptions/restore',
  event: 'purchased' | 'renewed'
) {
  const { db, writes } = createRecordingDb();
  const env = createTestEnv({
    DB: db,
    PACKAGE_NAME: 'com.parsfilo.astrology'
  });
  const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
  verifySubscriptionPurchaseMock.mockResolvedValue(activeWeeklySubscription());

  const response = await createApp().request(
    path,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${jwt}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        purchase_token: 'weekly-purchase-token',
        product_id: 'premium_weekly'
      })
    },
    env
  );

  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    is_premium: true,
    subscription_state: 'active',
    product_id: 'premium_weekly'
  });
  expect(verifySubscriptionPurchaseMock).toHaveBeenCalledWith(
    env,
    'weekly-purchase-token',
    'premium_weekly',
    'com.parsfilo.astrology'
  );
  expect(writes.some((write) => write.bindings.includes('premium_weekly'))).toBe(true);
  expect(writes.some((write) => write.bindings.includes(event))).toBe(true);
}

async function sendSyntheticSubscriptionRtdn(
  env: ReturnType<typeof createTestEnv>,
  messageId: string,
  purchaseToken: string,
  productId = 'premium_weekly'
) {
  const notification = playSubscriptionNotification('com.parsfilo.astrology', purchaseToken);
  notification.subscriptionNotification.subscriptionId = productId;
  return createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } })
    .request('/api/v1/webhooks/play-rtdn', {
      method: 'POST',
      headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
      body: JSON.stringify(playPushEnvelope(messageId, notification))
    }, env);
}

describe('subscription worker with real D1', () => {
  it('persists Play Center monthly entitlement before ACK, then retries ACK without duplicate events', async () => {
    const runtime = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("local-qa")}}',
      compatibilityDate: '2026-04-05',
      d1Databases: { DB: 'astrology-playcenter-real-ack' }
    }));
    try {
      const db = await runtime.getD1Database('DB');
      await db.exec([
        'CREATE TABLE users (id TEXT PRIMARY KEY, is_premium INTEGER NOT NULL DEFAULT 0, subscription_state TEXT, premium_expires_at TEXT, last_seen_at TEXT);',
        'CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL UNIQUE, product_id TEXT NOT NULL, status TEXT NOT NULL, starts_at TEXT NOT NULL, expires_at TEXT NOT NULL, auto_renewing INTEGER NOT NULL, cancel_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);',
        'CREATE TABLE subscription_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL);',
        ...readFileSync(new URL('../../migrations/0002_play_rtdn_messages.sql', import.meta.url), 'utf8')
          .split(';').map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean)
          .map((part) => `${part};`)
      ].join('\n'));
      const past = new Date(Date.now() - 86_400_000).toISOString();
      const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
      await db.prepare(
        'INSERT INTO users (id, is_premium, subscription_state, premium_expires_at) VALUES (?, 0, ?, ?)'
      ).bind('user-1', 'expired', past).run();
      await db.prepare(
        'INSERT INTO subscriptions (id, user_id, purchase_token, product_id, status, starts_at, expires_at, auto_renewing, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind('old-id', 'user-1', 'expired-monthly', 'premium_monthly', 'expired', past, past, 0, past, past).run();

      const subscription = activeWeeklySubscription('new-monthly');
      subscription.productId = 'premium_monthly';
      subscription.raw.lineItems = [{ productId: 'premium_monthly', expiryTime: subscription.expiresAt }];
      subscription.raw.outOfAppPurchaseContext = { expiredPurchaseToken: 'expired-monthly' };
      subscription.raw.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_PENDING';
      getSubscriptionStatusMock.mockResolvedValue(subscription);
      acknowledgeSubscriptionPurchaseMock
        .mockRejectedValueOnce(new Error('Synthetic Play ACK temporarily unavailable'))
        .mockResolvedValueOnce(undefined);
      const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const attempt = () => sendSyntheticSubscriptionRtdn(env, 'real-d1-playcenter', 'new-monthly', 'premium_monthly');

      const first = await attempt();
      expect(first.status).toBe(500);
      const active = await db.prepare('SELECT user_id, product_id, status FROM subscriptions WHERE purchase_token = ?')
        .bind('new-monthly').first<{ user_id: string; product_id: string; status: string }>();
      expect(active).toMatchObject({ user_id: 'user-1', product_id: 'premium_monthly', status: 'active' });
      const premium = await db.prepare('SELECT is_premium, subscription_state FROM users WHERE id = ?')
        .bind('user-1').first<{ is_premium: number; subscription_state: string }>();
      expect(premium).toMatchObject({ is_premium: 1, subscription_state: 'active' });
      const pending = await db.prepare('SELECT status, outcome FROM play_rtdn_messages WHERE message_id = ?')
        .bind('real-d1-playcenter').first<{ status: string; outcome: string }>();
      expect(pending).toMatchObject({ status: 'processed', outcome: 'ack_pending' });

      const second = await attempt();
      expect(second.status).toBe(200);
      const processed = await db.prepare('SELECT status, outcome FROM play_rtdn_messages WHERE message_id = ?')
        .bind('real-d1-playcenter').first<{ status: string; outcome: string }>();
      expect(processed).toMatchObject({ status: 'processed', outcome: 'processed' });
      const events = await db.prepare('SELECT COUNT(*) AS count FROM subscription_events WHERE purchase_token = ?')
        .bind('new-monthly').first<{ count: number }>();
      expect(events?.count).toBe(1);
      const duplicate = await attempt();
      expect(duplicate.status).toBe(200);
      expect(getSubscriptionStatusMock).toHaveBeenCalledTimes(2);
      expect(acknowledgeSubscriptionPurchaseMock).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.dispose();
    }
  });
});

describe('subscription worker', () => {
  it.each(['verify', 'restore'] as const)(
    '%s returns the effective subscription when an older token expires',
    async (operation) => {
      const runtime = new Miniflare(convertV4MiniflareOptions({
        modules: true,
        script: 'export default {fetch(){return new Response("local-qa")}}',
        compatibilityDate: '2026-04-05',
        d1Databases: { DB: 'astrology-subscription-token-replacement' }
      }));
      try {
        const db = await runtime.getD1Database('DB');
        await db.exec([
          'CREATE TABLE users (id TEXT PRIMARY KEY, is_premium INTEGER NOT NULL DEFAULT 0, subscription_state TEXT, premium_expires_at TEXT, last_seen_at TEXT);',
          'CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL UNIQUE, product_id TEXT NOT NULL, status TEXT NOT NULL, starts_at TEXT NOT NULL, expires_at TEXT NOT NULL, auto_renewing INTEGER NOT NULL, cancel_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);',
          'CREATE TABLE subscription_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL);'
        ].join('\n'));
        const future = new Date(Date.now() + 7 * 86400_000).toISOString();
        const past = new Date(Date.now() - 86400_000).toISOString();
        await db.prepare(
          'INSERT INTO users (id, is_premium, subscription_state, premium_expires_at) VALUES (?, 1, ?, ?)'
        ).bind('user-1', 'active', future).run();
        const insert = db.prepare(
          'INSERT INTO subscriptions (id, user_id, purchase_token, product_id, status, starts_at, expires_at, auto_renewing, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        await insert.bind('old-id', 'user-1', 'old-token', 'premium_weekly', 'active', past, past, 0, past, past).run();
        await insert.bind('new-id', 'user-1', 'new-token', 'premium_weekly', 'active', past, future, 1, past, past).run();

        const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
        const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: true });
        verifySubscriptionPurchaseMock.mockResolvedValue({
          ...activeWeeklySubscription('old-token'),
          status: 'expired',
          expiresAt: past
        });
        const response = await createApp().request(
          `/api/v1/subscriptions/${operation}`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
            body: JSON.stringify({ purchase_token: 'old-token', product_id: 'premium_weekly' })
          },
          env
        );
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          is_premium: true,
          subscription_state: 'active',
          premium_expires_at: future
        });
        const stored = await db.prepare(
          'SELECT is_premium, subscription_state, premium_expires_at FROM users WHERE id = ?'
        ).bind('user-1').first<{ is_premium: number; subscription_state: string; premium_expires_at: string }>();
        expect(stored).toMatchObject({
          is_premium: 1,
          subscription_state: 'active',
          premium_expires_at: future
        });
        const oldStatus = await db.prepare(
          'SELECT status FROM subscriptions WHERE purchase_token = ?'
        ).bind('old-token').first<{ status: string }>();
        expect(oldStatus?.status).toBe('expired');

        // No other eligible purchase means the same authenticated endpoints
        // must deny Premium, even when the account previously had access.
        await db.prepare('DELETE FROM subscriptions WHERE purchase_token = ?')
          .bind('new-token').run();
        const expiredResponse = await createApp().request(
          `/api/v1/subscriptions/${operation}`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
            body: JSON.stringify({ purchase_token: 'old-token', product_id: 'premium_weekly' })
          },
          env
        );
        expect(expiredResponse.status).toBe(200);
        await expect(expiredResponse.json()).resolves.toMatchObject({
          is_premium: false,
          subscription_state: 'expired',
          premium_expires_at: past
        });
        const expiredStored = await db.prepare(
          'SELECT is_premium, subscription_state, premium_expires_at FROM users WHERE id = ?'
        ).bind('user-1').first<{ is_premium: number; subscription_state: string; premium_expires_at: string }>();
        expect(expiredStored).toMatchObject({
          is_premium: 0,
          subscription_state: 'expired',
          premium_expires_at: past
        });
      } finally {
        await runtime.dispose();
      }
    },
  );

  it('rolls back a failed renewal event against real local D1', async () => {
    const runtime = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("local-qa")}}',
      compatibilityDate: '2026-04-05',
      d1Databases: { DB: 'astrology-subscription-atomicity' }
    }));
    try {
      const db = await runtime.getD1Database('DB');
      await db.exec([
        'CREATE TABLE users (id TEXT PRIMARY KEY, is_premium INTEGER NOT NULL DEFAULT 0, subscription_state TEXT, premium_expires_at TEXT, last_seen_at TEXT);',
        'CREATE TABLE subscriptions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL UNIQUE, product_id TEXT NOT NULL, status TEXT NOT NULL, starts_at TEXT NOT NULL, expires_at TEXT NOT NULL, auto_renewing INTEGER NOT NULL, cancel_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);',
        'CREATE TABLE subscription_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, purchase_token TEXT NOT NULL, event_type TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL);',
        "INSERT INTO users (id) VALUES ('user-1');"
      ].join('\n'));
      const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
      const request = (path: 'verify' | 'restore') => createApp().request(
        `/api/v1/subscriptions/${path}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
          body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
        },
        env
      );

      verifySubscriptionPurchaseMock.mockResolvedValue(activeWeeklySubscription());
      expect((await request('verify')).status).toBe(200);
      expect((await db.prepare('SELECT is_premium FROM users WHERE id = ?').bind('user-1').first<{ is_premium: number }>())?.is_premium).toBe(1);
      expect((await db.prepare('SELECT COUNT(*) AS n FROM subscription_events').first<{ n: number }>())?.n).toBe(1);

      // Even when the preflight owner read races and returns stale null, the
      // transactional ownership guard must not transfer this token to another user.
      await db.prepare('INSERT INTO users (id) VALUES (?)').bind('user-2').run();
      const staleDb = {
        prepare(sql: string) {
          if (sql.includes('SELECT user_id FROM subscriptions WHERE purchase_token')) {
            return { bind: () => ({ first: async () => null }) };
          }
          return db.prepare(sql);
        },
        batch: (statements: D1PreparedStatement[]) => db.batch(statements)
      } as unknown as D1Database;
      const staleEnv = createTestEnv({ DB: staleDb, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const otherJwt = await signAppJwt(staleEnv, { userId: 'user-2', isPremium: false });
      const otherResponse = await createApp().request(
        '/api/v1/subscriptions/restore',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${otherJwt}`, 'content-type': 'application/json' },
          body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
        },
        staleEnv
      );
      expect(otherResponse.status).toBe(409);
      expect((await db.prepare('SELECT user_id FROM subscriptions').first<{ user_id: string }>())?.user_id).toBe('user-1');
      expect((await db.prepare('SELECT is_premium FROM users WHERE id = ?').bind('user-2').first<{ is_premium: number }>())?.is_premium).toBe(0);
      expect((await db.prepare('SELECT COUNT(*) AS n FROM subscription_events').first<{ n: number }>())?.n).toBe(1);

      await db.exec("CREATE TRIGGER abort_event BEFORE INSERT ON subscription_events BEGIN SELECT RAISE(ABORT, 'injected event failure'); END;");
      verifySubscriptionPurchaseMock.mockResolvedValue({ ...activeWeeklySubscription(), status: 'expired' });
      expect((await request('restore')).status).toBe(500);
      expect((await db.prepare('SELECT status FROM subscriptions').first<{ status: string }>())?.status).toBe('active');
      expect((await db.prepare('SELECT is_premium FROM users WHERE id = ?').bind('user-1').first<{ is_premium: number }>())?.is_premium).toBe(1);
      expect((await db.prepare('SELECT COUNT(*) AS n FROM subscription_events').first<{ n: number }>())?.n).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['/api/v1/subscriptions/verify', '/api/v1/subscriptions/restore'] as const)(
    '%s rolls back all writes when the final event insert fails',
    async (path) => {
      const { db, writes, getBatchCalls } = createRecordingDb({ failBatchAtIndex: 2 });
      const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
      verifySubscriptionPurchaseMock.mockResolvedValue(activeWeeklySubscription());

      const response = await createApp().request(
        path,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
          body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
        },
        env
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
      expect(getBatchCalls()).toBe(1);
      expect(writes).toHaveLength(0);
    }
  );

  it.each(['/api/v1/subscriptions/verify', '/api/v1/subscriptions/restore'] as const)(
    '%s rejects a failed D1 batch response even if it reports one changed row',
    async (path) => {
      const { db } = createRecordingDb();
      const failedDb = {
        ...db,
        async batch(_statements: D1PreparedStatement[]) {
          return Array.from({ length: 3 }, () => ({ success: false, meta: { changes: 1 } }));
        }
      } as unknown as D1Database;
      const env = createTestEnv({ DB: failedDb, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
      verifySubscriptionPurchaseMock.mockResolvedValue(activeWeeklySubscription());
      const response = await createApp().request(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
      }, env);
      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    }
  );

  it.each([
    ['denied', async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 6 }), 429, 'RATE_LIMITED'],
    ['unavailable', async () => { throw new Error('rate limiter unavailable'); }, 503, 'RATE_LIMIT_UNAVAILABLE']
  ])('fails closed before Play/subscription work when limiter is %s', async (_name, check, status, code) => {
    const { db, reads, writes } = createRecordingDb();
    const limiterCheck = vi.fn(check);
    const env = createTestEnv({ DB: db, RATE_LIMITER: createRateLimiterNamespace(limiterCheck) });
    const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
    const response = await createApp().request(
      '/api/v1/subscriptions/verify',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
      },
      env
    );
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    expect(limiterCheck).toHaveBeenCalledTimes(1);
    expect(verifySubscriptionPurchaseMock).not.toHaveBeenCalled();
    expect(reads.some((read) => read.sql.includes('SELECT user_id FROM subscriptions'))).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it.each([
    ['denied', async () => ({ allowed: false, remaining: 0, retryAfterSeconds: 8 }), 429, 'RATE_LIMITED'],
    ['unavailable', async () => { throw new Error('rate limiter unavailable'); }, 503, 'RATE_LIMIT_UNAVAILABLE']
  ])('fails closed before restore work when limiter is %s', async (_name, check, status, code) => {
    const { db, reads, writes } = createRecordingDb();
    const limiterCheck = vi.fn(check);
    const env = createTestEnv({ DB: db, RATE_LIMITER: createRateLimiterNamespace(limiterCheck) });
    const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
    const response = await createApp().request(
      '/api/v1/subscriptions/restore',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
      },
      env
    );
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toMatchObject({ error: { code } });
    if (status === 429) expect(response.headers.get('retry-after')).toBe('8');
    expect(limiterCheck).toHaveBeenCalledTimes(1);
    expect(verifySubscriptionPurchaseMock).not.toHaveBeenCalled();
    expect(reads.some((read) => read.sql.includes('SELECT user_id FROM subscriptions'))).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it('uses a distinct rate-limit class for restore and applies the per-user 5 per minute policy', async () => {
    const names: string[] = [];
    const checks: Array<{ limit: number; windowSeconds: number }> = [];
    const { db } = createRecordingDb();
    const env = createTestEnv({
      DB: db,
      PACKAGE_NAME: 'com.parsfilo.astrology',
      RATE_LIMITER: {
        getByName(name: string) {
          names.push(name);
          return {
            async check(input: { limit: number; windowSeconds: number }) {
              checks.push(input);
              return { allowed: true, remaining: 4, retryAfterSeconds: 0 };
            }
          };
        }
      } as unknown as ReturnType<typeof createTestEnv>['RATE_LIMITER']
    });
    const jwt = await signAppJwt(env, { userId: 'user-1', isPremium: false });
    verifySubscriptionPurchaseMock.mockResolvedValue(activeWeeklySubscription());
    const request = (path: 'verify' | 'restore') => createApp().request(
      `/api/v1/subscriptions/${path}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ purchase_token: 'weekly-purchase-token', product_id: 'premium_weekly' })
      },
      env
    );

    expect((await request('verify')).status).toBe(200);
    expect((await request('restore')).status).toBe(200);
    expect(checks).toEqual([
      { limit: 5, windowSeconds: 60 },
      { limit: 5, windowSeconds: 60 }
    ]);
    expect(names).toHaveLength(2);
    expect(names[0]).not.toBe(names[1]);
    expect(verifySubscriptionPurchaseMock).toHaveBeenCalledTimes(2);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    getSubscriptionStatusMock.mockReset();
    verifySubscriptionPurchaseMock.mockReset();
    acknowledgeSubscriptionPurchaseMock.mockReset();
    acknowledgeSubscriptionPurchaseMock.mockResolvedValue(undefined);
  });

  it('accepts a valid OIDC test notification without touching customer state', async () => {
    const verifier = acceptingVerifier();
    const { db, writes, batchWrites, claims } = createRtdnDb({ subscriptionOwner: null });
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const notification = playTestNotification();
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: verifier } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST',
        headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('test-message-1', notification))
      },
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, test: true });
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
    expect(batchWrites.some((write) => /subscriptions|UPDATE users|subscription_events/.test(write.sql))).toBe(false);
    expect(writes.some((write) => /subscriptions|UPDATE users|subscription_events/.test(write.sql))).toBe(false);
    expect(claims.get('test-message-1')).toMatchObject({ status: 'processed', outcome: 'test' });
  });

  it('rejects package mismatch before claim or Play lookup', async () => {
    const { db, writes } = createRtdnDb();
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST',
        headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('wrong-package-message', playTestNotification('com.other.app')))
      },
      env
    );

    expect(response.status).toBe(400);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
    expect(writes.some((write) => write.sql.includes('play_rtdn_messages'))).toBe(false);
  });

  it('processes a first subscription delivery once in one transactional batch', async () => {
    const { db, batchWrites, claims } = createRtdnDb();
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription());
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST',
        headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('subscription-message-1', playSubscriptionNotification()))
      },
      env
    );

    expect(response.status).toBe(200);
    expect(getSubscriptionStatusMock).toHaveBeenCalledTimes(1);
    expect(getSubscriptionStatusMock).toHaveBeenCalledWith(
      env, 'weekly-purchase-token', 'premium_weekly', 'com.parsfilo.astrology'
    );
    expect(batchWrites).toHaveLength(4);
    expect(batchWrites.map((write) => write.sql.replace(/\s+/g, ' ').trim())).toEqual([
      expect.stringContaining('INSERT INTO subscriptions'),
      expect.stringContaining('UPDATE users SET is_premium'),
      expect.stringContaining('INSERT INTO subscription_events'),
      expect.stringContaining('UPDATE play_rtdn_messages')
    ]);
    expect(claims.get('subscription-message-1')).toMatchObject({ status: 'processed', outcome: 'processed' });
  });

  it('returns retryable failure when the RTDN finalize batch reports unsuccessful D1 results', async () => {
    const { db, claims } = createRtdnDb();
    const failedDb = {
      ...db,
      async batch(statements: D1PreparedStatement[]) {
        return statements.map((_, index) => ({
          success: index !== statements.length - 1,
          meta: { changes: 1 }
        }));
      }
    } as unknown as D1Database;
    const env = createTestEnv({ DB: failedDb, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription());
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn', {
        method: 'POST',
        headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('failed-batch-message', playSubscriptionNotification()))
      }, env
    );
    expect(response.status).toBe(500);
    expect(claims.has('failed-batch-message')).toBe(false);
    expect(JSON.stringify(log.mock.calls)).toContain('retryable_failure');
  });

  it('reclaims an expired processing lease and completes the delivery under a new owner token', async () => {
    const notification = playSubscriptionNotification();
    const fingerprint = await testMessageFingerprint(notification);
    const { db, claims } = createRtdnDb({
      initialClaim: {
        message_id: 'stale-message', package_name: 'com.parsfilo.astrology',
        message_fingerprint: fingerprint, status: 'processing',
        lease_token: 'stale-owner', lease_expires_at: '2000-01-01T00:00:00.000Z'
      }
    });
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription());

    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('stale-message', notification))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );

    expect(response.status).toBe(200);
    expect(claims.get('stale-message')).toMatchObject({ status: 'processed', outcome: 'processed' });
    expect(claims.get('stale-message')?.lease_token).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('fences all customer writes when lease ownership is lost before the D1 batch', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { db, appliedBatchWrites, claims } = createRtdnDb({ stealLeaseBeforeBatch: true });
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription());

    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('lost-lease-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );

    expect(response.status).toBe(500);
    expect(appliedBatchWrites.filter((write) =>
      /subscriptions|UPDATE users|subscription_events/.test(write.sql)
    )).toHaveLength(0);
    expect(claims.get('lost-lease-message')).toMatchObject({
      status: 'processing', lease_token: 'other-worker-lease'
    });
    expect(errorSpy).toHaveBeenCalled();
    expect(JSON.stringify(logSpy.mock.calls)).toContain('retryable_failure');
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain('lost-lease-message');
  });

  it('acknowledges a processed duplicate without repeating Play lookup or writes', async () => {
    const notification = playSubscriptionNotification();
    const fingerprint = await testMessageFingerprint(notification);
    const { db, batchWrites } = createRtdnDb({
      initialClaim: {
        message_id: 'duplicate-message', package_name: 'com.parsfilo.astrology',
        message_fingerprint: fingerprint, status: 'processed', outcome: 'processed'
      }
    });
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('duplicate-message', notification))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(200);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
    expect(batchWrites).toHaveLength(0);
  });

  it('returns retryable non-2xx for a matching processing duplicate', async () => {
    const notification = playSubscriptionNotification();
    const fingerprint = await testMessageFingerprint(notification);
    const { db } = createRtdnDb({
      initialClaim: {
        message_id: 'processing-message', package_name: 'com.parsfilo.astrology',
        message_fingerprint: fingerprint, status: 'processing'
      }
    });
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('processing-message', notification))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(503);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
  });

  it('rejects same message ID with a different fingerprint before Play lookup', async () => {
    const { db } = createRtdnDb({
      initialClaim: {
        message_id: 'mismatch-message', package_name: 'com.parsfilo.astrology',
        message_fingerprint: 'different-fingerprint', status: 'processed'
      }
    });
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('mismatch-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(409);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
  });

  it('releases a claim after a transient Play lookup exception', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { db, claims } = createRtdnDb();
    getSubscriptionStatusMock.mockRejectedValue(new Error('transient play failure'));
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('retry-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(500);
    expect(claims.has('retry-message')).toBe(false);
    expect(consoleError).toHaveBeenCalled();
  });

  it('does not downgrade an invalid bearer to a valid legacy query secret', async () => {
    const verifier = vi.fn(async () => { throw new Error('invalid bearer'); }) as unknown as SubscriptionRouteDependencies['verifyPlayRtdnIdentity'];
    const { db } = createRtdnDb();
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: verifier } }).request(
      '/api/v1/webhooks/play-rtdn?token=play-secret',
      {
        method: 'POST', headers: { authorization: 'Bearer invalid-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('downgrade-message', playTestNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(403);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
  });

  it.each([
    ['query token', '/api/v1/webhooks/play-rtdn?token=play-secret', {}],
    ['legacy header', '/api/v1/webhooks/play-rtdn', { 'x-play-secret': 'play-secret' }]
  ])('rejects the historical %s path before payload validation', async (_name, path, extraHeaders) => {
    const { db, claims } = createRtdnDb({ subscriptionOwner: null });
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      path,
      {
        method: 'POST', headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(playPushEnvelope(`legacy-${_name}`, playTestNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(403);
    expect(claims.size).toBe(0);
    expect(getSubscriptionStatusMock).not.toHaveBeenCalled();
  });

  it('batches sync_pending event and message finalization when live state is unavailable', async () => {
    const { db, batchWrites, claims } = createRtdnDb();
    getSubscriptionStatusMock.mockResolvedValue(null);
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('pending-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, reconciliation: 'pending' });
    expect(batchWrites).toHaveLength(2);
    expect(batchWrites[0]?.sql).toContain('INSERT INTO subscription_events');
    expect(batchWrites[1]?.sql).toContain('UPDATE play_rtdn_messages');
    expect(claims.get('pending-message')).toMatchObject({ status: 'processed', outcome: 'reconciliation_pending' });
  });

  it('finalizes an unknown purchase as ignored when Play also has no state', async () => {
    const { db, claims } = createRtdnDb({ subscriptionOwner: null });
    getSubscriptionStatusMock.mockResolvedValue(null);
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('unknown-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(200);
    expect(claims.get('unknown-message')).toMatchObject({ status: 'processed', outcome: 'ignored_unknown_purchase' });
  });

  it('releases and returns retryable non-2xx when Play has state but no local owner', async () => {
    const { db, claims } = createRtdnDb({ subscriptionOwner: null });
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription());
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer oidc-test-token', 'content-type': 'application/json' },
        body: JSON.stringify(playPushEnvelope('owner-missing-message', playSubscriptionNotification()))
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(503);
    expect(claims.has('owner-missing-message')).toBe(false);
  });

  it.each(['premium_weekly', 'premium_monthly'] as const)(
    'resolves a new %s Play replacement token using the verified old token',
    async (productId) => {
      const { db, reads, batchWrites } = createRtdnDb({
        subscriptionOwner: null,
        subscriptionOwners: { 'old-token': 'user-1', 'new-token': null }
      });
      const subscription = activeWeeklySubscription('new-token');
      subscription.productId = productId;
      subscription.raw.lineItems = [{ productId, expiryTime: subscription.expiresAt }];
      subscription.raw.linkedPurchaseToken = 'old-token';
      getSubscriptionStatusMock.mockResolvedValue(subscription);
      const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
      const response = await sendSyntheticSubscriptionRtdn(
        env, 'replacement-' + productId, 'new-token', productId
      );

      expect(response.status).toBe(200);
      expect(reads.some(({ bindings }) => bindings[0] === 'old-token')).toBe(true);
      expect(batchWrites.some(({ bindings }) => bindings.includes('new-token') && bindings.includes(productId))).toBe(true);
      expect(acknowledgeSubscriptionPurchaseMock).not.toHaveBeenCalled();
    }
  );

  it('acknowledges a Play-center monthly resubscribe only after persisted entitlement', async () => {
    const { db, claims, batchWrites } = createRtdnDb({
      subscriptionOwner: null,
      subscriptionOwners: { 'expired-monthly': 'user-1', 'new-monthly': null }
    });
    const subscription = activeWeeklySubscription('new-monthly');
    subscription.productId = 'premium_monthly';
    subscription.raw.lineItems = [{ productId: 'premium_monthly', expiryTime: subscription.expiresAt }];
    subscription.raw.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_PENDING';
    subscription.raw.outOfAppPurchaseContext = { expiredPurchaseToken: 'expired-monthly' };
    getSubscriptionStatusMock.mockResolvedValue(subscription);
    acknowledgeSubscriptionPurchaseMock.mockImplementation(async () => {
      expect(claims.get('center-monthly')?.status).toBe('processed');
      expect(batchWrites.some(({ bindings }) => bindings.includes('new-monthly'))).toBe(true);
    });
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const response = await sendSyntheticSubscriptionRtdn(env, 'center-monthly', 'new-monthly', 'premium_monthly');

    expect(response.status).toBe(200);
    expect(acknowledgeSubscriptionPurchaseMock).toHaveBeenCalledExactlyOnceWith(
      env, 'new-monthly', 'premium_monthly', 'com.parsfilo.astrology'
    );
  });

  it('retries pending Play-center ACK on an already persisted RTDN delivery', async () => {
    const { db, claims } = createRtdnDb({
      subscriptionOwner: null,
      subscriptionOwners: { 'expired-weekly': 'user-1', 'new-weekly': null }
    });
    const subscription = activeWeeklySubscription('new-weekly');
    subscription.raw.outOfAppPurchaseContext = { expiredPurchaseToken: 'expired-weekly' };
    subscription.raw.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_PENDING';
    getSubscriptionStatusMock.mockResolvedValue(subscription);
    acknowledgeSubscriptionPurchaseMock.mockRejectedValueOnce(new Error('Play temporarily unavailable'))
      .mockResolvedValueOnce(undefined);
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const request = () => sendSyntheticSubscriptionRtdn(env, 'center-retry', 'new-weekly');
    const initial = await request();
    expect(initial.status).toBe(500);
    expect(claims.get('center-retry')?.status).toBe('processed');
    const retry = await request();
    expect(retry.status).toBe(200);
    expect(acknowledgeSubscriptionPurchaseMock).toHaveBeenCalledTimes(2);
  });

  it('rejects a replacement token whose Play-linked token belongs to another account', async () => {
    const { db, batchWrites, claims } = createRtdnDb({
      subscriptionOwner: null,
      subscriptionOwners: { 'old-owner-token': 'user-1', 'new-owner-token': 'user-2' }
    });
    const subscription = activeWeeklySubscription('new-owner-token');
    subscription.raw.linkedPurchaseToken = 'old-owner-token';
    getSubscriptionStatusMock.mockResolvedValue(subscription);
    const env = createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' });
    const response = await sendSyntheticSubscriptionRtdn(env, 'conflicting-owners', 'new-owner-token');

    expect(response.status).toBe(500);
    expect(claims.has('conflicting-owners')).toBe(false);
    expect(batchWrites).toHaveLength(0);
    expect(acknowledgeSubscriptionPurchaseMock).not.toHaveBeenCalled();
  });

  it('does not ACK a paid Play token without verified current or historical ownership', async () => {
    const { db, batchWrites } = createRtdnDb({ subscriptionOwner: null });
    const subscription = activeWeeklySubscription('unowned-weekly');
    subscription.raw.outOfAppPurchaseContext = { expiredPurchaseToken: 'unknown-old' };
    subscription.raw.acknowledgementState = 'ACKNOWLEDGEMENT_STATE_PENDING';
    getSubscriptionStatusMock.mockResolvedValue(subscription);
    const response = await sendSyntheticSubscriptionRtdn(
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' }), 'unknown-owner', 'unowned-weekly'
    );

    expect(response.status).toBe(503);
    expect(batchWrites).toHaveLength(0);
    expect(acknowledgeSubscriptionPurchaseMock).not.toHaveBeenCalled();
  });

  it('logs only bounded RTDN correlation fields', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { db } = createRtdnDb();
    getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription('sensitive-purchase-token'));
    const notification = playSubscriptionNotification('com.parsfilo.astrology', 'sensitive-purchase-token');
    const envelope = playPushEnvelope('sensitive-full-message-id', notification);
    const encodedData = envelope.message.data;
    const response = await createApp({ subscription: { verifyPlayRtdnIdentity: acceptingVerifier() } }).request(
      '/api/v1/webhooks/play-rtdn',
      {
        method: 'POST', headers: { authorization: 'Bearer sensitive-bearer-token', 'content-type': 'application/json' },
        body: JSON.stringify(envelope)
      },
      createTestEnv({ DB: db, PACKAGE_NAME: 'com.parsfilo.astrology' })
    );
    expect(response.status).toBe(200);
    expect(logSpy).toHaveBeenCalled();
    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).not.toContain('sensitive-bearer-token');
    expect(logged).not.toContain('play-secret');
    expect(logged).not.toContain('sensitive-purchase-token');
    expect(logged).not.toContain(encodedData);
    expect(logged).not.toContain('sensitive-full-message-id');
    expect(logged).not.toContain('play-rtdn-push@example-project.iam.gserviceaccount.com');
  });

  it('verifies and persists weekly subscriptions', async () => {
    await authenticatedSubscriptionRequest('/api/v1/subscriptions/verify', 'purchased');
  });

  it('restores and persists weekly subscriptions', async () => {
    await authenticatedSubscriptionRequest('/api/v1/subscriptions/restore', 'renewed');
  });

  it.each(['failed', 'incomplete'] as const)(
    'does not report a reconciled subscription when audit D1 batch is %s',
    async (outcome) => {
      const { db } = createRecordingDb({
        pendingRows: [{ purchase_token: 'synthetic-purchase-token', user_id: 'user-1' }]
      });
      const failedDb = {
        ...db,
        async batch(_statements: D1PreparedStatement[]) {
          return outcome === 'incomplete'
            ? [{ success: true, meta: { changes: 1 } }]
            : [{ success: true, meta: { changes: 1 } }, { success: false, meta: { changes: 0 } }];
        }
      } as unknown as D1Database;
      const env = createTestEnv({ DB: failedDb, PACKAGE_NAME: 'com.parsfilo.astrology' });
      getSubscriptionStatusMock.mockResolvedValue(activeWeeklySubscription('synthetic-purchase-token'));
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const response = await createApp().request(
          '/api/v1/admin/subscriptions/audit',
          { headers: { 'x-admin-secret': 'play-write-secret' } },
          env
        );
        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
      } finally {
        errorLog.mockRestore();
      }
    }
  );

  it('falls back from monthly to weekly during pending reconciliation audit', async () => {
    const { db, writes } = createRecordingDb({
      pendingRows: [{ purchase_token: 'weekly-purchase-token', user_id: 'user-1' }]
    });
    const env = createTestEnv({
      DB: db,
      PACKAGE_NAME: 'com.parsfilo.astrology'
    });
    getSubscriptionStatusMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(activeWeeklySubscription());

    const response = await createApp().request(
      '/api/v1/admin/subscriptions/audit',
      {
        headers: { 'x-admin-secret': 'play-write-secret' }
      },
      env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      audited: 1,
      results: [{ user_id: 'user-1', status: 'active' }]
    });
    expect(getSubscriptionStatusMock).toHaveBeenNthCalledWith(
      1,
      env,
      'weekly-purchase-token',
      'premium_monthly',
      'com.parsfilo.astrology'
    );
    expect(getSubscriptionStatusMock).toHaveBeenNthCalledWith(
      2,
      env,
      'weekly-purchase-token',
      'premium_weekly',
      'com.parsfilo.astrology'
    );
    expect(writes.some((write) => write.bindings.includes('premium_weekly'))).toBe(true);
  });
});
