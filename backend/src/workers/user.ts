import { Hono } from 'hono';

import { enforceStrictRateLimit, mapStrictRateLimitResult } from '@/services/rateLimit';
import { hasPremiumEntitlement } from '@/services/playBilling';
import { deleteFirebaseUser, isFirebaseAccountDeletionError } from '@/services/firebaseAuth';
import type {
  AppBindings,
  FcmTokenRow,
  NotificationTargetType,
  Platform,
  RegisterRequest,
  UpdateUserRequest,
  UserProfileResponse,
  UserRow
} from '@/types';
import { signAppJwt, verifyFirebaseIdToken } from '@/utils/jwt';
import {
  validateRegisterBody,
  validateUpdateUserBody
} from '@/utils/validators';

function jsonError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

async function getUserByFirebaseUid(db: D1Database, firebaseUid: string): Promise<UserRow | null> {
  return (await db
    .prepare('SELECT * FROM users WHERE firebase_uid = ?')
    .bind(firebaseUid)
    .first()) as UserRow | null;
}

async function getUserById(db: D1Database, userId: string): Promise<UserRow | null> {
  return (await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first()) as UserRow | null;
}

async function getUserToken(db: D1Database, userId: string): Promise<FcmTokenRow | null> {
  return (await db
    .prepare('SELECT * FROM fcm_tokens WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1')
    .bind(userId)
    .first()) as FcmTokenRow | null;
}

function resolveNotificationTarget(
  body: Pick<RegisterRequest | UpdateUserRequest, 'fcm_token' | 'firebase_installation_id'>
): { value: string; type: NotificationTargetType } | null {
  if (body.firebase_installation_id) {
    return { value: body.firebase_installation_id, type: 'fid' };
  }
  if (body.fcm_token) {
    return { value: body.fcm_token, type: 'token' };
  }
  return null;
}

async function upsertNotificationTarget(
  db: D1Database,
  args: {
    userId: string;
    value: string;
    targetType: NotificationTargetType;
    notificationEnabled?: boolean;
    notificationHour: number;
    platform: Platform;
  }
) {
  const now = new Date().toISOString();
  const removed = await db
    .prepare(
      `DELETE FROM fcm_tokens
       WHERE user_id = ? AND platform = ? AND target_type <> ?`
    )
    .bind(args.userId, args.platform, args.targetType)
    .run();
  if (removed.success !== true) return false;

  const existing = (await db
    .prepare('SELECT id FROM fcm_tokens WHERE token = ? AND target_type = ?')
    .bind(args.value, args.targetType)
    .first()) as { id: string } | null;

  if (existing) {
    const updated = await db
      .prepare(
        `UPDATE fcm_tokens
         SET user_id = ?, platform = ?, notification_enabled = COALESCE(?, notification_enabled), notification_hour = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        args.userId,
        args.platform,
        typeof args.notificationEnabled === 'boolean' ? Number(args.notificationEnabled) : null,
        args.notificationHour,
        now,
        existing.id
      )
      .run();
    return updated.success === true;
  }

  const inserted = await db
    .prepare(
      `INSERT INTO fcm_tokens (id, user_id, token, target_type, platform, notification_enabled, notification_hour, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      args.userId,
      args.value,
      args.targetType,
      args.platform,
      typeof args.notificationEnabled === 'boolean' ? Number(args.notificationEnabled) : 1,
      args.notificationHour,
      now,
      now
    )
    .run();
  return inserted.success === true;
}

async function deleteKvKeysByPrefix(cache: KVNamespace, prefix: string): Promise<void> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();

  do {
    const page = await cache.list({
      prefix,
      ...(cursor ? { cursor } : {})
    });
    await Promise.all(page.keys.map((key) => cache.delete(key.name)));

    if (page.list_complete) {
      return;
    }
    if (!page.cursor || seenCursors.has(page.cursor)) {
      throw new Error('KV listing has no new continuation cursor.');
    }
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  } while (cursor);
}

async function deleteR2KeysByPrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();

  do {
    const page = await bucket.list({
      prefix,
      ...(cursor ? { cursor } : {})
    });
    await Promise.all(page.objects.map((object) => bucket.delete(object.key)));

    if (!page.truncated) {
      return;
    }
    if (!page.cursor || seenCursors.has(page.cursor)) {
      throw new Error('R2 listing has no new continuation cursor.');
    }
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  } while (cursor);
}

async function deleteUserData(env: AppBindings['Bindings'], userId: string): Promise<void> {
  const statements = [
    env.DB.prepare('DELETE FROM subscription_events WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM user_events WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM reward_challenges WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM fcm_tokens WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM subscriptions WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM user_birth_data WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM credit_ledger WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM mood_logs WHERE user_id = ?').bind(userId),
    env.DB.prepare('DELETE FROM friendships WHERE user_a = ? OR user_b = ?').bind(userId, userId),
    env.DB.prepare('DELETE FROM invite_codes WHERE owner_user_id = ?').bind(userId),
    env.DB
      .prepare('UPDATE invite_codes SET redeemed_by = NULL, redeemed_at = NULL WHERE redeemed_by = ?')
      .bind(userId),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId),
    env.DB.prepare('DELETE FROM account_deletion_jobs WHERE user_id = ?').bind(userId)
  ];
  const results = await env.DB.batch(statements);
  if (results.length !== statements.length || results.some((result) => result.success !== true)) {
    throw new Error('Account deletion D1 batch was not confirmed.');
  }
}

/**
 * Persists consent to deletion before Firebase is irreversibly removed. The
 * hourly Worker Cron replays this intent if the request terminates or the
 * app JWT expires before the final D1 transaction can finish.
 */
async function persistDeletionIntent(db: D1Database, userId: string, firebaseUid: string) {
  const now = new Date().toISOString();
  const result = await db.prepare(
    `INSERT OR IGNORE INTO account_deletion_jobs (user_id, firebase_uid, created_at, next_attempt_at)
     VALUES (?, ?, ?, ?)`
  ).bind(userId, firebaseUid, now, now).run();
  if (result.success !== true) {
    throw new Error('Account deletion intent could not be persisted.');
  }
  // The insert is intentionally idempotent. Verify the durable row, including
  // its Firebase identity, before any irreversible external deletion occurs.
  const intent = await db.prepare(
    'SELECT firebase_uid FROM account_deletion_jobs WHERE user_id = ?'
  ).bind(userId).first<{ firebase_uid: string }>();
  if (intent?.firebase_uid !== firebaseUid) {
    throw new Error('Account deletion intent readback was not confirmed.');
  }
}

/** A bounded, idempotent reconciliation of durable deletion intents. */
export async function reconcileAccountDeletions(env: AppBindings['Bindings']): Promise<void> {
  const pending = await env.DB.prepare(
    `SELECT user_id, firebase_uid, attempts FROM account_deletion_jobs
     WHERE next_attempt_at <= ? ORDER BY next_attempt_at, created_at LIMIT ?`
  ).bind(new Date().toISOString(), 25)
    .all<{ user_id: string; firebase_uid: string; attempts: number }>();
  if (pending.success !== true) {
    throw new Error('Account deletion queue query was not confirmed.');
  }

  for (const job of pending.results ?? []) {
    try {
      await deleteKvKeysByPrefix(env.CACHE, `reward:${job.user_id}:`);
      await deleteR2KeysByPrefix(env.CONTENT, `deep-reading/${job.user_id}/`);
      await deleteFirebaseUser(env, job.firebase_uid);
      // The final batch atomically removes user data and the pending intent.
      await deleteUserData(env, job.user_id);
    } catch {
      // Defer repeated failures so one permanently failing batch of jobs cannot
      // starve newer deletion requests. The existing Cron runs hourly.
      const hours = Math.min(2 ** Math.min(job.attempts, 4), 12);
      const nextAttemptAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
      try {
        const retryUpdate = await env.DB.prepare(
          'UPDATE account_deletion_jobs SET attempts = attempts + 1, next_attempt_at = ? WHERE user_id = ?'
        ).bind(nextAttemptAt, job.user_id).run();
        if (retryUpdate.success !== true) {
          throw new Error('Account deletion retry scheduling was not confirmed.');
        }
      } catch {
        console.error('Account deletion retry scheduling unavailable.');
      }
      // Never log user identifiers or Firebase credentials.
      console.error('Account deletion reconciliation failed; intent retained for retry.');
    }
  }
}

function registeredPremiumEntitlement(user: UserRow): boolean {
  return Boolean(user.is_premium) && hasPremiumEntitlement({
    status: user.subscription_state ?? 'none',
    expiresAt: user.premium_expires_at ?? ''
  });
}

function toUserProfile(user: UserRow, token: FcmTokenRow | null, isPremium: boolean): UserProfileResponse {
  return {
    user_id: user.id,
    sign: user.sign,
    language: user.language,
    utc_offset: user.utc_offset,
    is_premium: isPremium,
    subscription_state: user.subscription_state ?? 'none',
    premium_expires_at: user.premium_expires_at,
    notification_enabled: Boolean(token?.notification_enabled ?? 0),
    notification_hour: token?.notification_hour ?? 9
  };
}

export function registerUserRoutes(app: Hono<AppBindings>) {
  app.post('/users/register', async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(c.env, 'register', ip, 10, 60)
    );
    if (rateLimitFailure) return rateLimitFailure;

    const authHeader = c.req.header('authorization');
    if (!authHeader) {
      return jsonError(401, 'UNAUTHORIZED', 'Missing authorization header.');
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return jsonError(401, 'UNAUTHORIZED', 'Missing authorization header.');
    }

    const body = validateRegisterBody(await c.req.json());
    const firebaseClaims = await verifyFirebaseIdToken(c.env, token);
    const firebaseUid = firebaseClaims.sub;
    const now = new Date().toISOString();

    let user = await getUserByFirebaseUid(c.env.DB, firebaseUid);
    if (user) {
      const updated = await c.env.DB
        .prepare(
          `UPDATE users
           SET sign = ?, language = ?, utc_offset = ?, last_seen_at = ?
           WHERE id = ?`
        )
        .bind(body.sign, body.language, body.utc_offset, now, user.id)
        .run();
      if (updated.success !== true) {
        return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save user.');
      }
    } else {
      const userId = crypto.randomUUID();
      const inserted = await c.env.DB
        .prepare(
          `INSERT INTO users (id, firebase_uid, sign, language, utc_offset, is_premium, subscription_state, premium_expires_at, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, 0, 'none', NULL, ?, ?)`
        )
        .bind(userId, firebaseUid, body.sign, body.language, body.utc_offset, now, now)
        .run();
      if (inserted.success !== true) {
        return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save user.');
      }
      user = await getUserById(c.env.DB, userId);
    }

    if (!user) {
      return jsonError(500, 'USER_SYNC_FAILED', 'Unable to create or load user.');
    }

    const registrationTarget = resolveNotificationTarget(body);
    if (registrationTarget) {
      const savedTarget = await upsertNotificationTarget(c.env.DB, {
        userId: user.id,
        value: registrationTarget.value,
        targetType: registrationTarget.type,
        notificationEnabled: body.notification_enabled,
        notificationHour: body.notification_hour ?? 9,
        platform: body.platform
      });
      if (!savedTarget) {
        return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save notification target.');
      }
    }

    const refreshedUser = await getUserById(c.env.DB, user.id);
    if (!refreshedUser) {
      return jsonError(500, 'USER_SYNC_FAILED', 'Unable to load user after register.');
    }

    const isPremium = registeredPremiumEntitlement(refreshedUser);
    const jwt = await signAppJwt(c.env, {
      userId: refreshedUser.id,
      isPremium,
      firebaseUid
    });

    return c.json({
      user_id: refreshedUser.id,
      jwt,
      is_premium: isPremium,
      subscription_state: refreshedUser.subscription_state ?? 'none',
      premium_expires_at: refreshedUser.premium_expires_at
    });
  });

  app.get('/users/me', async (c) => {
    const user = await getUserById(c.env.DB, c.get('auth').userId);
    if (!user) {
      return jsonError(404, 'USER_NOT_FOUND', 'User was not found.');
    }

    const token = await getUserToken(c.env.DB, user.id);
    return c.json(toUserProfile(user, token, c.get('auth').isPremium));
  });

  app.post('/users/refresh-token', async (c) => {
    const auth = c.get('auth');
    const user = await getUserById(c.env.DB, auth.userId);
    if (!user) {
      return jsonError(404, 'USER_NOT_FOUND', 'User not found.');
    }

    const jwt = await signAppJwt(c.env, {
      userId: user.id,
      isPremium: auth.isPremium,
      firebaseUid: auth.firebaseUid ?? user.firebase_uid ?? undefined
    });

    return c.json({
      jwt,
      is_premium: auth.isPremium,
      subscription_state: user.subscription_state ?? 'none'
    });
  });

  app.put('/users/me', async (c) => {
    const body = validateUpdateUserBody(await c.req.json());
    const user = await getUserById(c.env.DB, c.get('auth').userId);
    if (!user) {
      return jsonError(404, 'USER_NOT_FOUND', 'User was not found.');
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB
      .prepare('UPDATE users SET sign = ?, language = ?, utc_offset = ?, last_seen_at = ? WHERE id = ?')
      .bind(
        body.sign ?? user.sign,
        body.language ?? user.language,
        body.utc_offset ?? user.utc_offset,
        now,
        user.id
      )
      .run();
    if (updated.success !== true) {
      return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save user.');
    }

    const updateTarget = resolveNotificationTarget(body);
    if (updateTarget) {
      const savedTarget = await upsertNotificationTarget(c.env.DB, {
        userId: user.id,
        value: updateTarget.value,
        targetType: updateTarget.type,
        notificationEnabled: body.notification_enabled,
        notificationHour: body.notification_hour ?? 9,
        platform: body.platform ?? 'android'
      });
      if (!savedTarget) {
        return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save notification target.');
      }
    } else if (
      typeof body.notification_enabled === 'boolean' ||
      typeof body.notification_hour === 'number' ||
      body.platform
    ) {
      const savedPreferences = await c.env.DB
        .prepare(
          `UPDATE fcm_tokens
           SET notification_enabled = COALESCE(?, notification_enabled),
               platform = COALESCE(?, platform),
               notification_hour = COALESCE(?, notification_hour),
               updated_at = ?
           WHERE user_id = ?`
        )
        .bind(
          typeof body.notification_enabled === 'boolean' ? Number(body.notification_enabled) : null,
          body.platform ?? null,
          body.notification_hour ?? null,
          now,
          user.id
        )
        .run();
      if (savedPreferences.success !== true) {
        return jsonError(500, 'USER_SYNC_FAILED', 'Unable to save notification preferences.');
      }
    }

    const refreshedUser = await getUserById(c.env.DB, user.id);
    const refreshedToken = await getUserToken(c.env.DB, user.id);
    return c.json(toUserProfile(refreshedUser as UserRow, refreshedToken, c.get('auth').isPremium));
  });

  app.delete('/users/me', async (c) => {
    const auth = c.get('auth');
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(c.env, 'account-delete', auth.userId, 5, 60)
    );
    if (rateLimitFailure) return rateLimitFailure;

    if (!auth.firebaseUid) {
      return jsonError(
        409,
        'FIREBASE_IDENTITY_MISSING',
        'Firebase identity is required to delete the account.'
      );
    }

    // Keep the D1 user record (and thus the retryable app JWT) until all
    // external account resources have been deleted successfully. Repeated KV/R2
    // deletes are safe; Firebase treats USER_NOT_FOUND as already deleted.
    try {
      await deleteKvKeysByPrefix(c.env.CACHE, `reward:${auth.userId}:`);
      await deleteR2KeysByPrefix(c.env.CONTENT, `deep-reading/${auth.userId}/`);
    } catch {
      console.error('Account storage cleanup failed; retaining identity for retry.');
      return jsonError(503, 'ACCOUNT_CLEANUP_FAILED', 'Account cleanup is unavailable. Retry the request.');
    }

    try {
      await persistDeletionIntent(c.env.DB, auth.userId, auth.firebaseUid);
    } catch {
      return jsonError(500, 'ACCOUNT_DELETION_FAILED', 'Account data could not be deleted. Retry the request.');
    }

    try {
      await deleteFirebaseUser(c.env, auth.firebaseUid);
    } catch (error) {
      if (isFirebaseAccountDeletionError(error)) {
        return jsonError(502, 'FIREBASE_DELETION_FAILED', 'Firebase account deletion failed. Retry the request.');
      }
      return jsonError(500, 'ACCOUNT_DELETION_FAILED', 'Account data could not be deleted. Retry the request.');
    }

    try {
      await deleteUserData(c.env, auth.userId);
    } catch {
      // The durable D1 intent also allows Cron to retry after the app JWT expires.
      return jsonError(500, 'ACCOUNT_DELETION_FAILED', 'Account data could not be deleted. Retry the request.');
    }

    return c.json({
      ok: true,
      user_id: auth.userId,
      firebase_account_deleted: true
    });
  });
}
