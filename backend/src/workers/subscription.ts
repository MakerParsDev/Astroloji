import { Hono } from 'hono';

import { enforceStrictRateLimit, mapStrictRateLimitResult } from '@/services/rateLimit';
import { createPremiumProjectionStatement } from '@/services/subscriptionProjection';
import { verifyPlayRtdnIdentity } from '@/services/playRtdnAuth';
import {
  claimPlayRtdnMessage,
  createPlayRtdnFinalizeStatement,
  finalizePlayRtdnMessage,
  fingerprintPlayRtdnMessage,
  parsePlayRtdnEnvelope,
  releasePlayRtdnClaim,
  shortPlayRtdnMessageRef,
  type ParsedPlayRtdnMessage
} from '@/services/playRtdnDelivery';
import {
  acknowledgeSubscriptionPurchase,
  getSubscriptionStatus,
  hasPremiumEntitlement,
  listPlayReviews,
  listPlaySubscriptions,
  patchPlaySubscription,
  replyToPlayReview,
  verifySubscriptionPurchase
} from '@/services/playBilling';
import { requireAdminCapability, requirePlayWebhookAuth } from '@/middleware/auth';
import type {
  AppBindings,
  AppContext,
  GooglePlaySubscription,
  GooglePlaySubscriptionResponse,
  SubscriptionEventType,
  UserRow
} from '@/types';
import { validateSubscriptionBody } from '@/utils/validators';

function jsonError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

async function findSubscriptionOwner(db: D1Database, purchaseToken: string): Promise<string | null> {
  const row = (await db
    .prepare('SELECT user_id FROM subscriptions WHERE purchase_token = ?')
    .bind(purchaseToken)
    .first()) as { user_id: string } | null;
  return row?.user_id ?? null;
}

/**
 * Verified Play replacement / Play-center repurchase tokens refer to a prior
 * token. Recover the owner solely from purchase tokens already linked in D1.
 * Conflicting mappings fail closed rather than transferring entitlements.
 */
async function resolveVerifiedSubscriptionOwner(
  db: D1Database,
  purchaseToken: string,
  subscription: GooglePlaySubscription | null,
  directOwner: string | null
): Promise<string | null> {
  const previous = [
    subscription?.raw.linkedPurchaseToken,
    subscription?.raw.outOfAppPurchaseContext?.expiredPurchaseToken
  ].filter((token): token is string => Boolean(token?.trim()) && token !== purchaseToken);
  const owners = new Set(directOwner ? [directOwner] : []);
  for (const token of new Set(previous)) {
    const owner = await findSubscriptionOwner(db, token);
    if (owner) owners.add(owner);
  }
  if (owners.size > 1) throw new Error('Play subscription replacement owners disagree.');
  return owners.values().next().value ?? null;
}

function requiresPlayCenterAcknowledgement(subscription: GooglePlaySubscription): boolean {
  return Boolean(
    subscription.raw.outOfAppPurchaseContext &&
    subscription.raw.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING' &&
    hasPremiumEntitlement(subscription)
  );
}

async function finishPendingPlayCenterAcknowledgement(
  c: AppContext,
  messageId: string,
  fingerprint: string,
  subscription: GooglePlaySubscription
): Promise<void> {
  if (requiresPlayCenterAcknowledgement(subscription)) {
    await acknowledgeSubscriptionPurchase(
      c.env, subscription.purchaseToken, subscription.productId, c.env.PACKAGE_NAME
    );
  }
  // The provider ACK is an external operation: record completion after success.
  // Failed ACK keeps ack_pending so redelivery can retry without replaying D1.
  const complete = await c.env.DB.prepare(
    `UPDATE play_rtdn_messages SET outcome = 'processed'
     WHERE message_id = ? AND message_fingerprint = ?
       AND status = 'processed' AND outcome = 'ack_pending'`
  ).bind(messageId, fingerprint).run();
  if (complete.success !== true || Number(complete.meta?.changes ?? 0) !== 1) {
    throw new Error('Play out-of-app acknowledgement completion was not recorded.');
  }
}

async function findUserByPurchaseToken(db: D1Database, purchaseToken: string): Promise<string | null> {
  return findSubscriptionOwner(db, purchaseToken);
}

const SUBSCRIPTION_INSERT_SQL = `INSERT INTO subscriptions
  (id, user_id, purchase_token, product_id, status, starts_at, expires_at, auto_renewing, cancel_reason, created_at, updated_at)`;

const SUBSCRIPTION_UPSERT_SQL = `ON CONFLICT(purchase_token) DO UPDATE SET
  user_id = excluded.user_id, product_id = excluded.product_id, status = excluded.status,
  starts_at = excluded.starts_at, expires_at = excluded.expires_at,
  auto_renewing = excluded.auto_renewing, cancel_reason = excluded.cancel_reason,
  updated_at = excluded.updated_at`;

function createSubscriptionUpsertStatement(
  db: D1Database,
  userId: string,
  subscription: GooglePlaySubscription,
  now: string
): D1PreparedStatement {
  return db.prepare(
    `${SUBSCRIPTION_INSERT_SQL}
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ${SUBSCRIPTION_UPSERT_SQL}
     WHERE subscriptions.user_id = excluded.user_id`
  ).bind(
    crypto.randomUUID(), userId, subscription.purchaseToken, subscription.productId,
    subscription.status, subscription.startsAt, subscription.expiresAt,
    Number(subscription.autoRenewing), subscription.cancelReason, now, now
  );
}

function createPremiumStateStatement(
  db: D1Database,
  userId: string,
  subscription: GooglePlaySubscription,
  now: string
): D1PreparedStatement {
  return createPremiumProjectionStatement(db, {
    userId,
    now,
    fallbackStatus: subscription.status,
    fallbackExpiresAt: subscription.expiresAt,
    guardSql: 'EXISTS (SELECT 1 FROM subscriptions WHERE purchase_token = ? AND user_id = ?)',
    guardBindings: [subscription.purchaseToken, userId]
  });
}

function createSubscriptionEventStatement(
  db: D1Database,
  userId: string,
  purchaseToken: string,
  eventType: SubscriptionEventType,
  payload: unknown,
  now: string
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO subscription_events (id, user_id, purchase_token, event_type, payload, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM subscriptions WHERE purchase_token = ? AND user_id = ?)`
  ).bind(crypto.randomUUID(), userId, purchaseToken, eventType, JSON.stringify(payload), now, purchaseToken, userId);
}

async function processSubscription(
  db: D1Database,
  userId: string,
  subscription: GooglePlaySubscription,
  eventType: SubscriptionEventType,
  payload: unknown
) {
  const now = new Date().toISOString();
  // A failed event write must not leave a subscription or premium state partially updated.
  const results = await db.batch([
    createSubscriptionUpsertStatement(db, userId, subscription, now),
    createPremiumStateStatement(db, userId, subscription, now),
    createSubscriptionEventStatement(db, userId, subscription.purchaseToken, eventType, payload, now)
  ]);
  if (results.length !== 3 || results.some((result) => result.success !== true)) {
    throw new Error('Subscription D1 batch was not confirmed.');
  }
  return (results[0].meta.changes ?? 0) === 1;
}

interface PlayRtdnLeaseGuard {
  messageId: string;
  fingerprint: string;
  leaseToken: string;
  checkedAt: string;
}

const RTDN_LEASE_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM play_rtdn_messages
  WHERE message_id = ?
    AND message_fingerprint = ?
    AND lease_token = ?
    AND status = 'processing'
    AND lease_expires_at > ?
)`;

function createRtdnSubscriptionUpsertStatement(
  db: D1Database,
  userId: string,
  subscription: GooglePlaySubscription,
  now: string,
  guard: PlayRtdnLeaseGuard
): D1PreparedStatement {
  return db.prepare(
    `${SUBSCRIPTION_INSERT_SQL}
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${RTDN_LEASE_EXISTS_SQL}
     ${SUBSCRIPTION_UPSERT_SQL}`
  ).bind(
    crypto.randomUUID(), userId, subscription.purchaseToken, subscription.productId,
    subscription.status, subscription.startsAt, subscription.expiresAt,
    Number(subscription.autoRenewing), subscription.cancelReason, now, now,
    guard.messageId, guard.fingerprint, guard.leaseToken, guard.checkedAt
  );
}

function createRtdnPremiumStateStatement(
  db: D1Database,
  userId: string,
  subscription: GooglePlaySubscription,
  now: string,
  guard: PlayRtdnLeaseGuard
): D1PreparedStatement {
  return createPremiumProjectionStatement(db, {
    userId,
    now,
    fallbackStatus: subscription.status,
    fallbackExpiresAt: subscription.expiresAt,
    guardSql: RTDN_LEASE_EXISTS_SQL,
    guardBindings: [guard.messageId, guard.fingerprint, guard.leaseToken, guard.checkedAt]
  });
}

function createRtdnSubscriptionEventStatement(
  db: D1Database,
  userId: string,
  purchaseToken: string,
  eventType: SubscriptionEventType,
  payload: unknown,
  createdAt: string,
  guard: PlayRtdnLeaseGuard
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO subscription_events (id, user_id, purchase_token, event_type, payload, created_at)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE ${RTDN_LEASE_EXISTS_SQL}`
  ).bind(
    crypto.randomUUID(), userId, purchaseToken, eventType, JSON.stringify(payload), createdAt,
    guard.messageId, guard.fingerprint, guard.leaseToken, guard.checkedAt
  );
}

function decodedPlayRtdnPayload(parsed: ParsedPlayRtdnMessage): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(parsed.decodedBytes));
}

async function runRtdnBatch(
  db: D1Database,
  statements: D1PreparedStatement[]
): Promise<boolean> {
  const results = await db.batch(statements);
  if (results.length !== statements.length || results.some((result) => result.success !== true)) {
    throw new Error('Play RTDN D1 batch was not confirmed.');
  }
  return Number(results.at(-1)?.meta?.changes ?? 0) === 1;
}

type PlayRtdnLogOutcome =
  | 'processed'
  | 'test'
  | 'duplicate'
  | 'reconciliation_pending'
  | 'ignored_unknown_purchase'
  | 'retryable_failure'
  | 'rejected';

async function logPlayRtdnOutcome(input: {
  requestId: string;
  messageId?: string;
  auth: 'oidc' | 'legacy' | 'rejected';
  packageMatch: boolean;
  notificationClass: 'subscription' | 'test' | 'invalid';
  outcome: PlayRtdnLogOutcome;
}) {
  const messageRef = input.messageId
    ? await shortPlayRtdnMessageRef(input.messageId)
    : undefined;
  console.log({
    event: 'play_rtdn',
    requestId: input.requestId,
    ...(messageRef ? { messageRef } : {}),
    auth: input.auth,
    packageMatch: input.packageMatch,
    notificationClass: input.notificationClass,
    outcome: input.outcome
  });
}

function mapPlayEventType(notificationType: number | string): SubscriptionEventType | null {
  switch (notificationType) {
    case 'SUBSCRIPTION_PURCHASED':
    case 4:
      return 'purchased';
    case 'SUBSCRIPTION_RENEWED':
    case 2:
      return 'renewed';
    case 'SUBSCRIPTION_CANCELED':
    case 3:
      return 'cancelled';
    case 'SUBSCRIPTION_EXPIRED':
    case 13:
      return 'expired';
    case 'SUBSCRIPTION_PAUSED':
    case 10:
      return 'paused';
    case 'SUBSCRIPTION_RESTARTED':
    case 7:
      return 'restarted';
    default:
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isNotificationType(value: unknown): value is number | string {
  return typeof value === 'number' || typeof value === 'string';
}

export function decodeWebhookPayload(payload: unknown): unknown {
  if (
    isRecord(payload) &&
    'message' in payload &&
    isRecord(payload.message) &&
    'data' in payload.message &&
    typeof payload.message.data === 'string'
  ) {
    try {
      return JSON.parse(atob(payload.message.data));
    } catch {
      return payload;
    }
  }
  return payload;
}

export function extractSubscriptionNotification(payload: unknown): {
  purchaseToken?: string;
  productId?: string;
  notificationType?: number | string;
} {
  if (!isRecord(payload)) {
    return {};
  }

  const source = isRecord(payload.subscriptionNotification)
    ? payload.subscriptionNotification
    : payload;

  return {
    purchaseToken: typeof source.purchaseToken === 'string' ? source.purchaseToken : undefined,
    productId: typeof source.subscriptionId === 'string' ? source.subscriptionId : undefined,
    notificationType: isNotificationType(source.notificationType) ? source.notificationType : undefined
  };
}

export function buildFallbackSubscriptionResponse(
  productId: string,
  purchaseToken: string,
  occurredAt: string
): GooglePlaySubscriptionResponse {
  return {
    linkedPurchaseToken: purchaseToken,
    startTime: occurredAt,
    lineItems: [
      {
        productId,
        expiryTime: occurredAt
      }
    ]
  };
}

export function buildPendingReconciliationPayload(
  eventType: SubscriptionEventType,
  payload: unknown
): Record<string, unknown> {
  return {
    event_type: eventType,
    reconciliation: 'pending',
    payload
  };
}

export interface SubscriptionRouteDependencies {
  verifyPlayRtdnIdentity: typeof verifyPlayRtdnIdentity;
}

const defaultSubscriptionRouteDependencies: SubscriptionRouteDependencies = {
  verifyPlayRtdnIdentity
};

async function verifyAndPersistSubscription(c: AppContext, eventType: 'purchased' | 'renewed') {
  const userId = c.get('auth').userId;
  const body = validateSubscriptionBody(await c.req.json());
  const ownerId = await findSubscriptionOwner(c.env.DB, body.purchase_token);
  if (ownerId && ownerId !== userId) {
    return jsonError(409, 'PURCHASE_TOKEN_CONFLICT', 'Purchase token belongs to another user.');
  }

  const subscription = await verifySubscriptionPurchase(
    c.env,
    body.purchase_token,
    body.product_id,
    c.env.PACKAGE_NAME
  );

  if (!subscription) {
    return jsonError(400, 'INVALID_PURCHASE', 'Purchase token could not be verified.');
  }

  if (!(await processSubscription(c.env.DB, userId, subscription, eventType, body))) {
    return jsonError(409, 'PURCHASE_TOKEN_CONFLICT', 'Purchase token belongs to another user.');
  }
  // An old Play token can be expired while a replacement is still active.
  // Return the account's effective state written by the transactional
  // projection, not the status of only the submitted purchase token.
  const current = await c.env.DB.prepare(
    'SELECT is_premium, subscription_state, premium_expires_at FROM users WHERE id = ?'
  ).bind(userId).first<Pick<UserRow, 'is_premium' | 'subscription_state' | 'premium_expires_at'>>();
  if (!current) {
    throw new Error('Subscription projection is missing after verification.');
  }
  return c.json({
    is_premium: current.is_premium === 1 && hasPremiumEntitlement({
      status: current.subscription_state,
      expiresAt: current.premium_expires_at ?? ''
    }),
    subscription_state: current.subscription_state,
    premium_expires_at: current.premium_expires_at,
    product_id: subscription.productId
  });
}

export function registerSubscriptionRoutes(
  app: Hono<AppBindings>,
  dependencies: SubscriptionRouteDependencies = defaultSubscriptionRouteDependencies
) {
  app.post('/subscriptions/verify', async (c) => {
    const userId = c.get('auth').userId;
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(c.env, 'subscription-verify', userId, 5, 60)
    );
    if (rateLimitFailure) return rateLimitFailure;

    return verifyAndPersistSubscription(c, 'purchased');
  });

  app.post('/subscriptions/restore', async (c) => {
    const userId = c.get('auth').userId;
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(c.env, 'subscription-restore', userId, 5, 60)
    );
    if (rateLimitFailure) return rateLimitFailure;

    return verifyAndPersistSubscription(c, 'renewed');
  });

  app.post('/webhooks/play-rtdn', async (c) => {
    const requestId = c.get('requestId');
    const authResult = await requirePlayWebhookAuth(c, dependencies.verifyPlayRtdnIdentity);
    if (authResult instanceof Response) {
      await logPlayRtdnOutcome({
        requestId,
        auth: 'rejected',
        packageMatch: false,
        notificationClass: 'invalid',
        outcome: 'rejected'
      });
      return authResult;
    }

    let parsed: ParsedPlayRtdnMessage;
    try {
      parsed = parsePlayRtdnEnvelope(await c.req.json());
    } catch {
      await logPlayRtdnOutcome({
        requestId,
        auth: authResult.method,
        packageMatch: false,
        notificationClass: 'invalid',
        outcome: 'rejected'
      });
      return jsonError(400, 'INVALID_WEBHOOK', 'Webhook payload is invalid.');
    }

    if (parsed.packageName !== c.env.PACKAGE_NAME) {
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: false,
        notificationClass: parsed.kind,
        outcome: 'rejected'
      });
      return jsonError(400, 'INVALID_WEBHOOK', 'Webhook package identity is invalid.');
    }

    const eventType =
      parsed.kind === 'subscription' ? mapPlayEventType(parsed.notificationType) : null;
    if (parsed.kind === 'subscription' && !eventType) {
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: true,
        notificationClass: parsed.kind,
        outcome: 'rejected'
      });
      return jsonError(400, 'INVALID_WEBHOOK', 'Webhook subscription event is unsupported.');
    }

    const fingerprint = await fingerprintPlayRtdnMessage(parsed.packageName, parsed.decodedBytes);
    const leaseToken = crypto.randomUUID();
    const claimStartedAt = new Date().toISOString();
    const claimResult = await claimPlayRtdnMessage(c.env.DB, {
      messageId: parsed.messageId,
      packageName: parsed.packageName,
      fingerprint,
      notificationType: String(parsed.notificationType),
      leaseToken,
      receivedAt: claimStartedAt
    });

    if (claimResult === 'duplicate_processed') {
      // Ordinary redeliveries do not call Play again. Only a persisted
      // acknowledgement debt from an out-of-app purchase warrants a retry.
      const pending = parsed.kind === 'subscription'
        ? await c.env.DB.prepare(
          `SELECT outcome FROM play_rtdn_messages
           WHERE message_id = ? AND message_fingerprint = ? AND status = 'processed'`
        ).bind(parsed.messageId, fingerprint).first<{ outcome: string | null }>()
        : null;
      if (pending?.outcome === 'ack_pending' && parsed.kind === 'subscription') {
        const owner = await findSubscriptionOwner(c.env.DB, parsed.purchaseToken);
        if (!owner) throw new Error('Play out-of-app acknowledgement owner disappeared.');
        const current = await getSubscriptionStatus(
          c.env, parsed.purchaseToken, parsed.productId, c.env.PACKAGE_NAME
        );
        if (!current) throw new Error('Play out-of-app acknowledgement status unavailable.');
        await finishPendingPlayCenterAcknowledgement(c, parsed.messageId, fingerprint, current);
      }
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: true,
        notificationClass: parsed.kind,
        outcome: 'duplicate'
      });
      return c.json({ ok: true, duplicate: true });
    }
    if (claimResult === 'duplicate_processing') {
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: true,
        notificationClass: parsed.kind,
        outcome: 'retryable_failure'
      });
      return jsonError(503, 'RTDN_IN_PROGRESS', 'Webhook delivery is still processing.');
    }
    if (claimResult === 'mismatch') {
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: true,
        notificationClass: parsed.kind,
        outcome: 'rejected'
      });
      return jsonError(409, 'RTDN_REPLAY_MISMATCH', 'Webhook delivery identity does not match.');
    }

    let claimOpen = true;
    let retryableFailureLogged = false;
    try {
      if (parsed.kind === 'test') {
        await finalizePlayRtdnMessage(c.env.DB, parsed.messageId, fingerprint, leaseToken, 'test');
        claimOpen = false;
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: 'test',
          outcome: 'test'
        });
        return c.json({ ok: true, test: true });
      }

      const payload = decodedPlayRtdnPayload(parsed);
      const directOwner = await findUserByPurchaseToken(c.env.DB, parsed.purchaseToken);
      const liveSubscription = await getSubscriptionStatus(
        c.env,
        parsed.purchaseToken,
        parsed.productId,
        c.env.PACKAGE_NAME
      );
      const userId = await resolveVerifiedSubscriptionOwner(
        c.env.DB, parsed.purchaseToken, liveSubscription, directOwner
      );

      if (!userId && !liveSubscription) {
        await finalizePlayRtdnMessage(
          c.env.DB,
          parsed.messageId,
          fingerprint,
          leaseToken,
          'ignored_unknown_purchase'
        );
        claimOpen = false;
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: 'subscription',
          outcome: 'ignored_unknown_purchase'
        });
        return c.json({ ok: true });
      }

      if (!userId) {
        await releasePlayRtdnClaim(c.env.DB, parsed.messageId, fingerprint, leaseToken);
        claimOpen = false;
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: 'subscription',
          outcome: 'retryable_failure'
        });
        return jsonError(503, 'RTDN_OWNER_PENDING', 'Webhook subscription owner is not available.');
      }

      const now = new Date().toISOString();
      const leaseGuard: PlayRtdnLeaseGuard = {
        messageId: parsed.messageId,
        fingerprint,
        leaseToken,
        checkedAt: now
      };
      if (!liveSubscription) {
        const finalized = await runRtdnBatch(c.env.DB, [
          createRtdnSubscriptionEventStatement(
            c.env.DB,
            userId,
            parsed.purchaseToken,
            'sync_pending',
            buildPendingReconciliationPayload(eventType!, payload),
            now,
            leaseGuard
          ),
          createPlayRtdnFinalizeStatement(
            c.env.DB,
            parsed.messageId,
            fingerprint,
            leaseToken,
            'reconciliation_pending',
            now
          )
        ]);
        claimOpen = false;
        if (!finalized) {
          // A zero-row finalize is a consistency alarm, not a rollback trigger.
          // Customer-state statements are fenced by the same lease and therefore
          // also apply zero rows after ownership is lost or the lease expires.
          await logPlayRtdnOutcome({
            requestId,
            messageId: parsed.messageId,
            auth: authResult.method,
            packageMatch: true,
            notificationClass: 'subscription',
            outcome: 'retryable_failure'
          });
          retryableFailureLogged = true;
          throw new Error('Play RTDN transactional finalize guard did not match.');
        }
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: 'subscription',
          outcome: 'reconciliation_pending'
        });
        return c.json({ ok: true, reconciliation: 'pending' });
      }

      const finalized = await runRtdnBatch(c.env.DB, [
        createRtdnSubscriptionUpsertStatement(c.env.DB, userId, liveSubscription, now, leaseGuard),
        createRtdnPremiumStateStatement(c.env.DB, userId, liveSubscription, now, leaseGuard),
        createRtdnSubscriptionEventStatement(
          c.env.DB,
          userId,
          liveSubscription.purchaseToken,
          eventType!,
          payload,
          now,
          leaseGuard
        ),
        createPlayRtdnFinalizeStatement(
          c.env.DB,
          parsed.messageId,
          fingerprint,
          leaseToken,
          requiresPlayCenterAcknowledgement(liveSubscription) ? 'ack_pending' : 'processed',
          now
        )
      ]);
      claimOpen = false;
      if (!finalized) {
        // A zero-row finalize is a consistency alarm, not a rollback trigger.
        // Customer-state statements are fenced by the same lease and therefore
        // also apply zero rows after ownership is lost or the lease expires.
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: 'subscription',
          outcome: 'retryable_failure'
        });
        retryableFailureLogged = true;
        throw new Error('Play RTDN transactional finalize guard did not match.');
      }
      // Provider ACK follows durable D1 persistence. Its debt is tracked in
      // outcome so a retried Pub/Sub delivery does not reapply customer writes.
      if (requiresPlayCenterAcknowledgement(liveSubscription)) {
        await finishPendingPlayCenterAcknowledgement(
          c, parsed.messageId, fingerprint, liveSubscription
        );
      }
      await logPlayRtdnOutcome({
        requestId,
        messageId: parsed.messageId,
        auth: authResult.method,
        packageMatch: true,
        notificationClass: 'subscription',
        outcome: 'processed'
      });
      return c.json({ ok: true });
    } catch {
      if (claimOpen) {
        await releasePlayRtdnClaim(c.env.DB, parsed.messageId, fingerprint, leaseToken);
      }
      if (!retryableFailureLogged) {
        await logPlayRtdnOutcome({
          requestId,
          messageId: parsed.messageId,
          auth: authResult.method,
          packageMatch: true,
          notificationClass: parsed.kind,
          outcome: 'retryable_failure'
        });
      }
      throw new Error('Play RTDN processing failed.');
    }
  });
}

export function registerSubscriptionAdminRoutes(app: Hono<AppBindings>) {
  app.get(
    '/admin/play/subscriptions',
    requireAdminCapability('play-read', 'play.subscription_list'),
    async (c) => {
    const packageName = c.req.query('package_name') ?? c.env.PACKAGE_NAME;
    const subscriptions = await listPlaySubscriptions(c.env, packageName);
    return c.json({
      ok: true,
      package_name: packageName,
      subscriptions
    });
    }
  );

  app.patch(
    '/admin/play/subscriptions/:productId',
    requireAdminCapability('play-write', 'play.subscription_update'),
    async (c) => {
    const productId = c.req.param('productId');
    const body = (await c.req.json()) as {
      apply?: boolean;
      package_name?: string;
      regions?: Array<{
        region_code: string;
        currency_code: string;
        price_micros: string;
      }>;
    };

    if (!body.regions?.length) {
      return jsonError(400, 'INVALID_REQUEST', 'At least one regional pricing config is required.');
    }

    const packageName = body.package_name ?? c.env.PACKAGE_NAME;
    const apply = body.apply === true;
    if (!apply) {
      return c.json({
        ok: true,
        dry_run: true,
        product_id: productId,
        package_name: packageName,
        regions: body.regions
      });
    }

    const result = await patchPlaySubscription(c.env, packageName, productId, {
      package_name: packageName,
      regions: body.regions
    });
    return c.json({
      ok: true,
      dry_run: false,
      product_id: productId,
      package_name: packageName,
      result
    });
    }
  );

  app.get(
    '/admin/subscriptions/audit',
    requireAdminCapability('play-write', 'play.subscription_audit'),
    async (c) => {
    const pending = (await c.env.DB
      .prepare(
        `SELECT DISTINCT purchase_token, user_id
         FROM subscription_events
         WHERE event_type = 'sync_pending'
         AND created_at > datetime('now', '-30 days')`
      )
      .all()) as {
      results?: Array<{
        purchase_token: string;
        user_id: string;
      }>;
    };

    const results = [];
    for (const row of pending.results ?? []) {
      const live =
        (await getSubscriptionStatus(
          c.env,
          row.purchase_token,
          'premium_monthly',
          c.env.PACKAGE_NAME
        )) ??
        (await getSubscriptionStatus(
          c.env,
          row.purchase_token,
          'premium_weekly',
          c.env.PACKAGE_NAME
        ));

      if (live) {
        const now = new Date().toISOString();
        const statements = [
          createSubscriptionUpsertStatement(c.env.DB, row.user_id, live, now),
          createPremiumStateStatement(c.env.DB, row.user_id, live, now)
        ];
        const writeResults = await c.env.DB.batch(statements);
        if (writeResults.length !== statements.length || writeResults.some((result) => result.success !== true)) {
          throw new Error('Subscription audit D1 batch was not confirmed.');
        }
      }

      results.push({
        user_id: row.user_id,
        purchase_token: row.purchase_token,
        status: live?.status ?? 'not_found'
      });
    }

    return c.json({
      ok: true,
      audited: results.length,
      results
    });
    }
  );

  app.get(
    '/admin/play/reviews',
    requireAdminCapability('play-read', 'play.review_list'),
    async (c) => {
    const packageName = c.req.query('package_name') ?? c.env.PACKAGE_NAME;
    const maxResults = Number(c.req.query('max_results') ?? '20');
    const reviews = await listPlayReviews(c.env, packageName, Number.isFinite(maxResults) ? maxResults : 20);
    return c.json({
      ok: true,
      package_name: packageName,
      reviews
    });
    }
  );

  app.post(
    '/admin/play/reviews/:reviewId/reply',
    requireAdminCapability('play-write', 'play.review_reply'),
    async (c) => {
    const reviewId = c.req.param('reviewId');
    const body = (await c.req.json()) as {
      apply?: boolean;
      package_name?: string;
      reply_text?: string;
    };
    if (!body.reply_text?.trim()) {
      return jsonError(400, 'INVALID_REQUEST', 'reply_text is required.');
    }

    const packageName = body.package_name ?? c.env.PACKAGE_NAME;
    const apply = body.apply === true;
    if (!apply) {
      return c.json({
        ok: true,
        dry_run: true,
        review_id: reviewId,
        package_name: packageName,
        reply_text: body.reply_text
      });
    }

    const result = await replyToPlayReview(c.env, packageName, reviewId, body.reply_text);
    return c.json({
      ok: true,
      dry_run: false,
      review_id: reviewId,
      package_name: packageName,
      result
    });
    }
  );
}
