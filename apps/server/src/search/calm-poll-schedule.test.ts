import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CalmPollSchedule, type CalmPollResult } from './calm-poll-schedule.js';

const SPACING_MS = 60_000;
const FIVE_MINUTES = 5 * SPACING_MS;

interface Target {
  name: string;
}

function setup() {
  const schedule = new CalmPollSchedule<Target>(SPACING_MS);
  const polled: string[] = [];
  const run = (targets: Target[], result: CalmPollResult = 'polled') =>
    schedule.runDue(
      targets,
      () => FIVE_MINUTES,
      (target) => {
        polled.push(target.name);
        return Promise.resolve(result);
      },
    );
  return { polled, run };
}

describe('CalmPollSchedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends one poll per spacing across all targets, then waits out each interval', async () => {
    const { polled, run } = setup();
    const targets = [{ name: 'a' }, { name: 'b' }];

    await run(targets);
    await run(targets);
    vi.advanceTimersByTime(SPACING_MS - 1);
    await run(targets);
    expect(polled).toEqual(['a']);

    vi.advanceTimersByTime(1);
    await run(targets);
    expect(polled).toEqual(['a', 'b']);

    vi.advanceTimersByTime(FIVE_MINUTES - SPACING_MS - 1);
    await run(targets);
    expect(polled).toHaveLength(2);

    vi.advanceTimersByTime(1);
    await run(targets);
    expect(polled).toEqual(['a', 'b', 'a']);
  });

  it('serves the most overdue first, so many targets stretch the interval', async () => {
    const { polled, run } = setup();
    const targets = Array.from({ length: 7 }, (_, index) => ({ name: String(index) }));

    for (let slot = 0; slot < 9; slot += 1) {
      await run(targets);
      vi.advanceTimersByTime(SPACING_MS);
    }

    expect(polled).toEqual(['0', '1', '2', '3', '4', '5', '6', '0', '1']);
  });

  it('keeps a skipped target due, still spaced', async () => {
    const { polled, run } = setup();
    const targets = [{ name: 'a' }];

    await run(targets, 'skipped');
    await run(targets);
    expect(polled).toEqual(['a']);

    vi.advanceTimersByTime(SPACING_MS);
    await run(targets);
    expect(polled).toEqual(['a', 'a']);
  });

  it('never runs two polls at once', async () => {
    const schedule = new CalmPollSchedule<Target>(SPACING_MS);
    let release: () => void = () => {};
    const poll = vi.fn(
      () =>
        new Promise<CalmPollResult>((resolve) => {
          release = () => resolve('polled');
        }),
    );
    const targets = [{ name: 'a' }, { name: 'b' }];
    const first = schedule.runDue(targets, () => FIVE_MINUTES, poll);

    vi.advanceTimersByTime(SPACING_MS * 2);
    await schedule.runDue(targets, () => FIVE_MINUTES, poll);

    expect(poll).toHaveBeenCalledTimes(1);
    release();
    await first;
  });
});
