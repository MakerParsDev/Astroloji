import { describe, expect, it } from 'vitest';

import {
  isValidRewardIdentifier,
  normalizeCompatibilityPair,
  parseBooleanFlag,
  sanitizeNotificationData,
  validateContentBackfillBody,
  validateCreditsSpendBody,
  validateCreditsVerifyBody,
  validateRegisterBody,
  validateRewardClaimBody,
  validateRewardPrepareBody,
  validateSaveBirthDataBody,
  validateSubscriptionBody,
  validateTransitChartBody,
  validateUpdateUserBody,
  validateLanguage,
  validateMoodLogBody,
  validateNatalChartBody,
  validatePersonalGuidanceBody,
  validateSign,
  validateAcceptInviteBody,
  validateChatMessageBody,
  validateTrackEventBody,
  validateNotificationBody
} from '../../src/utils/validators';

import { MAX_CHAT_HISTORY_TURNS } from '../../src/llm/chatConsultationGenerator';
import { MOOD_VALUES } from '../../src/types';

const CHAT_MESSAGE_MAX_LENGTH = 2000;
const CHAT_TURN_MAX_CONTENT_LENGTH = 2000;
// The chat schema allows at most MAX_CHAT_HISTORY_TURNS * 2 history turns (24).
const CHAT_HISTORY_MAX_TURNS = MAX_CHAT_HISTORY_TURNS * 2;

const chatHistoryFromCount = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ role: 'user', content: `turn ${index}` }));

const transitChartPayload = (natalTimestamp: string, targetTimestamp: string) => ({
  natal_timestamp: natalTimestamp,
  natal_time_certainty: 'exact',
  target_timestamp: targetTimestamp
});

const personalGuidancePayload = (natalTimestamp: string, targetTimestamp: string) => ({
  ...transitChartPayload(natalTimestamp, targetTimestamp),
  language: 'tr'
});

const expectedChartTimestamps = (
  natalTimestamp: string,
  targetTimestamp: string,
  language?: string
) => ({
  natal_timestamp: natalTimestamp,
  natal_time_certainty: 'exact',
  target_timestamp: targetTimestamp,
  ...(language ? { language } : {})
});

const CHART_TIMESTAMPS = {
  validNatal: '2024-01-15T10:30:00.000Z',
  validTarget: '2025-06-20T14:00:00.000Z',
  unrealNatal: '2026-02-31T12:00:00.000Z',
  unrealTarget: '2023-02-29T12:00:00.000Z',
  leapNatal: '2024-02-29T12:00:00.000Z',
  leapTarget: '2024-02-29T12:00:00.000Z'
};

describe('validators', () => {
  it.each([
    ['daily', '2026-02-30'],
    ['daily', '2023-02-29'],
    ['daily', '2026-13-01'],
    ['daily', '2026-00-10'],
    ['daily', '2026-01-00'],
    ['weekly', '2021-W53'],
    ['weekly', '2026-W00'],
    ['weekly', '2026-W54'],
    ['weekly', '0000-W01']
  ] as const)('rejects impossible %s reward period %s', (rewardType, identifier) => {
    expect(isValidRewardIdentifier(rewardType, identifier)).toBe(false);
    expect(() => validateRewardPrepareBody({ reward_type: rewardType, identifier })).toThrow();
  });

  it.each([
    ['daily', '2024-02-29'],
    ['daily', '2026-02-28'],
    ['weekly', '2020-W53'],
    ['weekly', '2021-W52'],
    ['weekly', '2026-W53'],
    ['weekly', '2026-W01']
  ] as const)('accepts genuine %s reward period %s', (rewardType, identifier) => {
    expect(isValidRewardIdentifier(rewardType, identifier)).toBe(true);
    expect(validateRewardPrepareBody({ reward_type: rewardType, identifier })).toEqual({
      reward_type: rewardType,
      identifier
    });
  });

  it('normalizes compatibility pairs alphabetically', () => {
    expect(normalizeCompatibilityPair('leo', 'aries')).toEqual({
      normalizedSign1: 'aries',
      normalizedSign2: 'leo',
      key: 'aries-leo'
    });
  });

  it('accepts valid languages and signs', () => {
    expect(validateLanguage('tr')).toBe('tr');
    expect(validateSign('aquarius')).toBe('aquarius');
  });

  it('drops non-string notification payload values', () => {
    expect(sanitizeNotificationData({ ok: 'yes', count: 2, flag: true, empty: null })).toEqual({
      ok: 'yes'
    });
  });

  it('allows registration before an FCM token is available', () => {
    const body = validateRegisterBody({
      sign: 'aries',
      language: 'tr',
      notification_hour: 9,
      utc_offset: 3,
      platform: 'android'
    });

    expect(body.fcm_token).toBeUndefined();
  });


  it('accepts FIDs and rejects ambiguous dual notification targets', () => {
    expect(
      validateRegisterBody({
        sign: 'aries',
        language: 'tr',
        firebase_installation_id: 'fid-123',
        notification_hour: 9,
        utc_offset: 3,
        platform: 'android'
      }).firebase_installation_id
    ).toBe('fid-123');

    expect(() =>
      validateRegisterBody({
        sign: 'aries',
        language: 'tr',
        fcm_token: 'legacy-token',
        firebase_installation_id: 'fid-123',
        notification_hour: 9,
        utc_offset: 3,
        platform: 'android'
      })
    ).toThrow('Provide either fcm_token or firebase_installation_id, not both.');
  });


  it('rejects impossible UTC calendar timestamps and accepts leap days', () => {
    expect(() =>
      validateNatalChartBody({
        timestamp: '2026-02-31T12:00:00.000Z',
        time_certainty: 'exact'
      })
    ).toThrow('timestamp must be a real ISO 8601 UTC instant.');

    expect(
      validateNatalChartBody({
        timestamp: '2024-02-29T12:00:00.000Z',
        time_certainty: 'exact'
      }).timestamp
    ).toBe('2024-02-29T12:00:00.000Z');
  });

  it('rejects impossible local birth dates and times while accepting leap days', () => {
    expect(() =>
      validateSaveBirthDataBody({
        local_date: '2026-02-30',
        local_time: '12:00:00',
        time_certainty: 'exact',
        city_id: 'london-gb'
      })
    ).toThrow(/local_date must be a real calendar date/);

    expect(() =>
      validateSaveBirthDataBody({
        local_date: '2026-08-10',
        local_time: '99:99:99',
        time_certainty: 'exact',
        city_id: 'london-gb'
      })
    ).toThrow(/local_time must be a real clock time/);

    expect(
      validateSaveBirthDataBody({
        local_date: '2024-02-29',
        local_time: '12:00:00',
        time_certainty: 'exact',
        city_id: 'london-gb'
      }).local_date
    ).toBe('2024-02-29');
  });

  it('requires explicit editorial approval for content backfill', () => {
    expect(() =>
      validateContentBackfillBody({
        daily_days: 14,
        skip_static_content: true
      })
    ).toThrow();

    expect(
      validateContentBackfillBody({
        daily_days: 14,
        skip_static_content: true,
        editorial_status: 'approved',
        approved_by: 'github-actions',
        approval_reference: 'workflow:content-backfill'
      })
    ).toMatchObject({
      editorial_status: 'approved',
      approved_by: 'github-actions',
      approval_reference: 'workflow:content-backfill'
    });
  });

  it('uses deterministic content unless AI enhancement is explicitly opted in', () => {
    const payload = {
      daily_days: 7,
      skip_static_content: true,
      language: 'tr',
      editorial_status: 'approved',
      approved_by: 'github-actions',
      approval_reference: 'workflow:content-backfill'
    };
    expect(validateContentBackfillBody(payload)).toMatchObject({
      enhance_with_ai: false, skip_existing: false
    });
    expect(validateContentBackfillBody({
      ...payload, enhance_with_ai: true, skip_existing: true
    })).toMatchObject({
      enhance_with_ai: true, skip_existing: true
    });
  });

  it('accepts an optional language filter for content backfill so a single-language backfill stays under the Worker subrequest limit', () => {
    expect(
      validateContentBackfillBody({
        daily_days: 1,
        skip_static_content: false,
        language: 'pt',
        editorial_status: 'approved',
        approved_by: 'github-actions',
        approval_reference: 'workflow:content-backfill'
      })
    ).toMatchObject({ language: 'pt' });

    expect(
      validateContentBackfillBody({
        daily_days: 1,
        skip_static_content: false,
        language: 'fr',
        editorial_status: 'approved',
        approved_by: 'github-actions',
        approval_reference: 'workflow:content-backfill'
      })
    ).toMatchObject({ language: 'fr' });

    expect(() =>
      validateContentBackfillBody({
        daily_days: 1,
        skip_static_content: false,
        language: 'it',
        editorial_status: 'approved',
        approved_by: 'github-actions',
        approval_reference: 'workflow:content-backfill'
      })
    ).toThrow();
  });

  it.each(['premium_monthly', 'premium_weekly', 'premium_yearly'])(
    'accepts supported subscription product %s',
    (productId) => {
      expect(
        validateSubscriptionBody({
          purchase_token: 'purchase-token',
          product_id: productId
        })
      ).toEqual({
        purchase_token: 'purchase-token',
        product_id: productId
      });
    }
  );

  it.each(['premium_daily', 'unknown'])(
    'rejects unsupported subscription product %s',
    (productId) => {
      expect(() =>
        validateSubscriptionBody({
          purchase_token: 'purchase-token',
          product_id: productId
        })
      ).toThrow();
    }
  );

  it.each(['credits_small', 'credits_medium', 'credits_large'])(
    'accepts supported credit product %s',
    (productId) => {
      expect(
        validateCreditsVerifyBody({
          purchase_token: 'purchase-token',
          product_id: productId
        })
      ).toEqual({
        purchase_token: 'purchase-token',
        product_id: productId
      });
    }
  );

  it('rejects an unsupported credit product', () => {
    expect(() =>
      validateCreditsVerifyBody({
        purchase_token: 'purchase-token',
        product_id: 'credits_giant'
      })
    ).toThrow();
  });

  it('accepts a valid credit spend request', () => {
    expect(validateCreditsSpendBody({ amount: 10, feature: 'deep_reading' })).toEqual({
      amount: 10,
      feature: 'deep_reading'
    });
  });

  it.each([0, -5, 1001])('rejects an out-of-range credit spend amount %s', (amount) => {
    expect(() => validateCreditsSpendBody({ amount, feature: 'deep_reading' })).toThrow();
  });

  it('accepts supported mobile platforms on register and update payloads', () => {
    expect(
      validateRegisterBody({
        sign: 'aries',
        language: 'tr',
        fcm_token: 'token-1',
        notification_hour: 9,
        utc_offset: 3,
        platform: 'android'
      }).platform
    ).toBe('android');

    expect(
      validateUpdateUserBody({
        platform: 'ios'
      }).platform
    ).toBe('ios');
  });

  describe('validateChatMessageBody', () => {
    it('accepts valid message with 1 character', () => {
      expect(validateChatMessageBody({ message: 'a' })).toEqual({
        language: 'tr',
        message: 'a',
        history: [],
      });
    });

    it('accepts valid message with 2000 characters', () => {
      expect(
        validateChatMessageBody({ message: 'a'.repeat(CHAT_MESSAGE_MAX_LENGTH) })
      ).toEqual({
        language: 'tr',
        message: 'a'.repeat(CHAT_MESSAGE_MAX_LENGTH),
        history: [],
      });
    });

    it('rejects message with 0 characters', () => {
      expect(() => validateChatMessageBody({ message: '' })).toThrow();
    });

    it('rejects message with 2001 characters', () => {
      expect(() =>
        validateChatMessageBody({ message: 'a'.repeat(CHAT_MESSAGE_MAX_LENGTH + 1) })
      ).toThrow();
    });

    it('defaults language to tr', () => {
      expect(validateChatMessageBody({ message: 'hello' }).language).toBe('tr');
    });

    it('accepts history with exactly 24 turns', () => {
      const history = chatHistoryFromCount(CHAT_HISTORY_MAX_TURNS);
      expect(
        validateChatMessageBody({ message: 'hi', history })
      ).toEqual({
        language: 'tr',
        message: 'hi',
        history,
      });
    });

    it('rejects history with 25 turns', () => {
      const history = chatHistoryFromCount(CHAT_HISTORY_MAX_TURNS + 1);
      expect(() =>
        validateChatMessageBody({ message: 'hi', history })
      ).toThrow();
    });

    it('accepts a history turn with exactly 2000 characters of content', () => {
      const content = 'a'.repeat(CHAT_TURN_MAX_CONTENT_LENGTH);
      expect(
        validateChatMessageBody({
          message: 'hi',
          history: [{ role: 'assistant', content }],
        })
      ).toEqual({
        language: 'tr',
        message: 'hi',
        history: [{ role: 'assistant', content }],
      });
    });

    it('rejects a history turn with 2001 characters of content', () => {
      expect(() =>
        validateChatMessageBody({
          message: 'hi',
          history: [{ role: 'assistant', content: 'a'.repeat(CHAT_TURN_MAX_CONTENT_LENGTH + 1) }],
        })
      ).toThrow();
    });

    it('rejects a history turn with empty content', () => {
      expect(() =>
        validateChatMessageBody({
          message: 'hi',
          history: [{ role: 'user', content: '' }],
        })
      ).toThrow();
    });

    it('rejects a history turn with a role outside user/assistant', () => {
      expect(() =>
        validateChatMessageBody({
          message: 'hi',
          history: [{ role: 'system', content: 'turn' }],
        })
      ).toThrow();
    });
  });

  describe('validateMoodLogBody', () => {
    it('accepts valid mood values', () => {
      for (const mood of MOOD_VALUES) {
        expect(validateMoodLogBody({ mood })).toEqual({ mood, domain: undefined });
      }
    });

    it('accepts mood with domain', () => {
      expect(validateMoodLogBody({ mood: 'great', domain: 'identity' })).toEqual({
        mood: 'great',
        domain: 'identity',
      });
    });

    it('rejects mood enum outside values', () => {
      expect(() => validateMoodLogBody({ mood: 'invalid' })).toThrow();
      expect(() => validateMoodLogBody({ mood: 'unknown' })).toThrow();
      expect(() => validateMoodLogBody({ mood: 'GREAT' })).toThrow();
      expect(() => validateMoodLogBody({ mood: '' })).toThrow();
    });

    it('rejects a mood domain outside the known domains', () => {
      expect(() =>
        validateMoodLogBody({ mood: 'great', domain: 'unknown-domain' })
      ).toThrow();
    });
  });

  describe('validateRewardClaimBody', () => {
    const CHALLENGE_ID = '123e4567-e89b-12d3-a456-426614174000';

    it('accepts valid challenge_id uuid', () => {
      expect(validateRewardClaimBody({ challenge_id: CHALLENGE_ID })).toEqual({
        challenge_id: CHALLENGE_ID,
      });
    });

    it('rejects invalid challenge_id', () => {
      expect(() => validateRewardClaimBody({ challenge_id: 'not-uuid' })).toThrow();
      expect(() => validateRewardClaimBody({ challenge_id: '' })).toThrow();
      expect(() =>
        validateRewardClaimBody({
          challenge_id: '123e4567-e89b-12d3-a456-42661417400',
        })
      ).toThrow();
    });

    it('rejects missing challenge_id', () => {
      expect(() => validateRewardClaimBody({})).toThrow();
    });
  });

  describe('validateAcceptInviteBody', () => {
    it('accepts valid invite code (trimmed and uppercased)', () => {
      expect(validateAcceptInviteBody({ code: '  abcdefgh  ' })).toEqual({ code: 'ABCDEFGH' });
    });

    it('accepts invite code without spaces', () => {
      expect(validateAcceptInviteBody({ code: 'ABCDEFGH' })).toEqual({ code: 'ABCDEFGH' });
    });

    it('rejects invite code that is too short after trim/uppercase', () => {
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFG' })).toThrow();
      expect(() => validateAcceptInviteBody({ code: '  abcdefg  ' })).toThrow();
    });

    it('rejects invite code that is too long after trim/uppercase', () => {
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFGHI' })).toThrow();
    });

    it.each(['ABCDEFGI', 'ABCDEFGO', 'ABCDEFGL', 'ABCDEFG0', 'ABCDEFG1'])(
      'rejects 8-character invite code %s',
      (code) => {
        expect(() => validateAcceptInviteBody({ code })).toThrow();
      }
    );
  });

  describe('validateNotificationBody', () => {
    const expectedNotification = (overrides: Record<string, unknown> = {}) => ({
      title: 'Hello',
      body: 'World',
      data: {},
      sign: undefined,
      user_id: undefined,
      ...overrides
    });

    it('accepts valid notification with title and body', () => {
      expect(validateNotificationBody({ title: 'Hello', body: 'World' })).toEqual(
        expectedNotification()
      );
    });

    it('accepts notification with sign', () => {
      expect(
        validateNotificationBody({ title: 'Hello', body: 'World', sign: 'aries' })
      ).toEqual(expectedNotification({ sign: 'aries' }));
    });

    it('rejects notification without title', () => {
      expect(() => validateNotificationBody({ body: 'World' })).toThrow();
    });

    it('rejects notification without body', () => {
      expect(() => validateNotificationBody({ title: 'Hello' })).toThrow();
    });

    it('accepts a notification with 1-character title and body', () => {
      expect(validateNotificationBody({ title: 'H', body: 'W' })).toEqual(
        expectedNotification({ title: 'H', body: 'W' })
      );
    });

    it('rejects a notification with an empty title or body', () => {
      expect(() => validateNotificationBody({ title: '', body: 'World' })).toThrow();
      expect(() => validateNotificationBody({ title: 'Hello', body: '' })).toThrow();
    });

    it('rejects a notification with a non-uuid user_id or an unknown sign', () => {
      expect(() =>
        validateNotificationBody({
          title: 'Hello',
          body: 'World',
          user_id: 'not-uuid',
        })
      ).toThrow();
      expect(() =>
        validateNotificationBody({
          title: 'Hello',
          body: 'World',
          sign: 'unknown-sign',
        })
      ).toThrow();
    });
  });

  describe('validateTransitChartBody', () => {
    it('accepts valid UTC timestamps', () => {
      expect(
        validateTransitChartBody(
          transitChartPayload(CHART_TIMESTAMPS.validNatal, CHART_TIMESTAMPS.validTarget)
        )
      ).toEqual(
        expectedChartTimestamps(CHART_TIMESTAMPS.validNatal, CHART_TIMESTAMPS.validTarget)
      );
    });

    it('rejects unreal UTC timestamps (e.g., February 31)', () => {
      expect(() =>
        validateTransitChartBody(
          transitChartPayload(CHART_TIMESTAMPS.unrealNatal, CHART_TIMESTAMPS.validTarget)
        )
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');
    });

    it('rejects an unreal target UTC timestamp while accepting a leap day', () => {
      expect(() =>
        validateTransitChartBody(
          transitChartPayload(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.unrealTarget)
        )
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');

      expect(
        validateTransitChartBody(
          transitChartPayload(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.leapTarget)
        )
      ).toEqual(
        expectedChartTimestamps(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.leapTarget)
      );
    });
  });

  describe('validateTrackEventBody', () => {
    const trackEventResult = (eventType: string, eventId?: string, ownerUserId?: string) => ({
      event_type: eventType,
      meta: {},
      event_id: eventId,
      owner_user_id: ownerUserId,
    });

    it('accepts valid track event with required fields', () => {
      expect(
        validateTrackEventBody({ event_type: 'app_open' })
      ).toEqual(trackEventResult('app_open'));
    });

    it('accepts track event with optional event_id uuid', () => {
      const eventId = '123e4567-e89b-12d3-a456-426614174000';
      expect(
        validateTrackEventBody({ event_type: 'app_open', event_id: eventId })
      ).toEqual(trackEventResult('app_open', eventId));
    });

    it('accepts track event with optional owner_user_id', () => {
      expect(
        validateTrackEventBody({ event_type: 'app_open', owner_user_id: 'user-123' })
      ).toEqual(trackEventResult('app_open', undefined, 'user-123'));
    });

    it('rejects track event with empty owner_user_id', () => {
      expect(() =>
        validateTrackEventBody({
          event_type: 'app_open',
          owner_user_id: '',
        })
      ).toThrow();
    });

    it('rejects track event with owner_user_id exceeding 256 chars', () => {
      expect(() =>
        validateTrackEventBody({
          event_type: 'app_open',
          owner_user_id: 'a'.repeat(257),
        })
      ).toThrow();
    });

    it('accepts track event with owner_user_id of exactly 256 chars', () => {
      const ownerUserId = 'a'.repeat(256);
      expect(
        validateTrackEventBody({ event_type: 'app_open', owner_user_id: ownerUserId })
          .owner_user_id
      ).toBe(ownerUserId);
    });

    it('rejects track event with a whitespace-only owner_user_id', () => {
      expect(() =>
        validateTrackEventBody({
          event_type: 'app_open',
          owner_user_id: '   ',
        })
      ).toThrow();
    });

    it('rejects track event with an unknown event_type or a non-uuid event_id', () => {
      expect(() => validateTrackEventBody({ event_type: 'unknown_event' })).toThrow();
      expect(() =>
        validateTrackEventBody({
          event_type: 'app_open',
          event_id: 'not-uuid',
        })
      ).toThrow();
    });
  });

  describe('validatePersonalGuidanceBody', () => {
    it('accepts valid UTC timestamps', () => {
      expect(
        validatePersonalGuidanceBody(
          personalGuidancePayload(CHART_TIMESTAMPS.validNatal, CHART_TIMESTAMPS.validTarget)
        )
      ).toEqual(
        expectedChartTimestamps(CHART_TIMESTAMPS.validNatal, CHART_TIMESTAMPS.validTarget, 'tr')
      );
    });

    it('rejects unreal UTC timestamps (e.g., February 31)', () => {
      expect(() =>
        validatePersonalGuidanceBody(
          personalGuidancePayload(CHART_TIMESTAMPS.unrealNatal, CHART_TIMESTAMPS.validTarget)
        )
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');
    });

    it('rejects an unreal target UTC timestamp while accepting a leap day', () => {
      expect(() =>
        validatePersonalGuidanceBody(
          personalGuidancePayload(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.unrealTarget)
        )
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');

      expect(
        validatePersonalGuidanceBody(
          personalGuidancePayload(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.leapTarget)
        )
      ).toEqual(
        expectedChartTimestamps(CHART_TIMESTAMPS.leapNatal, CHART_TIMESTAMPS.leapTarget, 'tr')
      );
    });

    it('rejects personal guidance without a language', () => {
      expect(() =>
        validatePersonalGuidanceBody({
          natal_timestamp: CHART_TIMESTAMPS.validNatal,
          natal_time_certainty: 'exact',
          target_timestamp: CHART_TIMESTAMPS.validTarget,
        })
      ).toThrow();
    });
  });

  describe('parseBooleanFlag', () => {
    it.each([
      ['1'],
      ['true'],
      ['TRUE'],
      ['True'],
      ['tRuE'],
    ])('returns true for %s', (value) => {
      expect(parseBooleanFlag(value)).toBe(true);
    });

    it.each([
      ['yes'],
      ['Yes'],
      ['YES'],
      ['0'],
      ['false'],
      ['anything'],
      [''],
      [' true'],
      ['true '],
      ['1 '],
    ])('returns false for %s', (value) => {
      expect(parseBooleanFlag(value)).toBe(false);
    });

    it('returns false for undefined', () => {
      expect(parseBooleanFlag(undefined)).toBe(false);
    });
  });
});
