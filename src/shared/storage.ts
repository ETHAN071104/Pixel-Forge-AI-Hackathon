import type { BreakModeStage, ReminderStage, UsageStatus } from './messages'

const USAGE_STATE_KEY = 'usageState'
const REMINDER_STATE_KEY = 'reminderState'
const BREAK_MODE_STATE_KEY = 'breakModeState'

export type UsageState = {
  activeUsageMs: number
  lastActivityAt: number | null
  lastAccountingAt: number | null
  sessionStartedAt: number | null
  status: UsageStatus
}

export type ReminderState = {
  stage: ReminderStage
  lastReminderAt: number | null
  snoozeUntil: number | null
  reminderCount: number
}

export type BreakModeState = {
  stage: BreakModeStage
  breakRequiredAt: number | null
  breakStartedAt: number | null
  breakEndsAt: number | null
  breakPageTabId: number | null
}

type StoredUsageState = {
  [USAGE_STATE_KEY]?: Partial<UsageState>
}

type StoredReminderState = {
  [REMINDER_STATE_KEY]?: Partial<ReminderState>
}

type StoredBreakModeState = {
  [BREAK_MODE_STATE_KEY]?: Partial<BreakModeState>
}

function isTimestamp(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value))
}

function isUsageStatus(value: unknown): value is UsageStatus {
  return value === 'active' || value === 'away' || value === 'paused'
}

function isReminderStage(value: unknown): value is ReminderStage {
  return (
    value === 'none' ||
    value === 'gentle_shown' ||
    value === 'escalated' ||
    value === 'snoozed' ||
    value === 'finished'
  )
}

function isBreakModeStage(value: unknown): value is BreakModeStage {
  return (
    value === 'none' ||
    value === 'required' ||
    value === 'verifying' ||
    value === 'in_progress' ||
    value === 'completed'
  )
}

export function createInitialUsageState(): UsageState {
  return {
    activeUsageMs: 0,
    lastActivityAt: null,
    lastAccountingAt: null,
    sessionStartedAt: null,
    status: 'paused',
  }
}

export function createInitialReminderState(): ReminderState {
  return {
    stage: 'none',
    lastReminderAt: null,
    snoozeUntil: null,
    reminderCount: 0,
  }
}

export function createInitialBreakModeState(): BreakModeState {
  return {
    stage: 'none',
    breakRequiredAt: null,
    breakStartedAt: null,
    breakEndsAt: null,
    breakPageTabId: null,
  }
}

export async function getUsageState(): Promise<UsageState> {
  const stored = (await chrome.storage.local.get(USAGE_STATE_KEY)) as StoredUsageState
  const candidate = stored[USAGE_STATE_KEY]

  if (!candidate) {
    return createInitialUsageState()
  }

  const initial = createInitialUsageState()
  return {
    activeUsageMs:
      typeof candidate.activeUsageMs === 'number' &&
      Number.isFinite(candidate.activeUsageMs) &&
      candidate.activeUsageMs >= 0
        ? candidate.activeUsageMs
        : initial.activeUsageMs,
    lastActivityAt: isTimestamp(candidate.lastActivityAt)
      ? candidate.lastActivityAt
      : initial.lastActivityAt,
    lastAccountingAt: isTimestamp(candidate.lastAccountingAt)
      ? candidate.lastAccountingAt
      : initial.lastAccountingAt,
    sessionStartedAt: isTimestamp(candidate.sessionStartedAt)
      ? candidate.sessionStartedAt
      : initial.sessionStartedAt,
    status: isUsageStatus(candidate.status) ? candidate.status : initial.status,
  }
}

export async function saveUsageState(state: UsageState): Promise<void> {
  await chrome.storage.local.set({ [USAGE_STATE_KEY]: state })
}

export async function getReminderState(): Promise<ReminderState> {
  const stored = (await chrome.storage.local.get(
    REMINDER_STATE_KEY,
  )) as StoredReminderState
  const candidate = stored[REMINDER_STATE_KEY]

  if (!candidate) return createInitialReminderState()

  const initial = createInitialReminderState()
  return {
    stage: isReminderStage(candidate.stage) ? candidate.stage : initial.stage,
    lastReminderAt: isTimestamp(candidate.lastReminderAt)
      ? candidate.lastReminderAt
      : initial.lastReminderAt,
    snoozeUntil: isTimestamp(candidate.snoozeUntil)
      ? candidate.snoozeUntil
      : initial.snoozeUntil,
    reminderCount:
      typeof candidate.reminderCount === 'number' &&
      Number.isFinite(candidate.reminderCount) &&
      candidate.reminderCount >= 0
        ? Math.floor(candidate.reminderCount)
        : initial.reminderCount,
  }
}

export async function saveReminderState(state: ReminderState): Promise<void> {
  await chrome.storage.local.set({ [REMINDER_STATE_KEY]: state })
}

export async function getBreakModeState(): Promise<BreakModeState> {
  const stored = (await chrome.storage.local.get(
    BREAK_MODE_STATE_KEY,
  )) as StoredBreakModeState
  const candidate = stored[BREAK_MODE_STATE_KEY]

  if (!candidate) return createInitialBreakModeState()

  const initial = createInitialBreakModeState()
  return {
    stage: isBreakModeStage(candidate.stage) ? candidate.stage : initial.stage,
    breakRequiredAt: isTimestamp(candidate.breakRequiredAt)
      ? candidate.breakRequiredAt
      : initial.breakRequiredAt,
    breakStartedAt: isTimestamp(candidate.breakStartedAt)
      ? candidate.breakStartedAt
      : initial.breakStartedAt,
    breakEndsAt: isTimestamp(candidate.breakEndsAt)
      ? candidate.breakEndsAt
      : initial.breakEndsAt,
    breakPageTabId:
      candidate.breakPageTabId === null ||
      (typeof candidate.breakPageTabId === 'number' &&
        Number.isInteger(candidate.breakPageTabId) &&
        candidate.breakPageTabId >= 0)
        ? candidate.breakPageTabId
        : initial.breakPageTabId,
  }
}

export async function saveBreakModeState(state: BreakModeState): Promise<void> {
  await chrome.storage.local.set({ [BREAK_MODE_STATE_KEY]: state })
}

export async function saveSessionState(
  usageState: UsageState,
  reminderState: ReminderState,
): Promise<void> {
  await chrome.storage.local.set({
    [USAGE_STATE_KEY]: usageState,
    [REMINDER_STATE_KEY]: reminderState,
  })
}

export async function saveWellnessState(
  usageState: UsageState,
  reminderState: ReminderState,
  breakModeState: BreakModeState,
): Promise<void> {
  await chrome.storage.local.set({
    [USAGE_STATE_KEY]: usageState,
    [REMINDER_STATE_KEY]: reminderState,
    [BREAK_MODE_STATE_KEY]: breakModeState,
  })
}
