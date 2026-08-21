import {
  GENTLE_REMINDER_MINUTES_MAX,
  GENTLE_REMINDER_MINUTES_MIN,
  type WellnessSettings,
} from './settings'

const ADAPTIVE_HISTORY_KEY = 'adaptiveHistory'
export const ADAPTIVE_HISTORY_LIMIT = 5

export type AdaptiveOutcome =
  | 'natural_break_before_reminder'
  | 'reminder_accepted'
  | 'reminder_ignored'
  | 'manual_break'

export type AdaptiveHistoryEntry = {
  outcome: AdaptiveOutcome
  sessionId: number
  timestamp: number
}

export type AdaptiveReminderResult = {
  adjustmentMinutes: number
  baselineReminderMinutes: number
  effectiveReminderMinutes: number
  reason: string
}

type StoredAdaptiveHistory = {
  [ADAPTIVE_HISTORY_KEY]?: unknown
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isAdaptiveOutcome(value: unknown): value is AdaptiveOutcome {
  return (
    value === 'natural_break_before_reminder' ||
    value === 'reminder_accepted' ||
    value === 'reminder_ignored' ||
    value === 'manual_break'
  )
}

function normalizeHistory(candidate: unknown): AdaptiveHistoryEntry[] {
  if (!Array.isArray(candidate)) return []

  return candidate
    .filter((entry): entry is AdaptiveHistoryEntry => {
      if (typeof entry !== 'object' || entry === null) return false
      const value = entry as Partial<AdaptiveHistoryEntry>
      return (
        isAdaptiveOutcome(value.outcome) &&
        isFiniteNonNegativeNumber(value.sessionId) &&
        isFiniteNonNegativeNumber(value.timestamp)
      )
    })
    .slice(-ADAPTIVE_HISTORY_LIMIT)
}

export async function getAdaptiveHistory(): Promise<AdaptiveHistoryEntry[]> {
  const stored = (await chrome.storage.local.get(
    ADAPTIVE_HISTORY_KEY,
  )) as StoredAdaptiveHistory
  return normalizeHistory(stored[ADAPTIVE_HISTORY_KEY])
}

export async function saveAdaptiveHistory(
  history: AdaptiveHistoryEntry[],
): Promise<void> {
  await chrome.storage.local.set({
    [ADAPTIVE_HISTORY_KEY]: normalizeHistory(history),
  })
}

export function appendAdaptiveOutcome(
  history: AdaptiveHistoryEntry[],
  outcome: AdaptiveOutcome,
  sessionId: number | null,
  timestamp: number,
): { added: boolean; history: AdaptiveHistoryEntry[] } {
  const normalized = normalizeHistory(history)
  if (
    sessionId === null ||
    !isFiniteNonNegativeNumber(sessionId) ||
    normalized.some((entry) => entry.sessionId === sessionId)
  ) {
    return { added: false, history: normalized }
  }

  return {
    added: true,
    history: [
      ...normalized,
      { outcome, sessionId, timestamp },
    ].slice(-ADAPTIVE_HISTORY_LIMIT),
  }
}

export function calculateAdaptiveReminder(
  settings: WellnessSettings,
  history: AdaptiveHistoryEntry[],
): AdaptiveReminderResult {
  const baseline = settings.gentleReminderMinutes
  const noAdjustment: AdaptiveReminderResult = {
    adjustmentMinutes: 0,
    baselineReminderMinutes: baseline,
    effectiveReminderMinutes: baseline,
    reason: 'Using your standard schedule.',
  }

  if (!settings.adaptiveTimingEnabled || settings.adaptiveStrength === 'off') {
    return noAdjustment
  }

  const recent = normalizeHistory(history)
  const ignoredCount = recent.filter(
    (entry) => entry.outcome === 'reminder_ignored',
  ).length
  const naturalBreakCount = recent.filter(
    (entry) => entry.outcome === 'natural_break_before_reminder',
  ).length
  const maximumAdjustment = settings.adaptiveStrength === 'low' ? 5 : 10
  let requestedAdjustment = 0
  let reason = noAdjustment.reason

  if (ignoredCount >= 2 && ignoredCount > naturalBreakCount) {
    requestedAdjustment = -maximumAdjustment
    reason = 'Recent reminders were often skipped.'
  } else if (naturalBreakCount >= 2 && naturalBreakCount > ignoredCount) {
    requestedAdjustment = maximumAdjustment
    reason = 'You usually take natural breaks first.'
  }

  const effectiveReminderMinutes = Math.min(
    GENTLE_REMINDER_MINUTES_MAX,
    Math.max(GENTLE_REMINDER_MINUTES_MIN, baseline + requestedAdjustment),
  )
  const adjustmentMinutes = effectiveReminderMinutes - baseline

  return adjustmentMinutes === 0
    ? noAdjustment
    : {
        adjustmentMinutes,
        baselineReminderMinutes: baseline,
        effectiveReminderMinutes,
        reason,
      }
}
