export { RateLimitBucket } from '@/durable/RateLimitBucket';

import { Hono } from 'hono';
import { ZodError } from 'zod';

import {
  contentCacheBypassMiddleware,
  jwtAuthMiddleware
} from '@/middleware/auth';
import { corsMiddleware } from '@/middleware/cors';
import { renderAppHomepage } from '@/pages/home';
import { renderAccountDeletion, renderPrivacyPolicy, renderTermsOfUse } from '@/pages/legal';
import { parseShareSign, renderCompatibilityShare, renderDailyShare } from '@/pages/share';
import { enforceStrictRateLimit, mapStrictRateLimitResult, RATE_LIMIT_POLICIES } from '@/services/rateLimit';
import type { AppBindings } from '@/types';
import type { RewardRouteDependencies } from '@/workers/reward';
import { validateTrackEventBody } from '@/utils/validators';
import { registerAdminPanelRoutes } from '@/workers/adminPanel';
import { registerBirthDataRoutes } from '@/workers/birthData';
import { registerChartRoutes } from '@/workers/chart';
import { registerCityRoutes } from '@/workers/cities';
import { registerChatRoutes } from '@/workers/chat';
import { registerCreditsRoutes } from '@/workers/credits';
import { registerFriendRoutes } from '@/workers/friends';
import { registerMoodRoutes } from '@/workers/mood';
import { registerReadingRoutes } from '@/workers/reading';
import { registerStreakRoutes, type StreakRouteDependencies } from '@/workers/streak';
import { registerContentAdminRoutes, registerContentRoutes } from '@/workers/content';
import { handleCron } from '@/workers/cron';
import { registerNotificationRoutes } from '@/workers/notification';
import { registerRewardRoutes } from '@/workers/reward';
import {
  registerSubscriptionAdminRoutes,
  registerSubscriptionRoutes,
  type SubscriptionRouteDependencies
} from '@/workers/subscription';
import { registerUserRoutes } from '@/workers/user';

function jsonError(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status });
}

export interface CreateAppOptions {
  reward?: RewardRouteDependencies;
  streak?: StreakRouteDependencies;
  subscription?: SubscriptionRouteDependencies;
}

export function createApp(options: CreateAppOptions = {}) {
  const app = new Hono<AppBindings>();

  app.use('*', corsMiddleware);
  app.use('*', async (c, next) => {
    c.set('requestId', crypto.randomUUID());
    c.set('bypassCache', false);
    c.header('x-request-id', c.get('requestId'));
    await next();
  });

  app.onError((error) => {
    if (error instanceof ZodError) {
      return jsonError(
        400,
        'INVALID_REQUEST',
        error.issues[0]?.message ?? 'Request validation failed.'
      );
    }

    if (error instanceof SyntaxError) {
      return jsonError(400, 'INVALID_REQUEST', 'Request body must be valid JSON.');
    }

    console.error(error);
    return jsonError(500, 'INTERNAL_ERROR', 'An unexpected server error occurred.');
  });

  const renderHtmlPage = (html: string) => {
    const headers = new Headers({
      'cache-control': 'public, max-age=3600',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'content-type': 'text/html; charset=UTF-8',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff'
    });
    return new Response(html, { status: 200, headers });
  };

  app.get('/', () => renderHtmlPage(renderAppHomepage()));
  app.get('/privacy', () => renderHtmlPage(renderPrivacyPolicy()));
  app.get('/terms', () => renderHtmlPage(renderTermsOfUse()));
  app.get('/delete-account', () => renderHtmlPage(renderAccountDeletion()));
  app.get('/share/daily/:sign', (context) => {
    const sign = parseShareSign(context.req.param('sign'));
    return sign ? renderHtmlPage(renderDailyShare(sign)) : context.notFound();
  });
  app.get('/share/compat/:first/:second', (context) => {
    const first = parseShareSign(context.req.param('first'));
    const second = parseShareSign(context.req.param('second'));
    if (!first || !second) return context.notFound();
    const canonical = [first, second].sort();
    if (first !== canonical[0] || second !== canonical[1]) {
      return context.redirect(`/share/compat/${canonical[0]}/${canonical[1]}`, 308);
    }
    return renderHtmlPage(renderCompatibilityShare(first, second));
  });

  app.get('/api/v1/health', async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
    const rateLimit = await enforceStrictRateLimit(c.env, 'health', ip, 60, 60);
    if (rateLimit.status === 'ok') {
      const rateLimitFailure = mapStrictRateLimitResult(rateLimit);
      if (rateLimitFailure) return rateLimitFailure;
    }

    await c.env.DB.prepare('SELECT 1 AS ok').first();
    await c.env.CONTENT.head('healthcheck');

    return c.json({
      status: 'ok',
      timestamp: new Date().toISOString()
    });
  });

  const apiRoutes = new Hono<AppBindings>();
  const apiAdminRoutes = new Hono<AppBindings>();
  const buildContentRateLimitClass = (path: string) => {
    const type = path.split('/').at(-1) ?? 'unknown';
    return `content:${type}`;
  };

  apiRoutes.use('/users/me', jwtAuthMiddleware);
  apiRoutes.use('/users/me/birth-data', jwtAuthMiddleware);
  apiRoutes.use('/users/refresh-token', jwtAuthMiddleware);
  apiRoutes.use('/rewards/prepare', jwtAuthMiddleware);
  apiRoutes.use('/rewards/claim', jwtAuthMiddleware);
  apiRoutes.use('/chart/*', jwtAuthMiddleware);
  apiRoutes.use('/content/*', jwtAuthMiddleware);
  apiRoutes.use('/content/*', contentCacheBypassMiddleware);
  apiRoutes.use('/content/*', async (c, next) => {
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(
        c.env,
        buildContentRateLimitClass(c.req.path),
        c.get('auth').userId,
        60,
        60
      )
    );
    if (rateLimitFailure) return rateLimitFailure;
    await next();
  });
  apiRoutes.use('/chart/*', async (c, next) => {
    const chartPolicy = RATE_LIMIT_POLICIES.chart;
    const rateLimitFailure = mapStrictRateLimitResult(
      await enforceStrictRateLimit(
        c.env,
        chartPolicy.routeClass,
        c.get('auth').userId,
        chartPolicy.limit,
        chartPolicy.windowSeconds
      )
    );
    if (rateLimitFailure) return rateLimitFailure;
    await next();
  });
  apiRoutes.use('/subscriptions/verify', jwtAuthMiddleware);
  apiRoutes.use('/subscriptions/restore', jwtAuthMiddleware);
  apiRoutes.use('/events/track', jwtAuthMiddleware);
  apiRoutes.use('/credits/*', jwtAuthMiddleware);
  apiRoutes.use('/friends/*', jwtAuthMiddleware);
  apiRoutes.use('/reading/*', jwtAuthMiddleware);
  apiRoutes.use('/chat/*', jwtAuthMiddleware);
  apiRoutes.use('/streak/*', jwtAuthMiddleware);
  apiRoutes.use('/mood/*', jwtAuthMiddleware);

  registerUserRoutes(apiRoutes);
  registerBirthDataRoutes(apiRoutes);
  registerCityRoutes(apiRoutes);
  registerChartRoutes(apiRoutes);
  registerRewardRoutes(apiRoutes, options.reward);
  registerContentRoutes(apiRoutes);
  registerSubscriptionRoutes(apiRoutes, options.subscription);
  registerCreditsRoutes(apiRoutes);
  registerFriendRoutes(apiRoutes);
  registerReadingRoutes(apiRoutes);
  registerChatRoutes(apiRoutes);
  registerStreakRoutes(apiRoutes, options.streak);
  registerMoodRoutes(apiRoutes);

  apiRoutes.post('/events/track', async (c) => {
    const body = validateTrackEventBody(await c.req.json());
    const userId = c.get('auth').userId;
    // The authentication header may change after an Android queue was read.
    // Refuse cross-account attribution even when a request races a session switch.
    if (body.owner_user_id && body.owner_user_id !== userId) {
      return c.json({ error: { code: 'EVENT_OWNER_MISMATCH', message: 'Event owner does not match this account.' } }, 403);
    }
    // User-scoped, length-delimited key prevents one account from suppressing
    // another's event when the two clients happen to send the same UUID.
    // Legacy apps without event_id retain their original append-only behavior.
    // No D1 migration: user_events.id already has a PRIMARY KEY constraint.
    const storageId = body.event_id
      ? `evt:${userId.length}:${userId}:${body.event_id}`
      : crypto.randomUUID();
    await c.env.DB
      .prepare(
        `INSERT INTO user_events (id, user_id, event_type, meta, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`
      )
      .bind(
        storageId,
        userId,
        body.event_type,
        JSON.stringify(body.event_type === 'mood_logged' ? {} : body.meta ?? {}),
        new Date().toISOString()
      )
      .run();
    return c.json({ ok: true });
  });

  registerAdminPanelRoutes(apiAdminRoutes);
  registerContentAdminRoutes(apiAdminRoutes);
  registerNotificationRoutes(apiAdminRoutes);
  registerSubscriptionAdminRoutes(apiAdminRoutes);

  app.route('/api/v1', apiRoutes);
  app.route('/api/v1', apiAdminRoutes);

  return app;
}

const app = createApp();

export default {
  fetch: app.fetch,
  scheduled: handleCron
};
