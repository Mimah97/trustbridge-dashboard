import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captureMock = vi.fn();
const initMock = vi.fn();

vi.mock('posthog-node', () => ({
  PostHog: vi.fn().mockImplementation(() => ({
    capture: captureMock,
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
}));

const PII_PATTERNS: RegExp[] = [
  /\bG[A-Z2-7]{55}\b/, // Stellar G-address
  /\bC[A-Z2-7]{55}\b/, // Soroban C-address
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, // email
  /gh[pousr]_[A-Za-z0-9]{20,}/, // GitHub token
  /github_pat_[A-Za-z0-9_]{20,}/, // fine-grained GitHub token
];

function assertNoPii(payload: unknown): void {
  const serialized = JSON.stringify(payload);
  for (const pattern of PII_PATTERNS) {
    expect(serialized).not.toMatch(pattern);
  }
}

describe('analytics', () => {
  const originalKey = process.env.POSTHOG_API_KEY;

  beforeEach(() => {
    vi.resetModules();
    captureMock.mockReset();
    initMock.mockReset();
    delete process.env.POSTHOG_API_KEY;
  });

  afterEach(() => {
    if (originalKey === undefined) {
      delete process.env.POSTHOG_API_KEY;
    } else {
      process.env.POSTHOG_API_KEY = originalKey;
    }
  });

  describe('trackServerEvent', () => {
    it('is a no-op when POSTHOG_API_KEY is unset', async () => {
      const { trackServerEvent } = await import('../analytics');
      await trackServerEvent('test_event', { foo: 'bar' });
      expect(captureMock).not.toHaveBeenCalled();
    });

    it('captures an event with a no-PII payload', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test_key';
      const { trackServerEvent } = await import('../analytics');

      await trackServerEvent('mirror_completed', {
        repo: 'trustbridge-dashboard',
        durationMs: 1234,
        status: 'ok',
      });

      expect(captureMock).toHaveBeenCalledTimes(1);
      const [event] = captureMock.mock.calls[0];
      expect(event.event).toBe('mirror_completed');
      assertNoPii(event);
    });

    it('never throws when PostHog capture fails', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test_key';
      captureMock.mockImplementation(() => {
        throw new Error('posthog down');
      });
      const { trackServerEvent } = await import('../analytics');

      await expect(
        trackServerEvent('mirror_completed', { status: 'ok' }),
      ).resolves.toBeUndefined();
    });
  });

  describe('trackSorobanMirrorCompleted', () => {
    it('is a no-op when POSTHOG_API_KEY is unset', async () => {
      const { trackSorobanMirrorCompleted } = await import('../analytics');
      await trackSorobanMirrorCompleted({
        repo: 'trustbridge-dashboard',
        durationMs: 500,
        status: 'ok',
      });
      expect(captureMock).not.toHaveBeenCalled();
    });

    it('captures a mirror-completed event without PII', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test_key';
      const { trackSorobanMirrorCompleted } = await import('../analytics');

      await trackSorobanMirrorCompleted({
        repo: 'trustbridge-dashboard',
        durationMs: 500,
        status: 'ok',
      });

      expect(captureMock).toHaveBeenCalledTimes(1);
      const [event] = captureMock.mock.calls[0];
      expect(event.event).toBe('soroban_mirror_completed');
      assertNoPii(event);
    });

    it('never throws when PostHog capture fails', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test_key';
      captureMock.mockImplementation(() => {
        throw new Error('posthog down');
      });
      const { trackSorobanMirrorCompleted } = await import('../analytics');

      await expect(
        trackSorobanMirrorCompleted({
          repo: 'trustbridge-dashboard',
          durationMs: 500,
          status: 'ok',
        }),
      ).resolves.toBeUndefined();
    });
  });
});
