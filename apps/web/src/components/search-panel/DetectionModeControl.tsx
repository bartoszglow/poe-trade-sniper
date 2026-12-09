import { useState } from 'react';
import {
  CALM_INTERVAL_MAX_MINUTES,
  CALM_INTERVAL_MIN_MINUTES,
  type SearchRuntimeInfo,
} from '@poe-sniper/shared';
import type { UpdateSearchPayload } from '../../hooks/useSearches';
import { useT } from '../../i18n/i18n';
import { NumberInput } from '../NumberInput';
import { Switch } from '../Switch';

interface DetectionModeControlProps {
  search: SearchRuntimeInfo;
  onChange: (payload: UpdateSearchPayload) => Promise<void>;
}

/**
 * Calm or live. Calm opens no socket and checks the cheapest listings now and
 * then; a deal watch needs the live socket, so the two exclude each other.
 */
export function DetectionModeControl({ search, onChange }: DetectionModeControlProps) {
  const t = useT();
  const calm = search.detectionMode === 'calm';
  const [draft, setDraft] = useState<string | null>(null);

  function commitInterval(): void {
    const minutes = Number(draft);
    setDraft(null);
    const valid =
      Number.isInteger(minutes) &&
      minutes >= CALM_INTERVAL_MIN_MINUTES &&
      minutes <= CALM_INTERVAL_MAX_MINUTES;
    if (valid && minutes !== search.calmIntervalMinutes) {
      void onChange({ calmIntervalMinutes: minutes });
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="flex items-center gap-1.5 text-xs text-ink-muted">
        <Switch
          checked={calm}
          disabled={search.dealWatch !== null}
          onChange={(checked) => void onChange({ detectionMode: checked ? 'calm' : 'live' })}
          label={t('searches.calmFor', { label: search.label })}
        />
        {t('searches.calmToggle')}
      </span>
      {calm && (
        <span className="flex items-center gap-1.5 text-[11px] text-ink-faint">
          {t('searches.calmEvery')}
          <NumberInput
            value={draft ?? String(search.calmIntervalMinutes)}
            onValueChange={setDraft}
            onBlur={commitInterval}
            onEnter={commitInterval}
            min={CALM_INTERVAL_MIN_MINUTES}
            max={CALM_INTERVAL_MAX_MINUTES}
            ariaLabel={t('searches.calmIntervalFor', { label: search.label })}
            className="w-16"
            steppers={false}
          />
          {t('searches.calmMinutes')}
        </span>
      )}
      <span className="text-[11px] text-ink-faint">{t('searches.calmDesc')}</span>
    </div>
  );
}
