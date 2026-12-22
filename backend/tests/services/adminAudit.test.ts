import { afterEach, describe, expect, it, vi } from 'vitest';

import { logAdminOperation } from '@/services/adminAudit';

const baseEvent = {
  requestId: 'req-123',
  capability: 'content-ops' as const,
  operation: 'content.backfill' as const,
  outcome: 'authorized' as const
};

describe('logAdminOperation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs exactly the known fields and omits dryRun when undefined', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    logAdminOperation(baseEvent);

    expect(log).toHaveBeenCalledTimes(1);
    const payload = log.mock.calls[0]?.[0];
    expect(payload).toEqual({
      event: 'admin_operation',
      requestId: 'req-123',
      capability: 'content-ops',
      operation: 'content.backfill',
      outcome: 'authorized'
    });
    expect(payload).not.toHaveProperty('dryRun');
    expect(Object.keys(payload as Record<string, unknown>).sort()).toEqual([
      'capability',
      'event',
      'operation',
      'outcome',
      'requestId'
    ]);
  });

  it('keeps dryRun false and true', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    logAdminOperation({ ...baseEvent, dryRun: false });
    logAdminOperation({ ...baseEvent, dryRun: true });

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenNthCalledWith(1, {
      event: 'admin_operation',
      requestId: 'req-123',
      capability: 'content-ops',
      operation: 'content.backfill',
      outcome: 'authorized',
      dryRun: false
    });
    expect(log).toHaveBeenNthCalledWith(2, {
      event: 'admin_operation',
      requestId: 'req-123',
      capability: 'content-ops',
      operation: 'content.backfill',
      outcome: 'authorized',
      dryRun: true
    });
  });

  it('never logs an extra input field', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const eventWithExtra = { ...baseEvent, secret: 'must-not-be-logged' };

    logAdminOperation(eventWithExtra);

    expect(log).toHaveBeenCalledTimes(1);
    const payload = log.mock.calls[0]?.[0];
    expect(payload).toEqual({
      event: 'admin_operation',
      requestId: 'req-123',
      capability: 'content-ops',
      operation: 'content.backfill',
      outcome: 'authorized'
    });
    expect(payload).not.toHaveProperty('secret');
  });
});
