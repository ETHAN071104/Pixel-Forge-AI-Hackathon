import { useCallback, useEffect, useRef, useState } from 'react'
import { ABSENCE_CONFIRMATION_MS } from '../shared/config'
import type {
  AbsenceVerifiedMessage,
  BeginBreakVerificationMessage,
  BreakModeSnapshot,
  BreakStateResponse,
  CancelBreakVerificationMessage,
  GetBreakStateMessage,
  StartManualBreakMessage,
} from '../shared/messages'
import {
  createLocalPresenceDetector,
  type PresenceDetector,
} from './presenceDetector'

const STATE_REFRESH_MS = 2_000
const DETECTION_INTERVAL_MS = 125

type BreakPageMessage =
  | GetBreakStateMessage
  | BeginBreakVerificationMessage
  | AbsenceVerifiedMessage
  | StartManualBreakMessage
  | CancelBreakVerificationMessage

type VerificationUiState =
  | 'ready'
  | 'initializing'
  | 'awaiting_presence'
  | 'present'
  | 'absence_candidate'
  | 'verified'
  | 'error'

const EMPTY_BREAK_MODE: BreakModeSnapshot = {
  breakEndsAt: null,
  breakRequiredAt: null,
  breakStartedAt: null,
  remainingMs: 0,
  sampledAt: Date.now(),
  stage: 'none',
}

function formatCountdown(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function cameraErrorMessage(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return 'Camera permission was not granted.'
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return 'No available camera was found.'
    }
    if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
      return 'The camera is currently unavailable to this page.'
    }
  }

  if (error instanceof Error) {
    if (error.message.includes('Local WebAssembly is blocked')) {
      return 'Local AI is blocked by the currently loaded extension policy. Reload Screen Wellness on chrome://extensions, reopen the Break Page, and retry.'
    }
    if (
      error.message.includes('Failed to fetch') ||
      error.message.includes('model') ||
      error.message.includes('Wasm')
    ) {
      return `Local AI assets could not initialize. ${error.message}`
    }
    return `Local verification unavailable. ${error.message}`
  }
  return 'Local verification unavailable.'
}

async function sendBreakMessage(
  message: BreakPageMessage,
): Promise<BreakModeSnapshot> {
  const response = (await chrome.runtime.sendMessage(message)) as
    | BreakStateResponse
    | undefined
  if (response?.type !== 'BREAK_STATE') {
    throw new Error('Break state is unavailable.')
  }
  return response.breakMode
}

export function BreakPage() {
  const [breakMode, setBreakMode] = useState(EMPTY_BREAK_MODE)
  const [visualNow, setVisualNow] = useState(Date.now())
  const [isLoading, setIsLoading] = useState(true)
  const [actionInFlight, setActionInFlight] = useState(false)
  const [cameraActive, setCameraActive] = useState(false)
  const [verificationUi, setVerificationUi] =
    useState<VerificationUiState>('ready')
  const [absenceProgress, setAbsenceProgress] = useState(0)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [verificationError, setVerificationError] = useState<string | null>(null)
  const [showVerifiedConfirmation, setShowVerifiedConfirmation] = useState(false)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const detectorRef = useRef<PresenceDetector | null>(null)
  const detectionTimerRef = useRef<number | null>(null)
  const verificationSessionRef = useRef(0)

  const releaseVerificationResources = useCallback((updateUi = true) => {
    verificationSessionRef.current += 1

    if (detectionTimerRef.current !== null) {
      window.clearTimeout(detectionTimerRef.current)
      detectionTimerRef.current = null
    }

    try {
      detectorRef.current?.close()
    } catch {
      // Camera shutdown must continue even if detector disposal fails.
    }
    detectorRef.current = null

    streamRef.current?.getTracks().forEach((track) => {
      try {
        track.stop()
      } catch {
        // Continue releasing any remaining tracks.
      }
    })
    streamRef.current = null

    const video = videoRef.current
    if (video) {
      video.pause()
      video.srcObject = null
    }

    if (updateUi) setCameraActive(false)
  }, [])

  const refreshState = useCallback(async () => {
    try {
      const next = await sendBreakMessage({ type: 'GET_BREAK_STATE' })
      setBreakMode(next)
      setVisualNow(Date.now())
      setRuntimeError(null)
    } catch {
      setRuntimeError('Break status is temporarily unavailable.')
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshState()
    const refreshInterval = window.setInterval(
      () => void refreshState(),
      STATE_REFRESH_MS,
    )
    const visualInterval = window.setInterval(
      () => setVisualNow(Date.now()),
      250,
    )
    return () => {
      window.clearInterval(refreshInterval)
      window.clearInterval(visualInterval)
    }
  }, [refreshState])

  useEffect(() => {
    if (breakMode.stage !== 'in_progress' || breakMode.breakEndsAt === null) return
    const delay = Math.max(0, breakMode.breakEndsAt - Date.now()) + 50
    const completionCheck = window.setTimeout(() => void refreshState(), delay)
    return () => window.clearTimeout(completionCheck)
  }, [breakMode.breakEndsAt, breakMode.stage, refreshState])

  useEffect(() => {
    if (breakMode.stage !== 'verifying') {
      releaseVerificationResources()
    }
  }, [breakMode.stage, releaseVerificationResources])

  useEffect(
    () => () => releaseVerificationResources(false),
    [releaseVerificationResources],
  )

  useEffect(() => {
    if (!showVerifiedConfirmation) return
    const timer = window.setTimeout(() => setShowVerifiedConfirmation(false), 900)
    return () => window.clearTimeout(timer)
  }, [showVerifiedConfirmation])

  async function startVerification() {
    if (actionInFlight) return

    releaseVerificationResources()
    const sessionId = verificationSessionRef.current
    setActionInFlight(true)
    setVerificationUi('initializing')
    setVerificationError(null)
    setShowVerifiedConfirmation(false)
    setAbsenceProgress(0)

    try {
      const verifyingState = await sendBreakMessage({
        type: 'BEGIN_BREAK_VERIFICATION',
      })
      if (verifyingState.stage !== 'verifying') {
        throw new Error('Break verification is no longer available.')
      }
      if (verificationSessionRef.current !== sessionId) return
      setBreakMode(verifyingState)

      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera access is not supported.')
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: 'user',
          height: { ideal: 480 },
          width: { ideal: 640 },
        },
      })
      if (verificationSessionRef.current !== sessionId) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }

      streamRef.current = stream
      setCameraActive(true)
      const video = videoRef.current
      if (!video) throw new Error('Camera preview is unavailable.')
      video.srcObject = stream
      await video.play()

      const detector = await createLocalPresenceDetector()
      if (verificationSessionRef.current !== sessionId) {
        detector.close()
        return
      }
      detectorRef.current = detector
      setVerificationUi('awaiting_presence')
      setActionInFlight(false)

      let sawInitialPresence = false
      let absenceCandidateStartedAt: number | null = null
      let verificationSent = false

      const failVerification = (error: unknown) => {
        if (verificationSessionRef.current !== sessionId) return
        console.error('Screen Wellness local verification failed.', error)
        releaseVerificationResources()
        setVerificationUi('error')
        setVerificationError(cameraErrorMessage(error))
        setActionInFlight(false)
      }

      const acceptVerifiedAbsence = async () => {
        try {
          const next = await sendBreakMessage({ type: 'ABSENCE_VERIFIED' })
          if (verificationSessionRef.current !== sessionId) return
          if (next.stage !== 'in_progress') {
            throw new Error('Absence verification was not accepted.')
          }

          releaseVerificationResources()
          setVerificationUi('verified')
          setShowVerifiedConfirmation(true)
          setBreakMode(next)
          setVisualNow(Date.now())
          setVerificationError(null)
        } catch (error) {
          failVerification(error)
        }
      }

      const runDetection = () => {
        if (
          verificationSessionRef.current !== sessionId ||
          verificationSent ||
          !detectorRef.current ||
          !videoRef.current
        ) {
          return
        }

        try {
          const videoElement = videoRef.current
          if (videoElement.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
            detectionTimerRef.current = window.setTimeout(
              runDetection,
              DETECTION_INTERVAL_MS,
            )
            return
          }

          const observation = detectorRef.current.observe(
            videoElement,
            performance.now(),
          )
          const now = Date.now()

          if (observation === 'present') {
            sawInitialPresence = true
            absenceCandidateStartedAt = null
            setAbsenceProgress(0)
            setVerificationUi('present')
          } else if (!sawInitialPresence) {
            absenceCandidateStartedAt = null
            setAbsenceProgress(0)
            setVerificationUi('awaiting_presence')
          } else {
            absenceCandidateStartedAt ??= now
            const elapsed = now - absenceCandidateStartedAt
            setAbsenceProgress(Math.min(1, elapsed / ABSENCE_CONFIRMATION_MS))
            setVerificationUi('absence_candidate')

            if (elapsed >= ABSENCE_CONFIRMATION_MS) {
              verificationSent = true
              setVerificationUi('verified')
              void acceptVerifiedAbsence()
              return
            }
          }

          detectionTimerRef.current = window.setTimeout(
            runDetection,
            DETECTION_INTERVAL_MS,
          )
        } catch (error) {
          failVerification(error)
        }
      }

      runDetection()
    } catch (error) {
      if (verificationSessionRef.current !== sessionId) return
      console.error('Screen Wellness local verification failed.', error)
      releaseVerificationResources()
      setVerificationUi('error')
      setVerificationError(cameraErrorMessage(error))
      setActionInFlight(false)
    }
  }

  async function startManualBreak() {
    if (actionInFlight) return
    setActionInFlight(true)
    releaseVerificationResources()

    try {
      const next = await sendBreakMessage({ type: 'START_MANUAL_BREAK' })
      if (next.stage !== 'in_progress') {
        throw new Error('The fallback break was not accepted.')
      }
      setBreakMode(next)
      setVisualNow(Date.now())
      setVerificationUi('ready')
      setVerificationError(null)
      setShowVerifiedConfirmation(false)
      setRuntimeError(null)
    } catch {
      setVerificationUi('error')
      setVerificationError('The manual break could not start. Please try again.')
    } finally {
      setActionInFlight(false)
    }
  }

  async function cancelVerification() {
    if (actionInFlight) return
    setActionInFlight(true)
    releaseVerificationResources()

    try {
      const next = await sendBreakMessage({ type: 'CANCEL_BREAK_VERIFICATION' })
      setBreakMode(next)
      setVerificationUi('ready')
      setVerificationError(null)
    } catch {
      setVerificationUi('error')
      setVerificationError('Verification could not be cancelled. Please try again.')
    } finally {
      setActionInFlight(false)
    }
  }

  const remainingMs =
    breakMode.stage === 'in_progress' && breakMode.breakEndsAt !== null
      ? Math.max(0, breakMode.breakEndsAt - visualNow)
      : breakMode.remainingMs
  const stage = isLoading ? 'loading' : breakMode.stage
  const canVerify = stage === 'required' || stage === 'verifying'
  const cameraHeroVisible = cameraActive && canVerify
  const breakHeroVisible = cameraHeroVisible || stage === 'in_progress'

  return (
    <main className={`break-shell stage-${stage}`}>
      <section className={`break-card ${breakHeroVisible ? 'break-card-camera' : ''}`}>
        <div className="breathing-mark" aria-hidden="true">
          <img src="icons/screen-wellness.png" alt="" />
        </div>

        {canVerify && verificationUi === 'ready' && (
          <>
            <p className="eyebrow">Private break verification</p>
            <h1>{stage === 'verifying' ? 'Camera paused.' : 'Take a break.'}</h1>
            <p className="lead">
              Enable your camera briefly so on-device pose detection can confirm
              that you stepped away. No video is recorded or uploaded.
            </p>
            <button type="button" onClick={startVerification} disabled={actionInFlight}>
              {actionInFlight ? 'Preparing…' : 'Enable camera & start'}
            </button>
            <p className="support">Your break countdown starts only after absence is verified.</p>
          </>
        )}

        {canVerify && verificationUi === 'initializing' && !cameraHeroVisible && (
          <>
            <p className="eyebrow">On-device verification</p>
            <h1>Initializing local AI…</h1>
            <p className="lead">Keep this page open while the local pose model prepares.</p>
          </>
        )}

        {canVerify && verificationUi === 'awaiting_presence' && !cameraHeroVisible && (
          <>
            <p className="eyebrow">Camera active</p>
            <h1>Move into view.</h1>
            <p className="lead">We need to detect you once before confirming that you stepped away.</p>
          </>
        )}

        {canVerify && verificationUi === 'present' && !cameraHeroVisible && (
          <>
            <p className="eyebrow status-present">Person detected</p>
            <h1>Step away.</h1>
            <p className="lead">Leave the camera view and give your eyes a real pause.</p>
          </>
        )}

        {canVerify && verificationUi === 'absence_candidate' && !cameraHeroVisible && (
          <>
            <p className="eyebrow">Camera active</p>
            <h1>Step away.</h1>
            <p className="lead">Leave the camera view and give your eyes a real pause.</p>
            <div
              className="absence-progress"
              role="progressbar"
              aria-label="Absence confirmation progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(absenceProgress * 100)}
            >
              <span style={{ width: `${absenceProgress * 100}%` }} />
            </div>
          </>
        )}

        {canVerify && verificationUi === 'verified' && (
          <>
            <p className="eyebrow status-present">Verified locally</p>
            <h1>Break verified ✓</h1>
            <p className="lead">Starting your break countdown now.</p>
          </>
        )}

        {canVerify && verificationUi === 'error' && (
          <>
            <p className="eyebrow">Camera unavailable</p>
            <h1>Local verification unavailable.</h1>
            <p className="lead">{verificationError}</p>
            <div className="button-group">
              <button type="button" onClick={startVerification} disabled={actionInFlight}>
                Retry
              </button>
              <button
                className="secondary-button"
                type="button"
                onClick={startManualBreak}
                disabled={actionInFlight}
              >
                Continue without camera
              </button>
            </div>
          </>
        )}

        <div
          className={`preview-shell ${breakHeroVisible ? '' : 'preview-hidden'} ${stage === 'in_progress' ? 'preview-resting' : ''}`}
          aria-hidden={!breakHeroVisible}
        >
          <video
            ref={videoRef}
            autoPlay
            muted
            playsInline
            aria-hidden={!cameraHeroVisible}
            aria-label={cameraHeroVisible ? 'Local camera preview' : undefined}
          />
          {cameraHeroVisible && <span className="camera-live">Camera on</span>}
          {stage === 'in_progress' && <span className="camera-live camera-off">Camera off</span>}
          <span className="preview-privacy">
            {stage === 'in_progress' ? 'Private break' : 'Preview blurred'}
          </span>
          <div className="preview-copy" role="status" aria-live="polite">
            {verificationUi === 'initializing' && (
              <>
                <p className="preview-status">On-device verification</p>
                <h1>Initializing local AI...</h1>
                <p>Keep this page open while the local pose model prepares.</p>
              </>
            )}
            {verificationUi === 'awaiting_presence' && (
              <>
                <p className="preview-status">Camera active</p>
                <h1>Move into view.</h1>
                <p>We need to detect you once before confirming that you stepped away.</p>
              </>
            )}
            {verificationUi === 'present' && (
              <>
                <p className="preview-status status-detected">Person detected</p>
                <h1>Step away.</h1>
                <p>Leave the camera view and give your eyes a real pause.</p>
              </>
            )}
            {verificationUi === 'absence_candidate' && (
              <>
                <p className="preview-status">Camera active</p>
                <h1>Step away.</h1>
                <p>Leave the camera view and give your eyes a real pause.</p>
                <div
                  className="absence-progress preview-progress"
                  role="progressbar"
                  aria-label="Absence confirmation progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(absenceProgress * 100)}
                >
                  <span style={{ width: `${absenceProgress * 100}%` }} />
                </div>
              </>
            )}
            {stage === 'in_progress' && (
              <>
                <p className={`preview-status ${showVerifiedConfirmation ? 'status-detected' : ''}`}>
                  {showVerifiedConfirmation ? 'Verified locally' : 'Break in progress'}
                </p>
                <h1 className="preview-countdown">{formatCountdown(remainingMs)}</h1>
                <p>
                  {showVerifiedConfirmation
                    ? 'Camera off. Your break has started.'
                    : 'Step away, breathe, and let your eyes rest.'}
                </p>
              </>
            )}
          </div>
        </div>

        {cameraActive && canVerify && verificationUi !== 'verified' && (
          <button
            className="text-button"
            type="button"
            onClick={cancelVerification}
            disabled={actionInFlight}
          >
            Cancel verification
          </button>
        )}

        {stage === 'completed' && (
          <>
            <p className="eyebrow">Screen Wellness</p>
            <h1>Break complete</h1>
            <p className="lead">Welcome back. Your active session has been reset.</p>
            <button type="button" onClick={() => window.close()}>
              Return to browsing
            </button>
          </>
        )}

        {(stage === 'none' || stage === 'loading') && (
          <>
            <p className="eyebrow">Screen Wellness</p>
            <h1>{stage === 'loading' ? 'Preparing your break…' : 'No break is required'}</h1>
            <p className="lead">
              {stage === 'loading'
                ? 'Checking your on-device session state.'
                : 'You can return to browsing whenever you’re ready.'}
            </p>
            {stage === 'none' && (
              <button type="button" onClick={() => window.close()}>
                Return to browsing
              </button>
            )}
          </>
        )}

        <p className="error" role="status">{runtimeError}</p>
        <p className="privacy">
          Processed on this device. No video is recorded or uploaded.
        </p>
      </section>
    </main>
  )
}
