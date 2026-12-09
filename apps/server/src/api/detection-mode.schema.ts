import { z } from 'zod';
import {
  CALM_INTERVAL_MAX_MINUTES,
  CALM_INTERVAL_MIN_MINUTES,
  DETECTION_MODES,
} from '@poe-sniper/shared';

/** The detection fields every route that creates or changes a search accepts. */
export const detectionModeFields = {
  detectionMode: z.enum(DETECTION_MODES).optional(),
  calmIntervalMinutes: z
    .number()
    .int()
    .min(CALM_INTERVAL_MIN_MINUTES)
    .max(CALM_INTERVAL_MAX_MINUTES)
    .optional(),
};
