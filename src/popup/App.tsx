import { useEffect, useState } from 'react'
import type {
  AdaptiveTimingSummary,
  BreakModeSnapshot,
  BreakStateResponse,
  ControlCenterStateResponse,
  EnterBreakModeMessage,
  GetControlCenterMessage,
  UpdateWellnessSettingsMessage,
  UsageSnapshot,
  UsageStatus,
} from '../shared/messages'
import {
  DEFAULT_WELLNESS_SETTINGS,
  GENTLE_REMINDER_MINUTES_MAX,
  GENTLE_REMINDER_MINUTES_MIN,
  REQUIRED_BREAK_MINIMUM_GAP_MINUTES,
  REQUIRED_BREAK_MINUTES_MAX,
  REQUIRED_BREAK_MINUTES_MIN,
  normalizeWellnessSettings,
  type AdaptiveStrength,
  type BreakDurationMinutes,
  type WellnessSettings,
} from '../shared/settings'

const POPUP_REFRESH_MS = 5_000

const EMPTY_SNAPSHOT: UsageSnapshot = {
  activeUsageMs: 0,
  activeUntilAt: null,
  nextBreakInMs: 60 * 60 * 1000,
  sampledAt: Date.now(),
  sessionStartedAt: null,
  status: 'paused',
}

const EMPTY_BREAK_MODE: BreakModeSnapshot = {
  breakEndsAt: null,
  breakRequiredAt: null,
  breakStartedAt: null,
  remainingMs: 0,
  sampledAt: Date.now(),
  stage: 'none',
}

const EMPTY_ADAPTIVE: AdaptiveTimingSummary = {
  adjustmentMinutes: 0,
  baselineReminderMinutes: DEFAULT_WELLNESS_SETTINGS.gentleReminderMinutes,
  developmentTimings: false,
  effectiveReminderMinutes: DEFAULT_WELLNESS_SETTINGS.gentleReminderMinutes,
  reason: 'Using your standard schedule.',
}

function minuteOptions(minimum: number, maximum: number): number[] {
  const options: number[] = []
  for (let value = minimum; value <= maximum; value += 5) options.push(value)
  return options
}

const GENTLE_OPTIONS = minuteOptions(
  GENTLE_REMINDER_MINUTES_MIN,
  GENTLE_REMINDER_MINUTES_MAX,
)

function formatClock(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function getProjectedElapsed(snapshot: UsageSnapshot, now: number): number {
  if (snapshot.status !== 'active' || snapshot.activeUntilAt === null) return 0
  return Math.max(0, Math.min(now, snapshot.activeUntilAt) - snapshot.sampledAt)
}

function getProjectedStatus(snapshot: UsageSnapshot, now: number): UsageStatus {
  if (
    snapshot.status === 'active' &&
    snapshot.activeUntilAt !== null &&
    now > snapshot.activeUntilAt
  ) {
    return 'paused'
  }
  return snapshot.status
}

function statusLabel(status: UsageStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1)
}

function adaptiveExplanation(adaptive: AdaptiveTimingSummary): string {
  if (adaptive.developmentTimings || adaptive.adjustmentMinutes === 0) {
    return adaptive.reason
  }

  const direction = adaptive.adjustmentMinutes < 0 ? 'earlier' : 'later'
  const reason = adaptive.reason.replace(/^./, (character) => character.toLowerCase())
  return `${Math.abs(adaptive.adjustmentMinutes)} min ${direction} because ${reason}`
}

async function sendControlMessage(
  message: GetControlCenterMessage | UpdateWellnessSettingsMessage,
): Promise<ControlCenterStateResponse> {
  const response = (await chrome.runtime.sendMessage(message)) as
    | ControlCenterStateResponse
    | undefined
  if (response?.type !== 'CONTROL_CENTER_STATE') {
    throw new Error('The background service did not return Control Center state.')
  }
  return response
}

async function sendBreakMessage(
  message: EnterBreakModeMessage,
): Promise<BreakStateResponse> {
  const response = (await chrome.runtime.sendMessage(message)) as
    | BreakStateResponse
    | undefined
  if (response?.type !== 'BREAK_STATE') {
    throw new Error('The background service did not enter Break Mode.')
  }
  return response
}

export function App() {
  const [snapshot, setSnapshot] = useState<UsageSnapshot>(EMPTY_SNAPSHOT)
  const [breakMode, setBreakMode] = useState<BreakModeSnapshot>(EMPTY_BREAK_MODE)
  const [settings, setSettings] = useState<WellnessSettings>(
    DEFAULT_WELLNESS_SETTINGS,
  )
  const [adaptive, setAdaptive] = useState<AdaptiveTimingSummary>(EMPTY_ADAPTIVE)
  const [visualNow, setVisualNow] = useState(Date.now())
  const [isLoading, setIsLoading] = useState(true)
  const [isSaving, setIsSaving] = useState(false)
  const [isOpeningBreak, setIsOpeningBreak] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function applyControlState(next: ControlCenterStateResponse): void {
    setSnapshot(next.snapshot)
    setBreakMode(next.breakMode)
    setSettings(next.settings)
    setAdaptive(next.adaptive)
    setVisualNow(Date.now())
    setError(null)
    setIsLoading(false)
  }

  useEffect(() => {
    let isMounted = true
    let requestInFlight = false

    const refresh = async () => {
      if (requestInFlight) return
      requestInFlight = true
      try {
        const next = await sendControlMessage({ type: 'GET_CONTROL_CENTER' })
        if (isMounted) applyControlState(next)
      } catch {
        if (isMounted) {
          setError('Wellness status is temporarily unavailable.')
          setIsLoading(false)
        }
      } finally {
        requestInFlight = false
      }
    }

    void refresh()
    const refreshId = window.setInterval(() => void refresh(), POPUP_REFRESH_MS)
    const visualId = window.setInterval(() => setVisualNow(Date.now()), 1_000)
    return () => {
      isMounted = false
      window.clearInterval(refreshId)
      window.clearInterval(visualId)
    }
  }, [])

  async function updateSettings(candidate: WellnessSettings): Promise<void> {
    const previous = settings
    const normalized = normalizeWellnessSettings(candidate)
    setSettings(normalized)
    setIsSaving(true)
    try {
      const next = await sendControlMessage({
        settings: normalized,
        type: 'UPDATE_WELLNESS_SETTINGS',
      })
      applyControlState(next)
    } catch {
      setSettings(previous)
      setError('Settings could not be saved. Please try again.')
    } finally {
      setIsSaving(false)
    }
  }

  async function takeBreakNow(): Promise<void> {
    setIsOpeningBreak(true)
    try {
      const next = await sendBreakMessage({ type: 'ENTER_BREAK_MODE' })
      setSnapshot(next.snapshot)
      setBreakMode(next.breakMode)
      setVisualNow(Date.now())
      setError(null)
    } catch {
      setError('The Break Page could not be opened. Please try again.')
    } finally {
      setIsOpeningBreak(false)
    }
  }

  const projectedElapsed = getProjectedElapsed(snapshot, visualNow)
  const displayedActiveUsageMs = snapshot.activeUsageMs + projectedElapsed
  const displayedNextReminderMs = snapshot.nextBreakInMs - projectedElapsed
  const displayedStatus = getProjectedStatus(snapshot, visualNow)
  const breakModeActive =
    breakMode.stage === 'required' ||
    breakMode.stage === 'verifying' ||
    breakMode.stage === 'in_progress'
  const displayedBreakTime =
    breakMode.stage === 'in_progress' && breakMode.breakEndsAt !== null
      ? Math.max(0, breakMode.breakEndsAt - visualNow)
      : breakMode.remainingMs
  const displayedStatusLabel =
    breakMode.stage === 'required'
      ? 'Break required'
      : breakMode.stage === 'verifying'
        ? 'Verifying'
        : breakMode.stage === 'in_progress'
          ? 'Resting'
          : statusLabel(displayedStatus)
  const displayedStatusClass = breakModeActive ? 'away' : displayedStatus
  const requiredMinimum = Math.max(
    REQUIRED_BREAK_MINUTES_MIN,
    settings.gentleReminderMinutes + REQUIRED_BREAK_MINIMUM_GAP_MINUTES,
  )
  const requiredOptions = minuteOptions(requiredMinimum, REQUIRED_BREAK_MINUTES_MAX)

  return (
    <main className="app-shell">
      <header className="app-header">
        <img
          className="app-mark"
          src="icons/screen-wellness.png"
          alt=""
          aria-hidden="true"
        />
        <div>
          <p className="brand-name">Step Away</p>
          <h1>Control Center</h1>
        </div>
      </header>

      <section className="session-card" aria-label="Current wellness session">
        <div className="session-primary">
          <span>Current session</span>
          <strong>{isLoading ? '--:--' : formatClock(displayedActiveUsageMs)}</strong>
        </div>
        <div className="session-details">
          <div>
            <span>{breakModeActive ? 'Break time' : 'Next reminder'}</span>
            <strong>
              {isLoading
                ? '--:--'
                : formatClock(
                    breakModeActive ? displayedBreakTime : displayedNextReminderMs,
                  )}
            </strong>
          </div>
          <div>
            <span>Status</span>
            <strong className={`status status-${displayedStatusClass}`}>
              <i aria-hidden="true" />
              {isLoading ? 'Checking' : displayedStatusLabel}
            </strong>
          </div>
        </div>
      </section>

      <section className="settings-section" aria-labelledby="break-settings-title">
        <div className="section-heading">
          <h2 id="break-settings-title">Break settings</h2>
          <span role="status">{isSaving ? 'Saving' : 'Saved locally'}</span>
        </div>

        <label className="setting-row">
          <span><strong>Gentle reminder</strong><small>30 to 90 minutes</small></span>
          <select
            value={settings.gentleReminderMinutes}
            onChange={(event) => void updateSettings({
              ...settings,
              gentleReminderMinutes: Number(event.target.value),
            })}
            disabled={isLoading || isSaving}
          >
            {GENTLE_OPTIONS.map((minutes) => <option key={minutes} value={minutes}>{minutes} min</option>)}
          </select>
        </label>

        <label className="setting-row">
          <span><strong>Break required</strong><small>At least 15 minutes later</small></span>
          <select
            value={settings.requiredBreakMinutes}
            onChange={(event) => void updateSettings({
              ...settings,
              requiredBreakMinutes: Number(event.target.value),
            })}
            disabled={isLoading || isSaving}
          >
            {requiredOptions.map((minutes) => <option key={minutes} value={minutes}>{minutes} min</option>)}
          </select>
        </label>

        <label className="setting-row">
          <span><strong>Break duration</strong><small>Verified rest time</small></span>
          <select
            value={settings.breakDurationMinutes}
            onChange={(event) => void updateSettings({
              ...settings,
              breakDurationMinutes: Number(event.target.value) as BreakDurationMinutes,
            })}
            disabled={isLoading || isSaving}
          >
            <option value={1}>1 min</option>
            <option value={2}>2 min</option>
            <option value={5}>5 min</option>
          </select>
        </label>

        <label className="setting-row toggle-row">
          <span><strong>Working time</strong><small>Show movable timer on webpages</small></span>
          <input
            className="toggle-input"
            type="checkbox"
            checked={settings.showWorkingTimeHud}
            onChange={(event) => void updateSettings({
              ...settings,
              showWorkingTimeHud: event.target.checked,
            })}
            disabled={isLoading || isSaving}
          />
        </label>

        <label className="setting-row toggle-row">
          <span><strong>Adaptive timing</strong><small>Adjusts only gentle reminders</small></span>
          <input
            className="toggle-input"
            type="checkbox"
            checked={settings.adaptiveTimingEnabled}
            onChange={(event) => void updateSettings({
              ...settings,
              adaptiveTimingEnabled: event.target.checked,
            })}
            disabled={isLoading || isSaving}
          />
        </label>

        <label className="setting-row">
          <span><strong>Adaptation strength</strong><small>Maximum adjustment</small></span>
          <select
            value={settings.adaptiveStrength}
            onChange={(event) => void updateSettings({
              ...settings,
              adaptiveStrength: event.target.value as AdaptiveStrength,
            })}
            disabled={isLoading || isSaving || !settings.adaptiveTimingEnabled}
          >
            <option value="off">Off</option>
            <option value="low">Low</option>
            <option value="balanced">Balanced</option>
          </select>
        </label>
      </section>

      <section className="adaptive-card" aria-labelledby="adaptive-status-title">
        <h2 id="adaptive-status-title">Adaptive status</h2>
        {!adaptive.developmentTimings && adaptive.adjustmentMinutes !== 0 && (
          <strong>Next reminder: {adaptive.effectiveReminderMinutes} min</strong>
        )}
        <p>{adaptiveExplanation(adaptive)}</p>
      </section>

      <button
        className="break-button"
        type="button"
        onClick={takeBreakNow}
        disabled={isLoading || isOpeningBreak}
      >
        {isOpeningBreak
          ? 'Opening...'
          : breakModeActive
            ? 'Open Break Page'
            : 'Take a Break Now'}
      </button>

      <p className={error ? 'privacy-note error' : 'privacy-note'} role="status">
        {error ?? 'All usage and adaptation data stays on this device.'}
      </p>
    </main>
  )
}
