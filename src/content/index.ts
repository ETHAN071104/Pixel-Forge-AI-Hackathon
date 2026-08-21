import type {
  ActivityRecordedResponse,
  ActivityReportedMessage,
  BreakModeSnapshot,
  BreakStateChangedMessage,
  BreakStateResponse,
  GetUsageStateMessage,
  OpenBreakPageMessage,
  ReminderPresentation,
  ReminderUpdatedResponse,
  SnoozeWellnessReminderMessage,
  TakeShortBreakMessage,
  UsageSnapshot,
  UsageStateResponse,
} from '../shared/messages'

const ACTIVITY_REPORT_THROTTLE_MS = 5_000
const HUD_REFRESH_MS = 5_000
const HUD_RENDER_MS = 1_000
const HUD_HOST_ID = 'screen-wellness-development-hud'
const REMINDER_HOST_ID = 'screen-wellness-reminder'
const BREAK_BLOCK_HOST_ID = 'screen-wellness-break-block'
const REMINDER_REFRESH_MS = 5_000
const HUD_POSITION_STORAGE_KEY = 'developmentHudPosition'
const HUD_VIEWPORT_MARGIN = 14
const contentScope = globalThis as typeof globalThis & {
  __screenWellnessActivityListenerReady?: boolean
}

type HudPosition = {
  left: number
  top: number
}

type StoredHudPosition = {
  [HUD_POSITION_STORAGE_KEY]?: unknown
}

let lastReportedAt = 0
let latestSnapshot: UsageSnapshot | null = null
let latestReminder: ReminderPresentation = { breakDue: false, stage: 'none' }
let latestBreakMode: BreakModeSnapshot = {
  breakEndsAt: null,
  breakRequiredAt: null,
  breakStartedAt: null,
  remainingMs: 0,
  sampledAt: Date.now(),
  stage: 'none',
}
let workingTimeHudEnabled = false
let hudDismissed = false
let hudRefreshInterval: number | null = null
let hudRenderInterval: number | null = null
let statusElement: HTMLElement | null = null
let activeTimeElement: HTMLElement | null = null
let breakTimeElement: HTMLElement | null = null
let breakDueElement: HTMLElement | null = null
let breakLabelElement: HTMLElement | null = null
let hudResizeHandler: (() => void) | null = null
let reminderRefreshInterval: number | null = null
let breakRefreshInterval: number | null = null
let breakRenderInterval: number | null = null
let breakFocusHandler: ((event: FocusEvent) => void) | null = null

function isHudPosition(value: unknown): value is HudPosition {
  if (typeof value !== 'object' || value === null) return false

  const candidate = value as Partial<HudPosition>
  return (
    typeof candidate.left === 'number' &&
    Number.isFinite(candidate.left) &&
    typeof candidate.top === 'number' &&
    Number.isFinite(candidate.top)
  )
}

async function loadHudPosition(): Promise<HudPosition | null> {
  try {
    const stored = (await chrome.storage.local.get(
      HUD_POSITION_STORAGE_KEY,
    )) as StoredHudPosition
    const position = stored[HUD_POSITION_STORAGE_KEY]
    return isHudPosition(position) ? position : null
  } catch {
    return null
  }
}

async function saveHudPosition(position: HudPosition): Promise<void> {
  try {
    await chrome.storage.local.set({ [HUD_POSITION_STORAGE_KEY]: position })
  } catch {
    // Tracking continues if position persistence is temporarily unavailable.
  }
}

function clampCoordinate(
  value: number,
  elementSize: number,
  viewportSize: number,
): number {
  const margin =
    viewportSize >= elementSize + HUD_VIEWPORT_MARGIN * 2
      ? HUD_VIEWPORT_MARGIN
      : 0
  const maximum = Math.max(margin, viewportSize - elementSize - margin)
  return Math.min(Math.max(value, margin), maximum)
}

function clampHudPosition(host: HTMLElement, position: HudPosition): HudPosition {
  const bounds = host.getBoundingClientRect()
  return {
    left: clampCoordinate(position.left, bounds.width, window.innerWidth),
    top: clampCoordinate(position.top, bounds.height, window.innerHeight),
  }
}

function applyHudPosition(host: HTMLElement, position: HudPosition): HudPosition {
  const clamped = clampHudPosition(host, position)
  host.style.setProperty('right', 'auto', 'important')
  host.style.setProperty('left', `${clamped.left}px`, 'important')
  host.style.setProperty('top', `${clamped.top}px`, 'important')
  return clamped
}

function getDefaultHudPosition(host: HTMLElement): HudPosition {
  const bounds = host.getBoundingClientRect()
  return {
    left: window.innerWidth - bounds.width - HUD_VIEWPORT_MARGIN,
    top: HUD_VIEWPORT_MARGIN,
  }
}

function formatClock(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function getProjectedElapsed(snapshot: UsageSnapshot, now: number): number {
  if (snapshot.status !== 'active' || snapshot.activeUntilAt === null) {
    return 0
  }

  return Math.max(0, Math.min(now, snapshot.activeUntilAt) - snapshot.sampledAt)
}

function getProjectedStatus(snapshot: UsageSnapshot, now: number): UsageSnapshot['status'] {
  if (
    snapshot.status === 'active' &&
    snapshot.activeUntilAt !== null &&
    now > snapshot.activeUntilAt
  ) {
    return 'paused'
  }

  return snapshot.status
}

function getBreakRemaining(breakMode: BreakModeSnapshot, now: number): number {
  return breakMode.stage === 'in_progress' && breakMode.breakEndsAt !== null
    ? Math.max(0, breakMode.breakEndsAt - now)
    : breakMode.remainingMs
}

function renderHud(): void {
  if (
    !workingTimeHudEnabled ||
    hudDismissed ||
    !statusElement ||
    !activeTimeElement ||
    !breakTimeElement ||
    !breakDueElement ||
    !breakLabelElement
  ) {
    return
  }

  if (!latestSnapshot) {
    statusElement.textContent = 'Connecting'
    statusElement.dataset.status = 'paused'
    activeTimeElement.textContent = '00:00'
    breakTimeElement.textContent = '60:00'
    return
  }

  const now = Date.now()

  if (latestBreakMode.stage === 'required') {
    statusElement.textContent = 'Break required'
    statusElement.dataset.status = 'away'
    activeTimeElement.textContent = formatClock(latestSnapshot.activeUsageMs)
    breakLabelElement.textContent = 'Break mode'
    breakTimeElement.textContent = 'Required'
    breakDueElement.hidden = true
    return
  }

  if (latestBreakMode.stage === 'verifying') {
    statusElement.textContent = 'Verifying'
    statusElement.dataset.status = 'away'
    activeTimeElement.textContent = formatClock(latestSnapshot.activeUsageMs)
    breakLabelElement.textContent = 'Break mode'
    breakTimeElement.textContent = 'Step away'
    breakDueElement.hidden = true
    return
  }

  if (latestBreakMode.stage === 'in_progress') {
    statusElement.textContent = 'Resting'
    statusElement.dataset.status = 'active'
    activeTimeElement.textContent = formatClock(
      getBreakRemaining(latestBreakMode, now),
    )
    breakLabelElement.textContent = 'Break mode'
    breakTimeElement.textContent = 'In progress'
    breakDueElement.hidden = true
    return
  }

  const projectedElapsed = getProjectedElapsed(latestSnapshot, now)
  const projectedStatus = getProjectedStatus(latestSnapshot, now)
  const activeUsageMs = latestSnapshot.activeUsageMs + projectedElapsed
  const nextBreakInMs = latestSnapshot.nextBreakInMs - projectedElapsed

  statusElement.textContent =
    projectedStatus.charAt(0).toUpperCase() + projectedStatus.slice(1)
  statusElement.dataset.status = projectedStatus
  activeTimeElement.textContent = formatClock(activeUsageMs)
  breakLabelElement.textContent = 'Break in'
  breakTimeElement.textContent = formatClock(nextBreakInMs)
  breakDueElement.hidden = !latestReminder.breakDue
}

function removeReminderUi(): void {
  document.getElementById(REMINDER_HOST_ID)?.remove()
  if (reminderRefreshInterval !== null) {
    window.clearInterval(reminderRefreshInterval)
    reminderRefreshInterval = null
  }
}

async function sendReminderAction(
  message: SnoozeWellnessReminderMessage | TakeShortBreakMessage,
): Promise<ReminderUpdatedResponse | null> {
  try {
    const response = (await chrome.runtime.sendMessage(message)) as
      | ReminderUpdatedResponse
      | undefined
    return response?.type === 'REMINDER_UPDATED' ? response : null
  } catch {
    return null
  }
}

function createReminderUi(stage: 'gentle_shown' | 'escalated'): HTMLElement {
  const host = document.createElement('div')
  host.id = REMINDER_HOST_ID
  host.dataset.stage = stage
  host.style.cssText = [
    'all:initial!important',
    'position:fixed!important',
    'inset:0!important',
    'z-index:2147483647!important',
    'display:flex!important',
    'pointer-events:none!important',
  ].join(';')

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
    <style>
      :host { color-scheme: light; }
      .layer {
        box-sizing: border-box;
        display: flex;
        width: 100vw;
        height: 100vh;
        align-items: center;
        justify-content: center;
        padding: 24px;
        background: rgba(31, 37, 51, .12);
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        transition: background 420ms ease, padding 420ms ease;
        pointer-events: none;
      }
      .card {
        box-sizing: border-box;
        width: min(440px, calc(100vw - 32px));
        padding: 30px;
        overflow: hidden;
        border: 1px solid rgba(255, 255, 255, 0.82);
        border-radius: 28px;
        background: rgba(250, 250, 252, 0.96);
        box-shadow: 0 28px 84px rgba(29, 35, 52, 0.22);
        color: #1d1d1f;
        letter-spacing: -0.015em;
        backdrop-filter: blur(24px) saturate(150%);
        -webkit-backdrop-filter: blur(24px) saturate(150%);
        animation: enter 480ms cubic-bezier(.2,.8,.2,1) both;
        pointer-events: auto;
        transition: width 420ms ease, padding 420ms ease, transform 420ms ease;
      }
      .visual {
        display: grid;
        height: 210px;
        margin-bottom: 24px;
        place-items: center;
        border-radius: 20px;
        background: linear-gradient(145deg, rgba(108, 159, 219, .17), rgba(108, 177, 181, .2));
      }
      svg { width: min(240px, 100%); height: 178px; overflow: visible; }
      .head-group {
        transform-box: fill-box;
        transform-origin: 50% 88%;
        animation: neck-reset 7s ease-in-out infinite;
      }
      .eyebrow {
        margin: 0 0 7px;
        color: #44758d;
        font-size: 11px;
        font-weight: 750;
        letter-spacing: .08em;
        text-transform: uppercase;
      }
      h2 {
        margin: 0;
        font-size: 27px;
        font-weight: 700;
        line-height: 1.15;
        letter-spacing: -.035em;
      }
      .copy {
        margin: 10px 0 22px;
        color: #65656b;
        font-size: 14px;
        line-height: 1.5;
      }
      .actions { display: grid; grid-template-columns: 1fr auto; gap: 9px; }
      button {
        min-height: 43px;
        padding: 0 16px;
        border: 0;
        border-radius: 12px;
        cursor: pointer;
        font: 650 13px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        transition: transform 120ms ease, background 120ms ease, filter 120ms ease;
      }
      button:active:not(:disabled) { transform: scale(.98); }
      button:focus-visible { outline: 3px solid rgba(77, 137, 168, .34); outline-offset: 2px; }
      button:disabled { cursor: default; opacity: .6; }
      .primary {
        background: linear-gradient(155deg, #6c9fdb, #6cb1b5);
        box-shadow: 0 8px 20px rgba(61, 123, 147, .22);
        color: #103447;
      }
      .primary:hover:not(:disabled) { filter: saturate(1.08) brightness(.97); }
      .secondary { background: #e9e9ed; color: #3a3a3c; }
      .secondary:hover:not(:disabled) { background: #dfdfe4; }
      .error { min-height: 16px; margin: 10px 0 -4px; color: #b0443c; font-size: 11px; text-align: center; }
      .error:empty { display: none; }
      :host([data-stage='escalated']) .layer {
        padding: 16px;
        background: rgba(31, 37, 51, .2);
      }
      :host([data-stage='escalated']) .card {
        width: min(468px, calc(100vw - 32px));
        padding: 32px;
        border-color: rgba(255, 255, 255, .94);
        box-shadow: 0 30px 100px rgba(20, 25, 40, .28);
      }
      @keyframes enter {
        from { opacity: 0; transform: translateY(16px) scale(.98); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes neck-reset {
        0%, 16%, 48%, 80%, 100% { transform: rotate(0deg); }
        30% { transform: rotate(-13deg); }
        64% { transform: rotate(13deg); }
      }
      @media (max-width: 520px) {
        .layer { padding: 16px; }
        .card { padding: 20px; }
        .visual { height: 176px; }
        svg { width: min(210px, 100%); height: 154px; }
        .actions { grid-template-columns: 1fr; }
      }
      @media (prefers-reduced-motion: reduce) {
        .card, .head-group { animation: none; }
        .layer, .card { transition: none; }
      }
    </style>
    <div class="layer">
      <section class="card" role="dialog" aria-modal="false" aria-labelledby="screen-wellness-title">
        <div class="visual" aria-hidden="true">
          <svg viewBox="0 0 180 130" role="img">
            <path d="M28 128c4-28 27-42 62-42s58 14 62 42" fill="#b9dddf"/>
            <path d="M74 85v19c0 10 32 10 32 0V85" fill="#f0c7ac"/>
            <g class="head-group">
              <ellipse cx="90" cy="55" rx="31" ry="37" fill="#f2cbb2"/>
              <path d="M59 52c0-28 14-42 34-42 19 0 31 14 31 35-10-3-20-10-26-19-7 13-21 22-39 26Z" fill="#4c5264"/>
              <circle cx="78" cy="57" r="2.4" fill="#4c5264"/>
              <circle cx="103" cy="57" r="2.4" fill="#4c5264"/>
              <path d="M82 72c5 4 12 4 17 0" fill="none" stroke="#b46f62" stroke-width="2" stroke-linecap="round"/>
            </g>
          </svg>
        </div>
        <p class="eyebrow">A gentle reset</p>
        <h2 id="screen-wellness-title">Time to reset</h2>
        <p class="copy">You’ve been focused for a while. Slowly roll or turn your neck for a moment.</p>
        <div class="actions">
          <button class="primary" type="button">Take a short break</button>
          <button class="secondary" type="button">Later</button>
        </div>
        <p class="error" role="status"></p>
      </section>
    </div>
  `

  let actionInFlight = false
  const buttons = Array.from(shadow.querySelectorAll<HTMLButtonElement>('button'))
  const error = shadow.querySelector<HTMLElement>('.error')

  const runAction = async (
    message: SnoozeWellnessReminderMessage | TakeShortBreakMessage,
  ) => {
    if (actionInFlight) return
    actionInFlight = true
    buttons.forEach((button) => (button.disabled = true))
    if (error) error.textContent = ''

    const response = await sendReminderAction(message)
    if (response) {
      acceptPageState(response.snapshot, response.reminder, response.breakMode)
      return
    }

    actionInFlight = false
    buttons.forEach((button) => (button.disabled = false))
    if (error) error.textContent = 'Could not update the reminder. Please try again.'
  }

  shadow.querySelector('.primary')?.addEventListener('click', () => {
    const message: TakeShortBreakMessage = { type: 'TAKE_SHORT_BREAK' }
    void runAction(message)
  })
  shadow.querySelector('.secondary')?.addEventListener('click', () => {
    const message: SnoozeWellnessReminderMessage = {
      type: 'SNOOZE_WELLNESS_REMINDER',
    }
    void runAction(message)
  })

  return host
}

function syncReminder(reminder: ReminderPresentation): void {
  if (reminder.stage === 'none' || document.visibilityState !== 'visible') {
    removeReminderUi()
    return
  }

  let host = document.getElementById(REMINDER_HOST_ID)
  if (!host) {
    host = createReminderUi(reminder.stage)
    document.documentElement.append(host)
  } else {
    host.dataset.stage = reminder.stage
  }

  if (reminderRefreshInterval === null) {
    reminderRefreshInterval = window.setInterval(
      () => void requestHudSnapshot(),
      REMINDER_REFRESH_MS,
    )
  }
}

function removeBreakBlockingUi(): void {
  document.getElementById(BREAK_BLOCK_HOST_ID)?.remove()
  stopBreakRefreshTimers()
  if (breakFocusHandler) {
    document.removeEventListener('focusin', breakFocusHandler, true)
    breakFocusHandler = null
  }
}

function stopBreakRefreshTimers(): void {
  if (breakRefreshInterval !== null) {
    window.clearInterval(breakRefreshInterval)
    breakRefreshInterval = null
  }
  if (breakRenderInterval !== null) {
    window.clearInterval(breakRenderInterval)
    breakRenderInterval = null
  }
}

function renderBreakBlockingUi(): void {
  const host = document.getElementById(BREAK_BLOCK_HOST_ID)
  const shadow = host?.shadowRoot
  if (!host || !shadow) return

  const title = shadow.querySelector<HTMLElement>('.title')
  const copy = shadow.querySelector<HTMLElement>('.copy')
  const countdown = shadow.querySelector<HTMLElement>('.countdown')
  if (!title || !copy || !countdown) return

  if (latestBreakMode.stage === 'in_progress') {
    title.textContent = 'Break in progress'
    copy.textContent = 'Your tabs will be ready when this short reset is complete.'
    countdown.textContent = formatClock(
      getBreakRemaining(latestBreakMode, Date.now()),
    )
  } else if (latestBreakMode.stage === 'verifying') {
    title.textContent = 'Verifying your break'
    copy.textContent = 'Use the private Break Screen to step away and begin your rest.'
    countdown.textContent = 'On-device'
  } else {
    title.textContent = 'Break required'
    copy.textContent = 'Your active session has reached its rest point.'
    countdown.textContent = formatClock(latestBreakMode.remainingMs)
  }
}

function createBreakBlockingUi(): HTMLElement {
  const host = document.createElement('div')
  host.id = BREAK_BLOCK_HOST_ID
  host.style.cssText = [
    'all:initial!important',
    'position:fixed!important',
    'inset:0!important',
    'z-index:2147483647!important',
    'display:block!important',
    'pointer-events:auto!important',
  ].join(';')

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
    <style>
      .blocker {
        box-sizing: border-box;
        display: grid;
        width: 100vw;
        height: 100vh;
        padding: 24px;
        place-items: center;
        overflow: hidden;
        background:
          radial-gradient(circle at 16% 10%, rgba(108, 159, 219, .19), transparent 35%),
          radial-gradient(circle at 88% 88%, rgba(108, 177, 181, .16), transparent 36%),
          rgba(242, 246, 249, .97);
        color: #1d1d1f;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
        text-align: center;
        overscroll-behavior: none;
      }
      .card {
        width: min(430px, calc(100vw - 32px));
        padding: 36px;
        border: 1px solid rgba(255, 255, 255, .9);
        border-radius: 28px;
        background: rgba(255, 255, 255, .88);
        box-shadow: 0 28px 90px rgba(41, 52, 81, .16);
        backdrop-filter: blur(22px) saturate(145%);
        -webkit-backdrop-filter: blur(22px) saturate(145%);
        animation: enter 360ms cubic-bezier(.2,.8,.2,1) both;
      }
      .mark {
        width: 64px;
        height: 64px;
        margin: 0 auto 22px;
        overflow: hidden;
        border-radius: 20px;
        box-shadow: 0 10px 24px rgba(61, 123, 147, .2);
      }
      .mark img {
        display: block;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .eyebrow { margin: 0 0 7px; color: #44758d; font-size: 11px; font-weight: 750; letter-spacing: .09em; text-transform: uppercase; }
      h2 { margin: 0; font-size: 34px; line-height: 1.1; letter-spacing: -.045em; }
      .copy { margin: 12px 0 6px; color: #68686f; font-size: 15px; line-height: 1.5; }
      .countdown { margin: 18px 0 22px; font-size: 28px; font-weight: 700; letter-spacing: -.03em; font-variant-numeric: tabular-nums; }
      button {
        min-width: 190px;
        min-height: 46px;
        padding: 0 20px;
        border: 0;
        border-radius: 13px;
        background: linear-gradient(155deg, #6c9fdb, #6cb1b5);
        color: #103447;
        cursor: pointer;
        font: 700 14px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        box-shadow: 0 9px 22px rgba(61, 123, 147, .24);
      }
      button:hover { filter: saturate(1.08) brightness(.97); }
      button:focus-visible { outline: 3px solid rgba(77, 137, 168, .35); outline-offset: 3px; }
      .note { margin: 14px 0 0; color: #818188; font-size: 11px; }
      @keyframes enter { from { opacity: 0; transform: scale(.98); } to { opacity: 1; transform: scale(1); } }
      @media (prefers-reduced-motion: reduce) { .card { animation: none; } }
    </style>
    <main class="blocker">
      <section class="card" aria-labelledby="screen-wellness-block-title">
        <div class="mark" aria-hidden="true">
          <img src="${chrome.runtime.getURL('icons/screen-wellness.png')}" alt="" />
        </div>
        <p class="eyebrow">Screen Wellness</p>
        <h2 class="title" id="screen-wellness-block-title">Break required</h2>
        <p class="copy">Your active session has reached its rest point.</p>
        <p class="countdown">02:00</p>
        <button type="button">Open Break Screen</button>
        <p class="note">This is browser-level Break Mode.</p>
      </section>
    </main>
  `

  const blocker = shadow.querySelector<HTMLElement>('.blocker')
  blocker?.addEventListener('wheel', (event) => event.preventDefault(), {
    passive: false,
  })
  blocker?.addEventListener('touchmove', (event) => event.preventDefault(), {
    passive: false,
  })

  const button = shadow.querySelector<HTMLButtonElement>('button')
  button?.addEventListener('click', async () => {
    const message: OpenBreakPageMessage = { type: 'OPEN_BREAK_PAGE' }
    try {
      const response = (await chrome.runtime.sendMessage(message)) as
        | BreakStateResponse
        | undefined
      if (response?.type === 'BREAK_STATE') {
        acceptPageState(response.snapshot, response.reminder, response.breakMode)
      }
    } catch {
      // The blocking layer remains safely in place if the page cannot open.
    }
  })

  breakFocusHandler = (event) => {
    if (event.target === host || !host.isConnected) return
    window.setTimeout(() => button?.focus(), 0)
  }
  document.addEventListener('focusin', breakFocusHandler, true)

  window.setTimeout(() => button?.focus(), 0)
  return host
}

function syncBreakMode(breakMode: BreakModeSnapshot): void {
  const shouldBlock =
    breakMode.stage === 'required' ||
    breakMode.stage === 'verifying' ||
    breakMode.stage === 'in_progress'
  if (!shouldBlock) {
    removeBreakBlockingUi()
    return
  }

  removeReminderUi()
  if (!document.getElementById(BREAK_BLOCK_HOST_ID)) {
    document.documentElement.append(createBreakBlockingUi())
  }
  renderBreakBlockingUi()

  if (document.visibilityState !== 'visible') {
    stopBreakRefreshTimers()
    return
  }

  if (breakRefreshInterval === null) {
    breakRefreshInterval = window.setInterval(
      () => void requestHudSnapshot(),
      2_000,
    )
  }
  if (breakRenderInterval === null) {
    breakRenderInterval = window.setInterval(renderBreakBlockingUi, 250)
  }
}

function acceptPageState(
  snapshot: UsageSnapshot,
  reminder: ReminderPresentation,
  breakMode: BreakModeSnapshot,
  showWorkingTimeHud?: boolean,
): void {
  latestSnapshot = snapshot
  latestReminder = reminder
  latestBreakMode = breakMode
  if (typeof showWorkingTimeHud === 'boolean') {
    applyWorkingTimeHudPreference(showWorkingTimeHud)
  }
  renderHud()
  syncReminder(
    breakMode.stage === 'required' ||
    breakMode.stage === 'verifying' ||
    breakMode.stage === 'in_progress'
      ? { breakDue: false, stage: 'none' }
      : reminder,
  )
  syncBreakMode(breakMode)
}

async function requestHudSnapshot(includeHidden = false): Promise<void> {
  if (!includeHidden && document.visibilityState !== 'visible') {
    return
  }

  const message: GetUsageStateMessage = { type: 'GET_USAGE_STATE' }
  try {
    const response = (await chrome.runtime.sendMessage(message)) as
      | UsageStateResponse
      | undefined

    if (response?.type === 'USAGE_STATE') {
      acceptPageState(
        response.snapshot,
        response.reminder,
        response.breakMode,
        response.showWorkingTimeHud,
      )
    }
  } catch {
    if (statusElement) {
      statusElement.textContent = 'Reload page'
      statusElement.dataset.status = 'away'
    }
  }
}

function isBreakStateChangedMessage(
  message: unknown,
): message is BreakStateChangedMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'BREAK_STATE_CHANGED' &&
    'breakMode' in message &&
    'reminder' in message &&
    'showWorkingTimeHud' in message &&
    'snapshot' in message
  )
}

function unmountHud(): void {
  document.getElementById(HUD_HOST_ID)?.remove()

  if (hudRefreshInterval !== null) window.clearInterval(hudRefreshInterval)
  if (hudRenderInterval !== null) window.clearInterval(hudRenderInterval)
  hudRefreshInterval = null
  hudRenderInterval = null

  if (hudResizeHandler) {
    window.removeEventListener('resize', hudResizeHandler)
    hudResizeHandler = null
  }
}

function hideHud(): void {
  hudDismissed = true
  unmountHud()
}

function applyWorkingTimeHudPreference(enabled: boolean): void {
  const changed = workingTimeHudEnabled !== enabled
  workingTimeHudEnabled = enabled

  if (!enabled) {
    hudDismissed = false
    unmountHud()
    return
  }

  if (changed) hudDismissed = false
  if (hudDismissed || document.getElementById(HUD_HOST_ID)) return

  if (document.documentElement) {
    mountHud()
  } else {
    document.addEventListener('DOMContentLoaded', mountHud, { once: true })
  }
}

function installHudDragging(host: HTMLElement, surface: HTMLElement): void {
  let activePointerId: number | null = null
  let pointerOffsetX = 0
  let pointerOffsetY = 0
  let currentPosition = applyHudPosition(host, getDefaultHudPosition(host))
  let positionChangedLocally = false

  const preventSelection = (event: Event) => event.preventDefault()

  const finishDragging = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return

    activePointerId = null
    if (surface.hasPointerCapture(event.pointerId)) {
      surface.releasePointerCapture(event.pointerId)
    }
    surface.classList.remove('dragging')
    document.removeEventListener('selectstart', preventSelection, true)
    void saveHudPosition(currentPosition)
  }

  surface.addEventListener('pointerdown', (event) => {
    const target = event.target
    if (
      activePointerId !== null ||
      (event.pointerType === 'mouse' && event.button !== 0) ||
      (target instanceof Element &&
        target.closest('button, a, input, select, textarea, [role="button"]'))
    ) {
      return
    }

    const bounds = host.getBoundingClientRect()
    activePointerId = event.pointerId
    positionChangedLocally = true
    pointerOffsetX = event.clientX - bounds.left
    pointerOffsetY = event.clientY - bounds.top
    currentPosition = applyHudPosition(host, {
      left: bounds.left,
      top: bounds.top,
    })
    surface.setPointerCapture(event.pointerId)
    surface.classList.add('dragging')
    document.addEventListener('selectstart', preventSelection, true)
    event.preventDefault()
  })

  surface.addEventListener('pointermove', (event) => {
    if (event.pointerId !== activePointerId) return

    currentPosition = applyHudPosition(host, {
      left: event.clientX - pointerOffsetX,
      top: event.clientY - pointerOffsetY,
    })
    event.preventDefault()
  })

  surface.addEventListener('pointerup', finishDragging)
  surface.addEventListener('pointercancel', finishDragging)
  surface.addEventListener('lostpointercapture', finishDragging)

  void loadHudPosition().then((savedPosition) => {
    if (!host.isConnected || positionChangedLocally) return
    currentPosition = applyHudPosition(
      host,
      savedPosition ?? getDefaultHudPosition(host),
    )
  })

  hudResizeHandler = () => {
    if (!host.isConnected) return
    const bounds = host.getBoundingClientRect()
    currentPosition = applyHudPosition(host, {
      left: bounds.left,
      top: bounds.top,
    })
  }
  window.addEventListener('resize', hudResizeHandler, { passive: true })
}

function mountHud(): void {
  if (
    !workingTimeHudEnabled ||
    hudDismissed ||
    !document.documentElement ||
    document.getElementById(HUD_HOST_ID)
  ) {
    return
  }

  const host = document.createElement('div')
  host.id = HUD_HOST_ID
  host.style.cssText = [
    'all:initial!important',
    'position:fixed!important',
    'top:14px!important',
    'right:14px!important',
    'z-index:2147483647!important',
    'display:block!important',
    'pointer-events:none!important',
  ].join(';')

  const shadow = host.attachShadow({ mode: 'open' })
  shadow.innerHTML = `
    <style>
      .hud {
        position: relative;
        width: 164px;
        padding: 11px 12px 10px;
        border: 1px solid rgba(255, 255, 255, 0.72);
        border-radius: 14px;
        background: rgba(249, 249, 251, 0.88);
        box-shadow: 0 10px 30px rgba(20, 24, 35, 0.16);
        color: #1d1d1f;
        font: 12px/1.3 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif;
        letter-spacing: -0.01em;
        backdrop-filter: blur(18px) saturate(150%);
        -webkit-backdrop-filter: blur(18px) saturate(150%);
        cursor: grab;
        pointer-events: auto;
        touch-action: none;
        user-select: none;
        -webkit-user-select: none;
      }
      .hud.dragging { cursor: grabbing; }
      .working-time-title {
        margin: 0 0 7px;
        color: #47758d;
        font-size: 9px;
        font-weight: 700;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }
      .due {
        display: inline-flex;
        margin: 0 0 7px;
        padding: 3px 7px;
        border-radius: 999px;
        background: rgba(255, 159, 10, 0.12);
        color: #9a5a08;
        font-size: 10px;
        font-weight: 700;
      }
      .due[hidden] { display: none; }
      .row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: center;
        gap: 10px;
        min-height: 21px;
      }
      .row + .row {
        margin-top: 2px;
        padding-top: 6px;
        border-top: 1px solid rgba(0, 0, 0, 0.07);
      }
      .status {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 650;
      }
      .status::before {
        width: 7px;
        height: 7px;
        border: 1px solid #8e8e93;
        border-radius: 50%;
        background: transparent;
        content: '';
      }
      .status[data-status='active'] {
        color: #238636;
      }
      .status[data-status='active']::before {
        border-color: #34c759;
        background: #34c759;
        box-shadow: 0 0 0 3px rgba(52, 199, 89, 0.12);
      }
      .status[data-status='away'] {
        color: #77777d;
      }
      .label {
        color: #68686d;
      }
      .time {
        font-variant-numeric: tabular-nums;
        font-weight: 700;
      }
      .close {
        position: absolute;
        top: 6px;
        right: 7px;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 50%;
        background: transparent;
        color: #8e8e93;
        cursor: pointer;
        font: 15px/20px -apple-system, BlinkMacSystemFont, sans-serif;
        text-align: center;
        pointer-events: auto;
      }
      .close:hover { background: rgba(0, 0, 0, 0.06); color: #3a3a3c; }
      .close:focus-visible { outline: 2px solid rgba(77, 137, 168, 0.48); }
    </style>
    <aside class="hud" aria-label="Screen Wellness working time">
      <p class="working-time-title">Working time</p>
      <button class="close" type="button" aria-label="Hide working time" title="Hide working time">×</button>
      <p class="due" hidden>Break due</p>
      <div class="row">
        <span class="status" data-status="paused">Connecting</span>
        <span class="time active-time">00:00</span>
      </div>
      <div class="row">
        <span class="label">Break in</span>
        <span class="time break-time">60:00</span>
      </div>
    </aside>
  `

  statusElement = shadow.querySelector('.status')
  activeTimeElement = shadow.querySelector('.active-time')
  breakTimeElement = shadow.querySelector('.break-time')
  breakDueElement = shadow.querySelector('.due')
  breakLabelElement = shadow.querySelector('.label')
  shadow.querySelector('.close')?.addEventListener('click', hideHud)
  document.documentElement.append(host)

  const surface = shadow.querySelector<HTMLElement>('.hud')
  if (surface) installHudDragging(host, surface)

  renderHud()
  void requestHudSnapshot(true)
  hudRefreshInterval = window.setInterval(
    () => void requestHudSnapshot(),
    HUD_REFRESH_MS,
  )
  hudRenderInterval = window.setInterval(renderHud, HUD_RENDER_MS)
}

function reportActivity(event: Event): void {
  const now = Date.now()

  if (
    !event.isTrusted ||
    document.visibilityState !== 'visible' ||
    now - lastReportedAt < ACTIVITY_REPORT_THROTTLE_MS
  ) {
    return
  }

  lastReportedAt = now
  const message: ActivityReportedMessage = {
    type: 'ACTIVITY_REPORTED',
    occurredAt: now,
  }

  try {
    void chrome.runtime
      .sendMessage(message)
      .then((response: ActivityRecordedResponse | undefined) => {
        if (response?.type === 'ACTIVITY_RECORDED') {
          acceptPageState(
            response.snapshot,
            response.reminder,
            response.breakMode,
            response.showWorkingTimeHud,
          )
        }
      })
      .catch(() => undefined)
  } catch {
    // The extension may have been reloaded while this page stayed open.
  }
}

if (!contentScope.__screenWellnessActivityListenerReady) {
  contentScope.__screenWellnessActivityListenerReady = true
  document.getElementById(REMINDER_HOST_ID)?.remove()
  document.getElementById(BREAK_BLOCK_HOST_ID)?.remove()
  document.getElementById(HUD_HOST_ID)?.remove()

  chrome.runtime.onMessage.addListener((message: unknown) => {
    if (!isBreakStateChangedMessage(message)) return false
    acceptPageState(
      message.snapshot,
      message.reminder,
      message.breakMode,
      message.showWorkingTimeHud,
    )
    return false
  })

  const listenerOptions: AddEventListenerOptions = {
    capture: true,
    passive: true,
  }

  for (const eventName of [
    'mousemove',
    'mousedown',
    'keydown',
    'wheel',
    'touchstart',
  ]) {
    window.addEventListener(eventName, reportActivity, listenerOptions)
  }

  window.addEventListener('focus', () => void requestHudSnapshot(), { passive: true })
  window.addEventListener('blur', () => void requestHudSnapshot(), { passive: true })
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'visible') {
        syncBreakMode(latestBreakMode)
        void requestHudSnapshot(true)
      } else {
        removeReminderUi()
        stopBreakRefreshTimers()
      }
    },
    { passive: true },
  )

  void requestHudSnapshot(true)
}
