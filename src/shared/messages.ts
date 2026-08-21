import type { AdaptiveReminderResult } from './adaptive'
import type { WellnessSettings } from './settings'

export type BackgroundPingMessage = {
  type: 'BACKGROUND_PING'
}

export type ActivityReportedMessage = {
  type: 'ACTIVITY_REPORTED'
  occurredAt: number
}

export type GetUsageStateMessage = {
  type: 'GET_USAGE_STATE'
}

export type ResetUsageMessage = {
  type: 'RESET_USAGE'
}

export type SnoozeWellnessReminderMessage = {
  type: 'SNOOZE_WELLNESS_REMINDER'
}

export type TakeShortBreakMessage = {
  type: 'TAKE_SHORT_BREAK'
}

export type EnterBreakModeMessage = {
  type: 'ENTER_BREAK_MODE'
}

export type GetBreakStateMessage = {
  type: 'GET_BREAK_STATE'
}

export type BeginBreakVerificationMessage = {
  type: 'BEGIN_BREAK_VERIFICATION'
}

export type AbsenceVerifiedMessage = {
  type: 'ABSENCE_VERIFIED'
}

export type StartManualBreakMessage = {
  type: 'START_MANUAL_BREAK'
}

export type CancelBreakVerificationMessage = {
  type: 'CANCEL_BREAK_VERIFICATION'
}

export type OpenBreakPageMessage = {
  type: 'OPEN_BREAK_PAGE'
}

export type GetControlCenterMessage = {
  type: 'GET_CONTROL_CENTER'
}

export type UpdateWellnessSettingsMessage = {
  settings: WellnessSettings
  type: 'UPDATE_WELLNESS_SETTINGS'
}

export type ExtensionMessage =
  | BackgroundPingMessage
  | ActivityReportedMessage
  | GetUsageStateMessage
  | ResetUsageMessage
  | SnoozeWellnessReminderMessage
  | TakeShortBreakMessage
  | EnterBreakModeMessage
  | GetBreakStateMessage
  | BeginBreakVerificationMessage
  | AbsenceVerifiedMessage
  | StartManualBreakMessage
  | CancelBreakVerificationMessage
  | OpenBreakPageMessage
  | GetControlCenterMessage
  | UpdateWellnessSettingsMessage

export type UsageStatus = 'active' | 'away' | 'paused'

export type ReminderStage =
  | 'none'
  | 'gentle_shown'
  | 'escalated'
  | 'snoozed'
  | 'finished'

export type ReminderPresentation = {
  breakDue: boolean
  stage: 'none' | 'gentle_shown' | 'escalated'
}

export type BreakModeStage =
  | 'none'
  | 'required'
  | 'verifying'
  | 'in_progress'
  | 'completed'

export type BreakModeSnapshot = {
  breakEndsAt: number | null
  breakRequiredAt: number | null
  breakStartedAt: number | null
  remainingMs: number
  sampledAt: number
  stage: BreakModeStage
}

export type BreakStateChangedMessage = {
  breakMode: BreakModeSnapshot
  reminder: ReminderPresentation
  showWorkingTimeHud: boolean
  snapshot: UsageSnapshot
  type: 'BREAK_STATE_CHANGED'
}

export type UsageSnapshot = {
  activeUsageMs: number
  activeUntilAt: number | null
  nextBreakInMs: number
  sampledAt: number
  sessionStartedAt: number | null
  status: UsageStatus
}

export type BackgroundPongResponse = {
  type: 'BACKGROUND_PONG'
}

export type ActivityRecordedResponse = {
  breakMode: BreakModeSnapshot
  showWorkingTimeHud: boolean
  type: 'ACTIVITY_RECORDED'
  reminder: ReminderPresentation
  snapshot: UsageSnapshot
}

export type UsageStateResponse = {
  breakMode: BreakModeSnapshot
  showWorkingTimeHud: boolean
  type: 'USAGE_STATE'
  reminder: ReminderPresentation
  snapshot: UsageSnapshot
}

export type ReminderUpdatedResponse = {
  breakMode: BreakModeSnapshot
  type: 'REMINDER_UPDATED'
  reminder: ReminderPresentation
  snapshot: UsageSnapshot
}

export type BreakStateResponse = {
  breakMode: BreakModeSnapshot
  reminder: ReminderPresentation
  snapshot: UsageSnapshot
  type: 'BREAK_STATE'
}

export type AdaptiveTimingSummary = AdaptiveReminderResult & {
  developmentTimings: boolean
}

export type ControlCenterStateResponse = {
  adaptive: AdaptiveTimingSummary
  breakMode: BreakModeSnapshot
  reminder: ReminderPresentation
  settings: WellnessSettings
  snapshot: UsageSnapshot
  type: 'CONTROL_CENTER_STATE'
}

export type ExtensionResponse =
  | BackgroundPongResponse
  | ActivityRecordedResponse
  | UsageStateResponse
  | ReminderUpdatedResponse
  | BreakStateResponse
  | ControlCenterStateResponse
