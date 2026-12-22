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
} from '@/utils/validators';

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
        validateChatMessageBody({ message: 'a'.repeat(2000) })
      ).toEqual({
        language: 'tr',
        message: 'a'.repeat(2000),
        history: [],
      });
    });

    it('rejects message with 0 characters', () => {
      expect(() => validateChatMessageBody({ message: '' })).toThrow();
    });

    it('rejects message with 2001 characters', () => {
      expect(() =>
        validateChatMessageBody({ message: 'a'.repeat(2001) })
      ).toThrow();
    });

    it('defaults language to tr', () => {
      expect(validateChatMessageBody({ message: 'hello' }).language).toBe('tr');
    });

    it('accepts history with exactly 24 turns', () => {
      const history = Array.from({ length: 24 }, (_, i) => ({
        role: 'user',
        content: `turn ${i}`,
      }));
      expect(
        validateChatMessageBody({ message: 'hi', history })
      ).toEqual({
        language: 'tr',
        message: 'hi',
        history,
      });
    });

    it('rejects history with 25 turns', () => {
      const history = Array.from({ length: 25 }, (_, i) => ({
        role: 'user',
        content: `turn ${i}`,
      }));
      expect(() =>
        validateChatMessageBody({ message: 'hi', history })
      ).toThrow();
    });

    it('accepts a history turn with exactly 2000 characters of content', () => {
      const content = 'a'.repeat(2000);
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
          history: [{ role: 'assistant', content: 'a'.repeat(2001) }],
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
      expect(validateMoodLogBody({ mood: 'great' })).toEqual({
        mood: 'great',
        domain: undefined,
      });
      expect(validateMoodLogBody({ mood: 'good' })).toEqual({
        mood: 'good',
        domain: undefined,
      });
      expect(validateMoodLogBody({ mood: 'neutral' })).toEqual({
        mood: 'neutral',
        domain: undefined,
      });
      expect(validateMoodLogBody({ mood: 'low' })).toEqual({
        mood: 'low',
        domain: undefined,
      });
      expect(validateMoodLogBody({ mood: 'stressed' })).toEqual({
        mood: 'stressed',
        domain: undefined,
      });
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
    it('accepts valid challenge_id uuid', () => {
      expect(
        validateRewardClaimBody({ challenge_id: '123e4567-e89b-12d3-a456-426614174000' })
      ).toEqual({
        challenge_id: '123e4567-e89b-12d3-a456-426614174000',
      });
    });

    it('rejects invalid challenge_id', () => {
      expect(() =>
        validateRewardClaimBody({ challenge_id: 'not-uuid' })
      ).toThrow();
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
      expect(
        validateAcceptInviteBody({ code: '  abcdefgh  ' })
      ).toEqual({ code: 'ABCDEFGH' });
    });

    it('accepts invite code without spaces', () => {
      expect(validateAcceptInviteBody({ code: 'ABCDEFGH' })).toEqual({ code: 'ABCDEFGH' });
    });

    it('rejects invite code that is too short after trim/uppercase', () => {
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFG' })).toThrow();
      expect(() =>
        validateAcceptInviteBody({ code: '  abcdefg  ' })
      ).toThrow();
    });

    it('rejects invite code that is too long after trim/uppercase', () => {
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFGHI' })).toThrow();
    });

    it('rejects 8-character invite codes with excluded characters (I, L, O, 0, 1)', () => {
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFGI' })).toThrow();
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFGO' })).toThrow();
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFGL' })).toThrow();
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFG0' })).toThrow();
      expect(() => validateAcceptInviteBody({ code: 'ABCDEFG1' })).toThrow();
    });
  });

  describe('validateNotificationBody', () => {
    it('accepts valid notification with title and body', () => {
      expect(
        validateNotificationBody({ title: 'Hello', body: 'World' })
      ).toEqual({
        title: 'Hello',
        body: 'World',
        data: {},
        sign: undefined,
        user_id: undefined,
      });
    });

    it('accepts notification with sign', () => {
      expect(
        validateNotificationBody({ title: 'Hello', body: 'World', sign: 'aries' })
      ).toEqual({
        title: 'Hello',
        body: 'World',
        sign: 'aries',
        data: {},
        user_id: undefined,
      });
    });

    it('rejects notification without title', () => {
      expect(() => validateNotificationBody({ body: 'World' })).toThrow();
    });

    it('rejects notification without body', () => {
      expect(() => validateNotificationBody({ title: 'Hello' })).toThrow();
    });

    it('accepts a notification with 1-character title and body', () => {
      expect(validateNotificationBody({ title: 'H', body: 'W' })).toEqual({
        title: 'H',
        body: 'W',
        data: {},
        sign: undefined,
        user_id: undefined,
      });
    });

    it('rejects a notification with an empty title or body', () => {
      expect(() =>
        validateNotificationBody({ title: '', body: 'World' })
      ).toThrow();
      expect(() =>
        validateNotificationBody({ title: 'Hello', body: '' })
      ).toThrow();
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
        validateTransitChartBody({
          natal_timestamp: '2024-01-15T10:30:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2025-06-20T14:00:00.000Z',
        })
      ).toEqual({
        natal_timestamp: '2024-01-15T10:30:00.000Z',
        natal_time_certainty: 'exact',
        target_timestamp: '2025-06-20T14:00:00.000Z',
      });
    });

    it('rejects unreal UTC timestamps (e.g., February 31)', () => {
      expect(() =>
        validateTransitChartBody({
          natal_timestamp: '2026-02-31T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2025-06-20T14:00:00.000Z',
        })
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');
    });

    it('rejects an unreal target UTC timestamp while accepting a leap day', () => {
      expect(() =>
        validateTransitChartBody({
          natal_timestamp: '2024-02-29T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2023-02-29T12:00:00.000Z',
        })
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');

      expect(
        validateTransitChartBody({
          natal_timestamp: '2024-02-29T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2024-02-29T12:00:00.000Z',
        }).target_timestamp
      ).toBe('2024-02-29T12:00:00.000Z');
    });
  });

  describe('validateTrackEventBody', () => {
    it('accepts valid track event with required fields', () => {
      expect(
        validateTrackEventBody({ event_type: 'app_open' })
      ).toEqual({
        event_type: 'app_open',
        meta: {},
        event_id: undefined,
        owner_user_id: undefined,
      });
    });

    it('accepts track event with optional event_id uuid', () => {
      expect(
        validateTrackEventBody({
          event_type: 'app_open',
          event_id: '123e4567-e89b-12d3-a456-426614174000',
        })
      ).toEqual({
        event_type: 'app_open',
        meta: {},
        event_id: '123e4567-e89b-12d3-a456-426614174000',
        owner_user_id: undefined,
      });
    });

    it('accepts track event with optional owner_user_id', () => {
      expect(
        validateTrackEventBody({
          event_type: 'app_open',
          owner_user_id: 'user-123',
        })
      ).toEqual({
        event_type: 'app_open',
        meta: {},
        event_id: undefined,
        owner_user_id: 'user-123',
      });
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
        validateTrackEventBody({
          event_type: 'app_open',
          owner_user_id: ownerUserId,
        }).owner_user_id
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
      expect(() =>
        validateTrackEventBody({ event_type: 'unknown_event' })
      ).toThrow();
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
        validatePersonalGuidanceBody({
          natal_timestamp: '2024-01-15T10:30:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2025-06-20T14:00:00.000Z',
          language: 'tr',
        })
      ).toEqual({
        natal_timestamp: '2024-01-15T10:30:00.000Z',
        natal_time_certainty: 'exact',
        target_timestamp: '2025-06-20T14:00:00.000Z',
        language: 'tr',
      });
    });

    it('rejects unreal UTC timestamps (e.g., February 31)', () => {
      expect(() =>
        validatePersonalGuidanceBody({
          natal_timestamp: '2026-02-31T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2025-06-20T14:00:00.000Z',
          language: 'tr',
        })
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');
    });

    it('rejects an unreal target UTC timestamp while accepting a leap day', () => {
      expect(() =>
        validatePersonalGuidanceBody({
          natal_timestamp: '2024-02-29T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2023-02-29T12:00:00.000Z',
          language: 'tr',
        })
      ).toThrow('timestamp must be a real ISO 8601 UTC instant.');

      expect(
        validatePersonalGuidanceBody({
          natal_timestamp: '2024-02-29T12:00:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2024-02-29T12:00:00.000Z',
          language: 'tr',
        }).natal_timestamp
      ).toBe('2024-02-29T12:00:00.000Z');
    });

    it('rejects personal guidance without a language', () => {
      expect(() =>
        validatePersonalGuidanceBody({
          natal_timestamp: '2024-01-15T10:30:00.000Z',
          natal_time_certainty: 'exact',
          target_timestamp: '2025-06-20T14:00:00.000Z',
        })
      ).toThrow();
    });
  });

  describe('parseBooleanFlag', () => {
    it('returns true for "1"', () => {
      expect(parseBooleanFlag('1')).toBe(true);
    });

    it('returns true for "true"', () => {
      expect(parseBooleanFlag('true')).toBe(true);
    });

    it('returns true for "TRUE" (case insensitive)', () => {
      expect(parseBooleanFlag('TRUE')).toBe(true);
    });

    it('returns true for "True" (case insensitive)', () => {
      expect(parseBooleanFlag('True')).toBe(true);
    });

    it('returns false for "yes"', () => {
      expect(parseBooleanFlag('yes')).toBe(false);
    });

    it('returns false for "Yes" (case insensitive)', () => {
      expect(parseBooleanFlag('Yes')).toBe(false);
    });

    it('returns false for "YES" (case insensitive)', () => {
      expect(parseBooleanFlag('YES')).toBe(false);
    });

    it('returns false for empty string', () => {
      expect(parseBooleanFlag('')).toBe(false);
    });

    it('returns false for undefined', () => {
      expect(parseBooleanFlag(undefined)).toBe(false);
    });

    it('returns false for other strings', () => {
      expect(parseBooleanFlag('0')).toBe(false);
      expect(parseBooleanFlag('false')).toBe(false);
      expect(parseBooleanFlag('anything')).toBe(false);
    });

    it('accepts only the exact strings "1" and "true" up to case', () => {
      expect(parseBooleanFlag('tRuE')).toBe(true);
      expect(parseBooleanFlag(' true')).toBe(false);
      expect(parseBooleanFlag('true ')).toBe(false);
      expect(parseBooleanFlag('1 ')).toBe(false);
    });
  });
});
