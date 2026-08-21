const SETTINGS_KEY = 'wellnessSettings'

export const GENTLE_REMINDER_MINUTES_MIN = 30
export const GENTLE_REMINDER_MINUTES_MAX = 90
export const REQUIRED_BREAK_MINUTES_MIN = 60
export const REQUIRED_BREAK_MINUTES_MAX = 180
export const REQUIRED_BREAK_MINIMUM_GAP_MINUTES = 15
export const BREAK_DURATION_OPTIONS = [1, 2, 5] as const

export type BreakDurationMinutes = (typeof BREAK_DURATION_OPTIONS)[number]
export type AdaptiveStrength = 'off' | 'low' | 'balanced'

export type WellnessSettings = {
  gentleReminderMinutes: number
  requiredBreakMinutes: number
  breakDurationMinutes: BreakDurationMinutes
  showWorkingTimeHud: boolean
  adaptiveTimingEnabled: boolean
  adaptiveStrength: AdaptiveStrength
}

export const DEFAULT_WELLNESS_SETTINGS: WellnessSettings = {
  gentleReminderMinutes: 60,
  requiredBreakMinutes: 120,
  breakDurationMinutes: 2,
  showWorkingTimeHud: true,
  adaptiveTimingEnabled: true,
  adaptiveStrength: 'balanced',
}

type StoredSettings = {
  [SETTINGS_KEY]?: unknown
}

function clampFiveMinuteValue(
  value: unknown,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.round(value / 5) * 5
  return Math.min(maximum, Math.max(minimum, rounded))
}

function isBreakDuration(value: unknown): value is BreakDurationMinutes {
  return BREAK_DURATION_OPTIONS.some((option) => option === value)
}

function isAdaptiveStrength(value: unknown): value is AdaptiveStrength {
  return value === 'off' || value === 'low' || value === 'balanced'
}

export function normalizeWellnessSettings(candidate: unknown): WellnessSettings {
  const source =
    typeof candidate === 'object' && candidate !== null
      ? (candidate as Partial<WellnessSettings>)
      : {}
  const gentleReminderMinutes = clampFiveMinuteValue(
    source.gentleReminderMinutes,
    GENTLE_REMINDER_MINUTES_MIN,
    GENTLE_REMINDER_MINUTES_MAX,
    DEFAULT_WELLNESS_SETTINGS.gentleReminderMinutes,
  )
  const requiredBreakMinutes = Math.max(
    gentleReminderMinutes + REQUIRED_BREAK_MINIMUM_GAP_MINUTES,
    clampFiveMinuteValue(
      source.requiredBreakMinutes,
      REQUIRED_BREAK_MINUTES_MIN,
      REQUIRED_BREAK_MINUTES_MAX,
      DEFAULT_WELLNESS_SETTINGS.requiredBreakMinutes,
    ),
  )

  return {
    gentleReminderMinutes,
    requiredBreakMinutes: Math.min(
      REQUIRED_BREAK_MINUTES_MAX,
      requiredBreakMinutes,
    ),
    breakDurationMinutes: isBreakDuration(source.breakDurationMinutes)
      ? source.breakDurationMinutes
      : DEFAULT_WELLNESS_SETTINGS.breakDurationMinutes,
    showWorkingTimeHud:
      typeof source.showWorkingTimeHud === 'boolean'
        ? source.showWorkingTimeHud
        : DEFAULT_WELLNESS_SETTINGS.showWorkingTimeHud,
    adaptiveTimingEnabled:
      typeof source.adaptiveTimingEnabled === 'boolean'
        ? source.adaptiveTimingEnabled
        : DEFAULT_WELLNESS_SETTINGS.adaptiveTimingEnabled,
    adaptiveStrength: isAdaptiveStrength(source.adaptiveStrength)
      ? source.adaptiveStrength
      : DEFAULT_WELLNESS_SETTINGS.adaptiveStrength,
  }
}

export async function getWellnessSettings(): Promise<WellnessSettings> {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY)) as StoredSettings
  return normalizeWellnessSettings(stored[SETTINGS_KEY])
}

export async function saveWellnessSettings(
  candidate: unknown,
): Promise<WellnessSettings> {
  const settings = normalizeWellnessSettings(candidate)
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings })
  return settings
}
