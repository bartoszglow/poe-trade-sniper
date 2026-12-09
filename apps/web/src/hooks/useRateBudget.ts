import { useCallback, useEffect, useRef, useState } from 'react';
import type { RateBudget } from '@poe-sniper/shared';
import { apiGet } from '../lib/api';
import { useDebouncedValue } from './useDebouncedValue';
import { useEventStream } from './EventStreamProvider';

const REFETCH_DEBOUNCE_MS = 300;
/** Windows empty by themselves, with no event to announce it. */
const AGEING_REFETCH_MS = 5_000;

/**
 * The local server's budget counters: refetched after each GGG request it logs
 * and on a slow timer. Costs no GGG traffic. Null when unavailable, so that a
 * lost connection never leaves old figures on screen.
 */
export function useRateBudget(): RateBudget | null {
  const { networkEvents } = useEventStream();
  const lastRequestId = networkEvents.find((entry) => entry.channel === 'http')?.id;
  const debouncedRequestId = useDebouncedValue(lastRequestId, REFETCH_DEBOUNCE_MS);
  const [budget, setBudget] = useState<RateBudget | null>(null);
  const latestFetch = useRef(0);

  const refresh = useCallback(() => {
    const fetchNumber = (latestFetch.current += 1);
    apiGet<RateBudget>('/api/rate-budget')
      .then((next) => {
        if (fetchNumber === latestFetch.current) setBudget(next);
      })
      .catch(() => {
        if (fetchNumber === latestFetch.current) setBudget(null);
      });
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh, debouncedRequestId]);

  useEffect(() => {
    const timer = setInterval(refresh, AGEING_REFETCH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  return budget;
}
