import { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Gauge } from 'lucide-react';
import type {
  RateBudget,
  RatePolicyUsage,
  RateWindowUsage,
  RequestUsage,
  SearchRuntimeInfo,
} from '@poe-sniper/shared';
import { useT } from '../i18n/i18n';
import type { MessageKey } from '../i18n/messages';
import {
  formatCountdown,
  formatPeriod,
  headlineWindows,
  sortByConsumption,
  usageTone,
  type UsageTone,
} from '../lib/rate-budget';
import { formatRelativeMagnitude } from '../lib/relative-time';
import { Button } from './Button';

/** The policies a search spends; the rest show only when expanded. */
const HEADLINE_POLICIES = ['search', 'fetch'];
/** A count older than this says how old it is. */
const FRESH_MS = 30_000;
const CLOCK_MS = 1_000;

const POLICY_LABELS: Partial<Record<string, MessageKey>> = {
  search: 'rateBudget.search',
  fetch: 'rateBudget.fetch',
  exchange: 'rateBudget.exchange',
};

const TONE_CLASSES: Record<UsageTone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  danger: 'text-danger',
};

export type RateBudgetAction = { detectionMode: 'calm' } | { enabled: false };

interface RateBudgetMeterProps {
  budget: RateBudget;
  searches: SearchRuntimeInfo[];
  onUpdate: (searchId: string, change: RateBudgetAction) => Promise<void>;
}

export function RateBudgetMeter({ budget, searches, onUpdate }: RateBudgetMeterProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);

  const policies = expanded
    ? budget.policies
    : budget.policies.filter((policy) => HEADLINE_POLICIES.includes(policy.policy));

  function apply(searchId: string, change: RateBudgetAction): void {
    setFailed(false);
    onUpdate(searchId, change).catch(() => setFailed(true));
  }

  return (
    <div className="rounded-lg border border-edge bg-surface-1 px-4 py-2 text-xs">
      <div className="flex items-start gap-3">
        <Gauge className="mt-0.5 h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
        <ul className="flex min-w-0 flex-1 flex-col gap-1" aria-label={t('rateBudget.title')}>
          {policies.map((policy) => (
            <PolicyRow key={policy.policy} policy={policy} expanded={expanded} nowMs={nowMs} />
          ))}
        </ul>
        <button
          type="button"
          className="flex shrink-0 cursor-pointer items-center gap-1 text-ink-muted transition-colors hover:text-ink"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t('rateBudget.hide') : t('rateBudget.show')}
          {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        </button>
      </div>
      {expanded && (
        <div className="mt-2 border-t border-edge pt-2">
          <p className="text-ink-faint">{t('rateBudget.estimateNote')}</p>
          <h2 className="mt-2 font-medium text-ink-muted">{t('rateBudget.bySearch')}</h2>
          <ul className="mt-1 flex flex-col gap-1.5">
            {sortByConsumption(budget.searches).map((usage) => {
              const search = searches.find((candidate) => candidate.id === usage.searchId);
              if (!search) return null;
              return (
                <li key={search.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 flex-1 basis-32 truncate text-ink">{search.label}</span>
                  <UsageCounts usage={usage} />
                  {!search.archivedAt && (
                    <span className="flex gap-1.5">
                      <Button
                        variant="ghost"
                        // A deal-mode search cannot be calm.
                        disabled={search.detectionMode === 'calm' || search.dealWatch !== null}
                        title={t('rateBudget.calmTip')}
                        aria-label={t('rateBudget.calmFor', { label: search.label })}
                        onClick={() => apply(search.id, { detectionMode: 'calm' })}
                      >
                        {t('rateBudget.calm')}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={!search.enabled}
                        aria-label={t('rateBudget.pauseFor', { label: search.label })}
                        onClick={() => apply(search.id, { enabled: false })}
                      >
                        {t('rateBudget.pause')}
                      </Button>
                    </span>
                  )}
                </li>
              );
            })}
            <li className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 flex-1 basis-32 text-ink-faint">
                {t('rateBudget.other')}
              </span>
              <UsageCounts usage={budget.other} />
            </li>
          </ul>
          {failed && <p className="mt-1.5 text-danger">{t('common.requestFailed')}</p>}
        </div>
      )}
    </div>
  );
}

function PolicyRow({
  policy,
  expanded,
  nowMs,
}: {
  policy: RatePolicyUsage;
  expanded: boolean;
  nowMs: number;
}) {
  const t = useT();
  const labelKey = POLICY_LABELS[policy.policy];
  const countdown = formatCountdown(policy.lockedUntil, nowMs);
  const aged =
    policy.observedAt !== null && nowMs - new Date(policy.observedAt).getTime() >= FRESH_MS;
  const windows = expanded ? policy.windows : headlineWindows(policy.windows);

  return (
    <li className="flex flex-wrap items-baseline gap-x-3">
      <span className="w-16 font-medium text-ink-muted">
        {labelKey ? t(labelKey) : policy.policy}
      </span>
      {policy.observedAt === null ? (
        <span className="text-ink-faint">{t('rateBudget.notMeasured')}</span>
      ) : (
        windows.map((window, index) => (
          <WindowFigure key={index} window={window} detailed={expanded} />
        ))
      )}
      {countdown !== null && (
        <span className="font-medium text-danger">
          {t('rateBudget.locked', { time: countdown })}
        </span>
      )}
      {aged && policy.observedAt !== null && (
        <span className="text-ink-faint">
          {t('rateBudget.asOf', { time: formatRelativeMagnitude(policy.observedAt, nowMs) })}
        </span>
      )}
    </li>
  );
}

function WindowFigure({ window, detailed }: { window: RateWindowUsage; detailed: boolean }) {
  const t = useT();
  return (
    <span className="whitespace-nowrap text-ink-faint">
      {formatPeriod(window.periodSeconds)}{' '}
      <span className={`font-medium tabular-nums ${TONE_CLASSES[usageTone(window)]}`}>
        {window.used}/{window.limit}
      </span>
      {detailed && ` ${t('rateBudget.appCeiling', { ceiling: window.ceiling })}`}
    </span>
  );
}

function UsageCounts({ usage }: { usage: RequestUsage }) {
  const t = useT();
  return (
    <span className="text-ink-faint tabular-nums">
      {t('rateBudget.last5', { ...usage.last5Minutes })}
      {' · '}
      {t('rateBudget.lastHour', { ...usage.lastHour })}
    </span>
  );
}
