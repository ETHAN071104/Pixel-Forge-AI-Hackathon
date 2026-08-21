import {
  DEVELOPMENT_BREAK_DURATION_MS,
  DEVELOPMENT_FIRST_REMINDER_THRESHOLD_MS,
  DEVELOPMENT_SECOND_BREAK_THRESHOLD_MS,
  IDLE_DETECTION_INTERVAL_SECONDS,
  NATURAL_BREAK_THRESHOLD_MS,
  RECENT_ACTIVITY_WINDOW_MS,
  REMINDER_ESCALATION_DELAY_MS,
  REMINDER_SNOOZE_MS,
  USE_DEVELOPMENT_REMINDER_TIMINGS,
} from '../shared/config'
import {
  appendAdaptiveOutcome,
  calculateAdaptiveReminder,
  getAdaptiveHistory,
  saveAdaptiveHistory,
  type AdaptiveHistoryEntry,
  type AdaptiveOutcome,
} from '../shared/adaptive'
import type {
  ActivityRecordedResponse,
  AdaptiveTimingSummary,
  BackgroundPongResponse,
  BreakModeSnapshot,
  BreakStateChangedMessage,
  BreakStateResponse,
  ExtensionMessage,
  ReminderPresentation,
  ReminderUpdatedResponse,
  UsageSnapshot,
  UsageStateResponse,
  UsageStatus,
  ControlCenterStateResponse,
} from '../shared/messages'
import {
  getWellnessSettings,
  saveWellnessSettings,
  type WellnessSettings,
} from '../shared/settings'
import {
  createInitialReminderState,
  createInitialBreakModeState,
  createInitialUsageState,
  getBreakModeState,
  getReminderState,
  getUsageState,
  saveBreakModeState,
  saveWellnessState,
  type BreakModeState,
  type ReminderState,
  type UsageState,
} from '../shared/storage'

type ActivityEnvironment = {
  chromeFocused: boolean
  systemActive: boolean
}

type SessionSnapshot = {
  breakMode: BreakModeSnapshot
  reminder: ReminderPresentation
  snapshot: UsageSnapshot
  timing: TimingContext
}

type TimingContext = {
  adaptive: AdaptiveTimingSummary
  breakDurationMs: number
  gentleReminderThresholdMs: number
  history: AdaptiveHistoryEntry[]
  requiredBreakThresholdMs: number
  settings: WellnessSettings
}

let operationQueue: Promise<unknown> = Promise.resolve()

chrome.idle.setDetectionInterval(IDLE_DETECTION_INTERVAL_SECONDS)

function runSerialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = operationQueue.then(operation, operation)
  operationQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

const MINUTE_MS = 60 * 1000

function createTimingContext(
  settings: WellnessSettings,
  history: AdaptiveHistoryEntry[],
): TimingContext {
  const calculated = calculateAdaptiveReminder(settings, history)
  const adaptive: AdaptiveTimingSummary = USE_DEVELOPMENT_REMINDER_TIMINGS
    ? {
        adjustmentMinutes: 0,
        baselineReminderMinutes: settings.gentleReminderMinutes,
        developmentTimings: true,
        effectiveReminderMinutes:
          DEVELOPMENT_FIRST_REMINDER_THRESHOLD_MS / MINUTE_MS,
        reason: 'Adaptive adjustments are paused during shortened development testing.',
      }
    : { ...calculated, developmentTimings: false }

  return {
    adaptive,
    breakDurationMs: USE_DEVELOPMENT_REMINDER_TIMINGS
      ? DEVELOPMENT_BREAK_DURATION_MS
      : settings.breakDurationMinutes * MINUTE_MS,
    gentleReminderThresholdMs: USE_DEVELOPMENT_REMINDER_TIMINGS
      ? DEVELOPMENT_FIRST_REMINDER_THRESHOLD_MS
      : calculated.effectiveReminderMinutes * MINUTE_MS,
    history,
    requiredBreakThresholdMs: USE_DEVELOPMENT_REMINDER_TIMINGS
      ? DEVELOPMENT_SECOND_BREAK_THRESHOLD_MS
      : settings.requiredBreakMinutes * MINUTE_MS,
    settings,
  }
}

async function getTimingContext(): Promise<TimingContext> {
  const [settings, history] = await Promise.all([
    getWellnessSettings(),
    getAdaptiveHistory(),
  ])
  return createTimingContext(settings, history)
}

async function recordAdaptiveOutcome(
  timing: TimingContext,
  outcome: AdaptiveOutcome,
  sessionId: number | null,
  timestamp: number,
): Promise<TimingContext> {
  const result = appendAdaptiveOutcome(
    timing.history,
    outcome,
    sessionId,
    timestamp,
  )
  if (!result.added) return timing

  await saveAdaptiveHistory(result.history)
  return createTimingContext(timing.settings, result.history)
}

async function recordNaturalBreakIfEligible(
  timing: TimingContext,
  usage: UsageState,
  reminder: ReminderState,
  naturalBreakCompleted: boolean,
  now: number,
): Promise<TimingContext> {
  if (
    !naturalBreakCompleted ||
    usage.sessionStartedAt === null ||
    usage.activeUsageMs >= timing.gentleReminderThresholdMs ||
    reminder.stage !== 'none'
  ) {
    return timing
  }

  return recordAdaptiveOutcome(
    timing,
    'natural_break_before_reminder',
    usage.sessionStartedAt,
    now,
  )
}

function hasRecentActivity(state: UsageState, now: number): boolean {
  return (
    state.lastActivityAt !== null &&
    now - state.lastActivityAt <= RECENT_ACTIVITY_WINDOW_MS
  )
}

function deriveStatus(
  state: UsageState,
  now: number,
  environment: ActivityEnvironment,
): UsageStatus {
  if (!environment.chromeFocused || !environment.systemActive) {
    return 'away'
  }

  return hasRecentActivity(state, now) ? 'active' : 'paused'
}

function hasCompletedNaturalBreak(state: UsageState, now: number): boolean {
  return (
    state.lastActivityAt !== null &&
    now - state.lastActivityAt >= NATURAL_BREAK_THRESHOLD_MS
  )
}

function reconcileUsage(
  current: UsageState,
  now: number,
  environment: ActivityEnvironment,
): UsageState {
  if (hasCompletedNaturalBreak(current, now)) {
    return {
      ...createInitialUsageState(),
      lastAccountingAt: now,
      status: environment.chromeFocused && environment.systemActive ? 'paused' : 'away',
    }
  }

  const next = { ...current }

  if (
    current.status === 'active' &&
    current.lastActivityAt !== null &&
    current.lastAccountingAt !== null
  ) {
    const accountableUntil = Math.min(
      now,
      current.lastActivityAt + RECENT_ACTIVITY_WINDOW_MS,
    )
    const elapsed = Math.max(0, accountableUntil - current.lastAccountingAt)
    next.activeUsageMs += elapsed
  }

  next.lastAccountingAt = now
  next.status = deriveStatus(next, now, environment)
  return next
}

function reconcileReminder(
  current: ReminderState,
  usage: UsageState,
  now: number,
  gentleReminderThresholdMs: number,
): ReminderState {
  if (
    current.stage === 'none' &&
    usage.status === 'active' &&
    usage.activeUsageMs >= gentleReminderThresholdMs
  ) {
    return {
      stage: 'gentle_shown',
      lastReminderAt: now,
      snoozeUntil: null,
      reminderCount: 1,
    }
  }

  if (
    current.stage === 'snoozed' &&
    current.snoozeUntil !== null &&
    now >= current.snoozeUntil &&
    usage.status === 'active'
  ) {
    return {
      stage: 'gentle_shown',
      lastReminderAt: now,
      snoozeUntil: null,
      reminderCount: Math.min(2, current.reminderCount + 1),
    }
  }

  if (
    current.stage === 'gentle_shown' &&
    current.lastReminderAt !== null &&
    now - current.lastReminderAt >= REMINDER_ESCALATION_DELAY_MS &&
    usage.status === 'active'
  ) {
    return { ...current, stage: 'escalated' }
  }

  return current
}

function remindersMatch(left: ReminderState, right: ReminderState): boolean {
  return (
    left.stage === right.stage &&
    left.lastReminderAt === right.lastReminderAt &&
    left.snoozeUntil === right.snoozeUntil &&
    left.reminderCount === right.reminderCount
  )
}

function breakModesMatch(left: BreakModeState, right: BreakModeState): boolean {
  return (
    left.stage === right.stage &&
    left.breakRequiredAt === right.breakRequiredAt &&
    left.breakStartedAt === right.breakStartedAt &&
    left.breakEndsAt === right.breakEndsAt &&
    left.breakPageTabId === right.breakPageTabId
  )
}

function breakModePresentationChanged(
  left: BreakModeState,
  right: BreakModeState,
): boolean {
  return (
    left.stage !== right.stage ||
    left.breakRequiredAt !== right.breakRequiredAt ||
    left.breakStartedAt !== right.breakStartedAt ||
    left.breakEndsAt !== right.breakEndsAt
  )
}

function createBreakCompletionUsage(
  now: number,
  environment: ActivityEnvironment,
): UsageState {
  return {
    ...createInitialUsageState(),
    lastAccountingAt: now,
    status: environment.chromeFocused && environment.systemActive ? 'paused' : 'away',
  }
}

function reconcileBreakMode(
  current: BreakModeState,
  usage: UsageState,
  reminder: ReminderState,
  naturalBreakCompleted: boolean,
  now: number,
  environment: ActivityEnvironment,
  requiredBreakThresholdMs: number,
): {
  breakMode: BreakModeState
  reminder: ReminderState
  usage: UsageState
} {
  let nextBreakMode = { ...current }
  let nextReminder = reminder
  let nextUsage = usage

  if (
    current.stage === 'in_progress' &&
    current.breakEndsAt !== null &&
    now >= current.breakEndsAt
  ) {
    nextUsage = createBreakCompletionUsage(now, environment)
    nextReminder = createInitialReminderState()
    nextBreakMode = {
      ...current,
      stage: 'completed',
      breakEndsAt: current.breakEndsAt,
    }
    return {
      breakMode: nextBreakMode,
      reminder: nextReminder,
      usage: nextUsage,
    }
  }

  if (
    (current.stage === 'required' || current.stage === 'verifying') &&
    naturalBreakCompleted
  ) {
    nextReminder = createInitialReminderState()
    nextBreakMode = {
      ...current,
      stage: 'completed',
      breakEndsAt: now,
    }
    return {
      breakMode: nextBreakMode,
      reminder: nextReminder,
      usage: nextUsage,
    }
  }

  if (current.stage === 'completed' && usage.lastActivityAt !== null) {
    nextBreakMode = {
      ...createInitialBreakModeState(),
      breakPageTabId: current.breakPageTabId,
    }
  }

  if (
    nextBreakMode.stage === 'none' &&
    usage.status === 'active' &&
    usage.activeUsageMs >= requiredBreakThresholdMs
  ) {
    nextBreakMode = {
      ...nextBreakMode,
      stage: 'required',
      breakRequiredAt: now,
      breakStartedAt: null,
      breakEndsAt: null,
    }
    nextReminder = createInitialReminderState()
  }

  if (
    nextBreakMode.stage === 'required' ||
    nextBreakMode.stage === 'verifying' ||
    nextBreakMode.stage === 'in_progress'
  ) {
    nextReminder = createInitialReminderState()
  }

  return {
    breakMode: nextBreakMode,
    reminder: nextReminder,
    usage: nextUsage,
  }
}

function toBreakModeSnapshot(
  state: BreakModeState,
  sampledAt: number,
  breakDurationMs: number,
): BreakModeSnapshot {
  return {
    breakEndsAt: state.breakEndsAt,
    breakRequiredAt: state.breakRequiredAt,
    breakStartedAt: state.breakStartedAt,
    remainingMs:
      state.stage === 'in_progress' && state.breakEndsAt !== null
        ? Math.max(0, state.breakEndsAt - sampledAt)
        : state.stage === 'required' || state.stage === 'verifying'
          ? breakDurationMs
          : 0,
    sampledAt,
    stage: state.stage,
  }
}

async function openOrFocusBreakPage(
  current: BreakModeState,
): Promise<BreakModeState> {
  const breakPageUrl = chrome.runtime.getURL('break.html')

  if (current.breakPageTabId !== null) {
    try {
      const tab = await chrome.tabs.update(current.breakPageTabId, {
        active: true,
        url: breakPageUrl,
      })
      if (!tab) throw new Error('The Break Page tab is unavailable.')
      if (tab.windowId !== undefined) {
        await chrome.windows.update(tab.windowId, { focused: true })
      }
      return current
    } catch {
      // The previous Break Page was closed or is no longer available.
    }
  }

  const tab = await chrome.tabs.create({ active: true, url: breakPageUrl })
  return { ...current, breakPageTabId: tab.id ?? null }
}

async function getGlobalEnvironment(): Promise<ActivityEnvironment> {
  const [idleState, lastFocusedWindow] = await Promise.all([
    chrome.idle.queryState(IDLE_DETECTION_INTERVAL_SECONDS),
    chrome.windows.getLastFocused().catch(() => null),
  ])

  return {
    chromeFocused: lastFocusedWindow?.focused === true,
    systemActive: idleState === 'active',
  }
}

async function getSenderEnvironment(
  sender: chrome.runtime.MessageSender,
): Promise<ActivityEnvironment> {
  const tab = sender.tab

  if (!tab || tab.id === undefined || !tab.active) {
    return { chromeFocused: false, systemActive: false }
  }

  const [idleState, sourceWindow] = await Promise.all([
    chrome.idle.queryState(IDLE_DETECTION_INTERVAL_SECONDS),
    chrome.windows.get(tab.windowId).catch(() => null),
  ])

  return {
    chromeFocused: sourceWindow?.focused === true,
    systemActive: idleState === 'active',
  }
}

async function isPresentationTarget(
  sender: chrome.runtime.MessageSender,
): Promise<boolean> {
  const tab = sender.tab
  if (!tab || tab.id === undefined || !tab.active) return false

  const sourceWindow = await chrome.windows.get(tab.windowId).catch(() => null)
  return sourceWindow?.focused === true
}

function toReminderPresentation(
  state: ReminderState,
  shouldPresent: boolean,
): ReminderPresentation {
  const visibleStage =
    state.stage === 'gentle_shown' || state.stage === 'escalated'
      ? state.stage
      : 'none'

  return {
    breakDue: state.stage !== 'none' && state.stage !== 'finished',
    stage: shouldPresent ? visibleStage : 'none',
  }
}

function toSnapshot(
  state: UsageState,
  sampledAt: number,
  gentleReminderThresholdMs: number,
): UsageSnapshot {
  return {
    activeUsageMs: Math.max(0, Math.floor(state.activeUsageMs)),
    activeUntilAt:
      state.status === 'active' && state.lastActivityAt !== null
        ? state.lastActivityAt + RECENT_ACTIVITY_WINDOW_MS
        : null,
    nextBreakInMs: Math.max(
      0,
      gentleReminderThresholdMs - state.activeUsageMs,
    ),
    sampledAt,
    sessionStartedAt: state.sessionStartedAt,
    status: state.status,
  }
}

function createSessionSnapshot(
  breakMode: BreakModeState,
  reminder: ReminderState,
  usage: UsageState,
  timing: TimingContext,
  sampledAt: number,
  shouldPresentReminder: boolean,
): SessionSnapshot {
  return {
    breakMode: toBreakModeSnapshot(
      breakMode,
      sampledAt,
      timing.breakDurationMs,
    ),
    reminder: toReminderPresentation(reminder, shouldPresentReminder),
    snapshot: toSnapshot(
      usage,
      sampledAt,
      timing.gentleReminderThresholdMs,
    ),
    timing,
  }
}

function isEligibleWebTab(tab: chrome.tabs.Tab): boolean {
  if (tab.id === undefined) return false

  // URL details may be omitted without the broad `tabs` permission. In that
  // case, delivery is still safe: only registered HTTP(S) content scripts can
  // receive this message, and unavailable recipients are ignored.
  if (!tab.url) return true

  try {
    const protocol = new URL(tab.url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

async function broadcastBreakStateChanged(
  breakMode: BreakModeState,
  reminder: ReminderState,
  usage: UsageState,
  sampledAt: number,
  timing: TimingContext,
): Promise<void> {
  let tabs: chrome.tabs.Tab[]

  try {
    tabs = await chrome.tabs.query({})
  } catch {
    return
  }

  const message: BreakStateChangedMessage = {
    breakMode: toBreakModeSnapshot(
      breakMode,
      sampledAt,
      timing.breakDurationMs,
    ),
    reminder: toReminderPresentation(reminder, false),
    showWorkingTimeHud: timing.settings.showWorkingTimeHud,
    snapshot: toSnapshot(
      usage,
      sampledAt,
      timing.gentleReminderThresholdMs,
    ),
    type: 'BREAK_STATE_CHANGED',
  }

  await Promise.allSettled(
    tabs
      .filter(isEligibleWebTab)
      .map((tab) => chrome.tabs.sendMessage(tab.id as number, message)),
  )
}

async function broadcastBreakStateIfChanged(
  previous: BreakModeState,
  current: BreakModeState,
  reminder: ReminderState,
  usage: UsageState,
  sampledAt: number,
  timing: TimingContext,
): Promise<void> {
  if (!breakModePresentationChanged(previous, current)) return
  await broadcastBreakStateChanged(
    current,
    reminder,
    usage,
    sampledAt,
    timing,
  )
}

async function readCurrentSnapshot(
  sender: chrome.runtime.MessageSender,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [
      storedUsage,
      storedReminder,
      storedBreakMode,
      environment,
      presentationTarget,
      initialTiming,
    ] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getGlobalEnvironment(),
        isPresentationTarget(sender),
        getTimingContext(),
      ])
    const now = Date.now()
    const naturalBreakCompleted = hasCompletedNaturalBreak(storedUsage, now)
    const timing = await recordNaturalBreakIfEligible(
      initialTiming,
      storedUsage,
      storedReminder,
      naturalBreakCompleted,
      now,
    )
    const usage = reconcileUsage(storedUsage, now, environment)
    const reminder = reconcileReminder(
      naturalBreakCompleted ? createInitialReminderState() : storedReminder,
      usage,
      now,
      timing.gentleReminderThresholdMs,
    )
    const reconciled = reconcileBreakMode(
      storedBreakMode,
      usage,
      reminder,
      naturalBreakCompleted,
      now,
      environment,
      timing.requiredBreakThresholdMs,
    )
    let breakMode = reconciled.breakMode

    if (
      storedBreakMode.stage !== 'required' &&
      breakMode.stage === 'required'
    ) {
      breakMode = await openOrFocusBreakPage(breakMode)
    }

    if (
      naturalBreakCompleted ||
      !remindersMatch(storedReminder, reconciled.reminder) ||
      !breakModesMatch(storedBreakMode, breakMode)
    ) {
      await saveWellnessState(
        reconciled.usage,
        reconciled.reminder,
        breakMode,
      )
    }

    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      now,
      timing,
    )

    return createSessionSnapshot(
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      timing,
      now,
      presentationTarget && breakMode.stage === 'none',
    )
  })
}

async function recordActivity(
  sender: chrome.runtime.MessageSender,
  occurredAt: number,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const environment = await getSenderEnvironment(sender)
    const now = Date.now()
    const [storedUsage, storedReminder, storedBreakMode, initialTiming] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getTimingContext(),
      ])
    const naturalBreakCompleted = hasCompletedNaturalBreak(storedUsage, now)
    const timing = await recordNaturalBreakIfEligible(
      initialTiming,
      storedUsage,
      storedReminder,
      naturalBreakCompleted,
      now,
    )
    const nextUsage = reconcileUsage(storedUsage, now, environment)

    if (environment.chromeFocused && environment.systemActive) {
      const reportedAt =
        Number.isFinite(occurredAt) && Math.abs(now - occurredAt) <= 30_000
          ? occurredAt
          : now

      nextUsage.lastActivityAt = Math.min(now, reportedAt)
      nextUsage.lastAccountingAt = now
      nextUsage.sessionStartedAt ??= now
      nextUsage.status = 'active'
    }

    const nextReminder = reconcileReminder(
      naturalBreakCompleted ? createInitialReminderState() : storedReminder,
      nextUsage,
      now,
      timing.gentleReminderThresholdMs,
    )
    const reconciled = reconcileBreakMode(
      storedBreakMode,
      nextUsage,
      nextReminder,
      naturalBreakCompleted,
      now,
      environment,
      timing.requiredBreakThresholdMs,
    )
    let breakMode = reconciled.breakMode
    if (
      storedBreakMode.stage !== 'required' &&
      breakMode.stage === 'required'
    ) {
      breakMode = await openOrFocusBreakPage(breakMode)
    }
    await saveWellnessState(reconciled.usage, reconciled.reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      timing,
      now,
      environment.chromeFocused &&
        environment.systemActive &&
        breakMode.stage === 'none',
    )
  })
}

async function resetUsage(): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [current, currentBreakMode, environment, timing] = await Promise.all([
      getUsageState(),
      getBreakModeState(),
      getGlobalEnvironment(),
      getTimingContext(),
    ])
    const now = Date.now()
    const wasRecentlyActive = hasRecentActivity(current, now)
    const next = createInitialUsageState()

    next.lastAccountingAt = now
    if (environment.chromeFocused && environment.systemActive && wasRecentlyActive) {
      next.lastActivityAt = now
      next.sessionStartedAt = now
      next.status = 'active'
    } else {
      next.status = deriveStatus(next, now, environment)
    }

    const reminder = createInitialReminderState()
    const breakMode = {
      ...createInitialBreakModeState(),
      breakPageTabId: currentBreakMode.breakPageTabId,
    }
    await saveWellnessState(next, reminder, breakMode)
    await broadcastBreakStateIfChanged(
      currentBreakMode,
      breakMode,
      reminder,
      next,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reminder,
      next,
      timing,
      now,
      false,
    )
  })
}

async function snoozeReminder(
  sender: chrome.runtime.MessageSender,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [
      storedUsage,
      storedReminder,
      storedBreakMode,
      environment,
      presentationTarget,
      initialTiming,
    ] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getGlobalEnvironment(),
        isPresentationTarget(sender),
        getTimingContext(),
      ])
    const now = Date.now()
    const naturalBreakCompleted = hasCompletedNaturalBreak(storedUsage, now)
    let timing = await recordNaturalBreakIfEligible(
      initialTiming,
      storedUsage,
      storedReminder,
      naturalBreakCompleted,
      now,
    )
    const usage = reconcileUsage(storedUsage, now, environment)
    let reminder = naturalBreakCompleted
      ? createInitialReminderState()
      : reconcileReminder(
          storedReminder,
          usage,
          now,
          timing.gentleReminderThresholdMs,
        )
    const reconciled = reconcileBreakMode(
      storedBreakMode,
      usage,
      reminder,
      naturalBreakCompleted,
      now,
      environment,
      timing.requiredBreakThresholdMs,
    )
    reminder = reconciled.reminder

    if (
      presentationTarget &&
      reconciled.breakMode.stage === 'none' &&
      (reminder.stage === 'gentle_shown' || reminder.stage === 'escalated')
    ) {
      reminder =
        reminder.reminderCount >= 2
          ? { ...reminder, stage: 'finished', snoozeUntil: null }
          : {
              ...reminder,
              stage: 'snoozed',
              snoozeUntil: now + REMINDER_SNOOZE_MS,
            }
    }

    if (
      reminder.stage === 'finished' &&
      storedReminder.stage !== 'finished'
    ) {
      timing = await recordAdaptiveOutcome(
        timing,
        'reminder_ignored',
        reconciled.usage.sessionStartedAt,
        now,
      )
    }

    await saveWellnessState(reconciled.usage, reminder, reconciled.breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      reconciled.breakMode,
      reminder,
      reconciled.usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      reconciled.breakMode,
      reminder,
      reconciled.usage,
      timing,
      now,
      presentationTarget && reconciled.breakMode.stage === 'none',
    )
  })
}

async function enterBreakMode(
  source: 'manual_break' | 'reminder_accepted',
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [
      storedUsage,
      storedReminder,
      storedBreakMode,
      environment,
      initialTiming,
    ] = await Promise.all([
      getUsageState(),
      getReminderState(),
      getBreakModeState(),
      getGlobalEnvironment(),
      getTimingContext(),
    ])
    const now = Date.now()
    const usage = reconcileUsage(storedUsage, now, environment)
    const reminder = createInitialReminderState()
    let breakMode = storedBreakMode
    let timing = initialTiming
    const startsNewBreakMode =
      breakMode.stage !== 'required' &&
      breakMode.stage !== 'verifying' &&
      breakMode.stage !== 'in_progress'

    if (startsNewBreakMode) {
      breakMode = {
        ...breakMode,
        stage: 'required',
        breakRequiredAt: now,
        breakStartedAt: null,
        breakEndsAt: null,
      }

      const shouldRecord =
        source === 'manual_break' ||
        storedReminder.stage === 'gentle_shown' ||
        storedReminder.stage === 'escalated'
      if (shouldRecord) {
        timing = await recordAdaptiveOutcome(
          timing,
          source,
          usage.sessionStartedAt ?? (source === 'manual_break' ? now : null),
          now,
        )
      }
    }

    breakMode = await openOrFocusBreakPage(breakMode)
    await saveWellnessState(usage, reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reminder,
      usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reminder,
      usage,
      timing,
      now,
      false,
    )
  })
}

function isBreakPageSender(sender: chrome.runtime.MessageSender): boolean {
  return sender.url === chrome.runtime.getURL('break.html')
}

async function beginBreakVerification(
  sender: chrome.runtime.MessageSender,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [storedUsage, storedReminder, storedBreakMode, environment, timing] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getGlobalEnvironment(),
        getTimingContext(),
      ])
    const now = Date.now()
    const usage = reconcileUsage(storedUsage, now, environment)
    let breakMode = storedBreakMode

    if (isBreakPageSender(sender) && breakMode.stage === 'required') {
      breakMode = {
        ...breakMode,
        stage: 'verifying',
        breakStartedAt: null,
        breakEndsAt: null,
      }
    }

    const reminder =
      breakMode.stage === 'required' ||
      breakMode.stage === 'verifying' ||
      breakMode.stage === 'in_progress'
        ? createInitialReminderState()
        : storedReminder
    await saveWellnessState(usage, reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reminder,
      usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reminder,
      usage,
      timing,
      now,
      false,
    )
  })
}

async function startBreakCountdown(
  sender: chrome.runtime.MessageSender,
  startKind: 'verified' | 'manual',
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [storedUsage, storedReminder, storedBreakMode, environment, timing] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getGlobalEnvironment(),
        getTimingContext(),
      ])
    const now = Date.now()
    const usage = reconcileUsage(storedUsage, now, environment)
    let breakMode = storedBreakMode
    const canStart =
      isBreakPageSender(sender) &&
      (startKind === 'verified'
        ? breakMode.stage === 'verifying'
        : breakMode.stage === 'required' || breakMode.stage === 'verifying')

    if (canStart) {
      breakMode = {
        ...breakMode,
        stage: 'in_progress',
        breakStartedAt: now,
        breakEndsAt: now + timing.breakDurationMs,
      }
    }

    const reminder =
      breakMode.stage === 'required' ||
      breakMode.stage === 'verifying' ||
      breakMode.stage === 'in_progress'
        ? createInitialReminderState()
        : storedReminder
    await saveWellnessState(usage, reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reminder,
      usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reminder,
      usage,
      timing,
      now,
      false,
    )
  })
}

async function cancelBreakVerification(
  sender: chrome.runtime.MessageSender,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [usage, storedReminder, storedBreakMode, timing] = await Promise.all([
      getUsageState(),
      getReminderState(),
      getBreakModeState(),
      getTimingContext(),
    ])
    const now = Date.now()
    const breakMode =
      isBreakPageSender(sender) && storedBreakMode.stage === 'verifying'
        ? {
            ...storedBreakMode,
            stage: 'required' as const,
            breakStartedAt: null,
            breakEndsAt: null,
          }
        : storedBreakMode
    const reminder =
      breakMode.stage === 'required' ||
      breakMode.stage === 'verifying' ||
      breakMode.stage === 'in_progress'
        ? createInitialReminderState()
        : storedReminder

    await saveWellnessState(usage, reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reminder,
      usage,
      now,
      timing,
    )
    return createSessionSnapshot(
      breakMode,
      reminder,
      usage,
      timing,
      now,
      false,
    )
  })
}

async function focusBreakPage(): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const [usage, reminder, storedBreakMode, timing] = await Promise.all([
      getUsageState(),
      getReminderState(),
      getBreakModeState(),
      getTimingContext(),
    ])
    const now = Date.now()
    const breakMode =
      storedBreakMode.stage === 'required' ||
      storedBreakMode.stage === 'verifying' ||
      storedBreakMode.stage === 'in_progress' ||
      storedBreakMode.stage === 'completed'
        ? await openOrFocusBreakPage(storedBreakMode)
        : storedBreakMode

    if (!breakModesMatch(storedBreakMode, breakMode)) {
      await saveBreakModeState(breakMode)
    }
    return createSessionSnapshot(
      breakMode,
      reminder,
      usage,
      timing,
      now,
      false,
    )
  })
}

async function persistEnvironmentChange(
  environmentOverride?: ActivityEnvironment,
): Promise<void> {
  await runSerialized(async () => {
    const environment = environmentOverride ?? (await getGlobalEnvironment())
    const [storedUsage, storedReminder, storedBreakMode, initialTiming] =
      await Promise.all([
        getUsageState(),
        getReminderState(),
        getBreakModeState(),
        getTimingContext(),
      ])
    const now = Date.now()
    const naturalBreakCompleted = hasCompletedNaturalBreak(storedUsage, now)
    const timing = await recordNaturalBreakIfEligible(
      initialTiming,
      storedUsage,
      storedReminder,
      naturalBreakCompleted,
      now,
    )
    const usage = reconcileUsage(storedUsage, now, environment)
    const reminder = reconcileReminder(
      naturalBreakCompleted ? createInitialReminderState() : storedReminder,
      usage,
      now,
      timing.gentleReminderThresholdMs,
    )
    const reconciled = reconcileBreakMode(
      storedBreakMode,
      usage,
      reminder,
      naturalBreakCompleted,
      now,
      environment,
      timing.requiredBreakThresholdMs,
    )
    let breakMode = reconciled.breakMode
    if (
      storedBreakMode.stage !== 'required' &&
      breakMode.stage === 'required'
    ) {
      breakMode = await openOrFocusBreakPage(breakMode)
    }
    await saveWellnessState(reconciled.usage, reconciled.reminder, breakMode)
    await broadcastBreakStateIfChanged(
      storedBreakMode,
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      now,
      timing,
    )
  })
}

async function updateWellnessSettings(
  candidate: unknown,
): Promise<SessionSnapshot> {
  return runSerialized(async () => {
    const settings = await saveWellnessSettings(candidate)
    const [
      history,
      storedUsage,
      storedReminder,
      storedBreakMode,
      environment,
    ] = await Promise.all([
      getAdaptiveHistory(),
      getUsageState(),
      getReminderState(),
      getBreakModeState(),
      getGlobalEnvironment(),
    ])
    const now = Date.now()
    const naturalBreakCompleted = hasCompletedNaturalBreak(storedUsage, now)
    let timing = createTimingContext(settings, history)
    timing = await recordNaturalBreakIfEligible(
      timing,
      storedUsage,
      storedReminder,
      naturalBreakCompleted,
      now,
    )
    const usage = reconcileUsage(storedUsage, now, environment)
    const reminder = reconcileReminder(
      naturalBreakCompleted ? createInitialReminderState() : storedReminder,
      usage,
      now,
      timing.gentleReminderThresholdMs,
    )
    const reconciled = reconcileBreakMode(
      storedBreakMode,
      usage,
      reminder,
      naturalBreakCompleted,
      now,
      environment,
      timing.requiredBreakThresholdMs,
    )
    let breakMode = reconciled.breakMode

    if (
      storedBreakMode.stage !== 'required' &&
      breakMode.stage === 'required'
    ) {
      breakMode = await openOrFocusBreakPage(breakMode)
    }

    await saveWellnessState(reconciled.usage, reconciled.reminder, breakMode)
    await broadcastBreakStateChanged(
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      now,
      timing,
    )

    return createSessionSnapshot(
      breakMode,
      reconciled.reminder,
      reconciled.usage,
      timing,
      now,
      false,
    )
  })
}

function isExtensionMessage(message: unknown): message is ExtensionMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    typeof message.type === 'string'
  )
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isExtensionMessage(message)) {
    return false
  }

  if (message.type === 'BACKGROUND_PING') {
    const response: BackgroundPongResponse = { type: 'BACKGROUND_PONG' }
    sendResponse(response)
    return false
  }

  if (message.type === 'ACTIVITY_REPORTED') {
    void recordActivity(sender, message.occurredAt)
      .then(({ breakMode, reminder, snapshot, timing }) => {
        const response: ActivityRecordedResponse = {
          breakMode,
          showWorkingTimeHud: timing.settings.showWorkingTimeHud,
          type: 'ACTIVITY_RECORDED',
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not record activity.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'GET_USAGE_STATE') {
    void readCurrentSnapshot(sender)
      .then(({ breakMode, reminder, snapshot, timing }) => {
        const response: UsageStateResponse = {
          breakMode,
          showWorkingTimeHud: timing.settings.showWorkingTimeHud,
          type: 'USAGE_STATE',
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not read usage state.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'GET_CONTROL_CENTER') {
    void readCurrentSnapshot(sender)
      .then(({ breakMode, reminder, snapshot, timing }) => {
        const response: ControlCenterStateResponse = {
          adaptive: timing.adaptive,
          breakMode,
          reminder,
          settings: timing.settings,
          snapshot,
          type: 'CONTROL_CENTER_STATE',
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not load the Control Center.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'UPDATE_WELLNESS_SETTINGS') {
    void updateWellnessSettings(message.settings)
      .then(({ breakMode, reminder, snapshot, timing }) => {
        const response: ControlCenterStateResponse = {
          adaptive: timing.adaptive,
          breakMode,
          reminder,
          settings: timing.settings,
          snapshot,
          type: 'CONTROL_CENTER_STATE',
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not save timing settings.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'RESET_USAGE') {
    void resetUsage()
      .then(({ breakMode, reminder, snapshot, timing }) => {
        const response: UsageStateResponse = {
          breakMode,
          showWorkingTimeHud: timing.settings.showWorkingTimeHud,
          type: 'USAGE_STATE',
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not reset usage state.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'SNOOZE_WELLNESS_REMINDER') {
    void snoozeReminder(sender)
      .then(({ breakMode, reminder, snapshot }) => {
        const response: ReminderUpdatedResponse = {
          breakMode,
          type: 'REMINDER_UPDATED',
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not snooze the reminder.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'TAKE_SHORT_BREAK') {
    void enterBreakMode('reminder_accepted')
      .then(({ breakMode, reminder, snapshot }) => {
        const response: ReminderUpdatedResponse = {
          breakMode,
          type: 'REMINDER_UPDATED',
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not reset the session.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'ENTER_BREAK_MODE') {
    void enterBreakMode('manual_break')
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not enter Break Mode.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'GET_BREAK_STATE') {
    void readCurrentSnapshot(sender)
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not read Break Mode.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'BEGIN_BREAK_VERIFICATION') {
    void beginBreakVerification(sender)
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not begin local verification.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'ABSENCE_VERIFIED') {
    void startBreakCountdown(sender, 'verified')
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not accept absence verification.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'START_MANUAL_BREAK') {
    void startBreakCountdown(sender, 'manual')
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not start the fallback break.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'CANCEL_BREAK_VERIFICATION') {
    void cancelBreakVerification(sender)
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not cancel local verification.', error)
        sendResponse(undefined)
      })
    return true
  }

  if (message.type === 'OPEN_BREAK_PAGE') {
    void focusBreakPage()
      .then(({ breakMode, reminder, snapshot }) => {
        const response: BreakStateResponse = {
          type: 'BREAK_STATE',
          breakMode,
          reminder,
          snapshot,
        }
        sendResponse(response)
      })
      .catch((error: unknown) => {
        console.error('Screen Wellness could not open the Break Page.', error)
        sendResponse(undefined)
      })
    return true
  }

  return false
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  const environmentOverride =
    windowId === chrome.windows.WINDOW_ID_NONE
      ? { chromeFocused: false, systemActive: true }
      : undefined

  void persistEnvironmentChange(environmentOverride).catch((error: unknown) => {
    console.error('Screen Wellness could not record a focus change.', error)
  })
})

chrome.idle.onStateChanged.addListener(() => {
  void persistEnvironmentChange().catch((error: unknown) => {
    console.error('Screen Wellness could not record an idle change.', error)
  })
})

chrome.runtime.onStartup.addListener(() => {
  void persistEnvironmentChange().catch((error: unknown) => {
    console.error('Screen Wellness could not reconcile startup state.', error)
  })
})

chrome.tabs.onRemoved.addListener((tabId) => {
  void runSerialized(async () => {
    const breakMode = await getBreakModeState()
    if (breakMode.breakPageTabId !== tabId) return
    await saveBreakModeState({ ...breakMode, breakPageTabId: null })
  }).catch((error: unknown) => {
    console.error('Screen Wellness could not clear the Break Page reference.', error)
  })
})
