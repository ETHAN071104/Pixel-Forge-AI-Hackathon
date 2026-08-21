# Screen Wellness — Phase 5.1

Screen Wellness is a privacy-first Manifest V3 Chrome extension. It tracks continuous active browser usage locally, presents a gentle reminder, and enters a centralized browser-level Break Mode after prolonged use. Optional, explicit on-device presence verification confirms that the user stepped away before the break countdown starts. Phase 5.1 adds a compact popup Control Center and a small, deterministic Adaptive Timing feature.

## Quick start

Prerequisites:

- Google Chrome or another Chromium browser that supports Manifest V3
- A current Node.js LTS release, including `npm`
- A webcam only if you want to test the optional local presence-verification flow

From the project directory, install dependencies and create the extension build:

```bash
npm install
npm run build
```

Then open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the generated `dist` directory. Do not select the project root or `public` directory.

## Current behavior

- The background service worker is authoritative for usage, reminder, and Break Mode state.
- Active time requires a focused Chrome window, an active system idle state, and a trusted page interaction within the last 60 seconds.
- Five minutes without accepted interaction resets the continuous session as a natural break.
- The popup and optional draggable **Working time** HUD display authoritative state with `MM:SS` precision.
- The popup Control Center edits the user's gentle reminder, required-break, break-duration, and adaptive preferences, then saves them immediately to `chrome.storage.local`.
- Adaptive Timing can adjust only the gentle reminder by a small amount around the user-selected baseline. Required Break Mode, break duration, natural-break behavior, and CV verification are not adapted.
- Phase 2 provides a gentle reminder, escalation, snooze, and one re-reminder.
- Phase 3 blocks eligible HTTP/HTTPS pages from one centralized Break Mode and opens or focuses one extension-owned Break Page.
- Phase 3.1 pushes Break Mode changes to existing tabs immediately while retaining pull-based recovery.
- Phase 4 verifies only whether a pose/person is present or absent before starting the authoritative countdown.

Browser enforcement applies only where Chrome permits the registered content script. It does not lock the operating system and cannot cover `chrome://`, the Chrome Web Store, or other restricted pages.

## Control Center settings

| Setting | Default | Allowed values |
| --- | ---: | --- |
| Gentle reminder | 60 minutes | 30–90 minutes in 5-minute steps |
| Break required | 120 minutes | 60–180 minutes in 5-minute steps, always at least 15 minutes after the gentle reminder |
| Break duration | 2 minutes | 1, 2, or 5 minutes |
| Working time | On | Show or hide the movable webpage timer |
| Adaptive timing | On | On or off |
| Adaptation strength | Balanced | Off, Low, or Balanced |

Settings are typed and normalized in `src/shared/settings.ts`. The popup never reads or writes storage directly. It sends a typed update to the authoritative background service worker, which validates and persists the complete settings object. Changing settings does not reset the current usage session. The background reconciles the existing state and broadcasts refreshed state so the Working time HUD appears or disappears on existing webpages without a browser restart.

## Adaptive Timing

Adaptive Timing is a deterministic rules engine, not machine learning. It starts from the user's gentle-reminder baseline and looks only at the last five meaningful local session outcomes:

- `natural_break_before_reminder`
- `reminder_accepted`
- `reminder_ignored`
- `manual_break`

Two or more ignored reminders can move the next gentle reminder earlier. Two or more natural breaks before the reminder can move it later. Mixed or neutral history leaves the baseline unchanged. Low strength is bounded to ±5 minutes and Balanced is bounded to ±10 minutes; Off always uses the baseline. The final result is also clamped to the 30–90 minute gentle-reminder range.

The rules and concise human-readable reason are produced by `calculateAdaptiveReminder` in `src/shared/adaptive.ts`. Each stored entry contains only an outcome, a session start timestamp used as a local session identifier, and the outcome timestamp. The array is trimmed to five entries. An outcome is rejected when its session identifier is already present, preventing one session from spamming history.

No raw keyboard or pointer activity, browsing history, camera frames, images, pose landmarks, or CV results are stored in adaptive history. Nothing is uploaded. When shortened development timings are enabled, adaptive outcomes can still be accumulated locally, but adjustments are paused so the 30/60-second test flow remains predictable.

## Verified-break flow

The background state machine is:

```text
none → required → verifying → in_progress → completed
```

1. The configured required-break threshold or **Take a Break Now** enters `required` and opens the Break Page.
2. Camera access is not requested automatically. The user reads the privacy explanation and selects **Enable camera & start**.
3. The background authorizes `verifying`; only then does the Break Page request camera access and initialize the local detector.
4. The detector must see a person at least once. A single missing detection cannot verify departure.
5. Continuous absence starts a local candidate window. Any detected pose resets it.
6. After the confirmation window, the Break Page sends only the abstract `ABSENCE_VERIFIED` event.
7. The background validates the transition, writes `breakStartedAt` and `breakEndsAt`, and enters `in_progress`.
8. Camera and detector resources are released immediately after the authoritative start is accepted.
9. Countdown completion resets usage/reminders and pushes the unlocked state to existing eligible tabs.

Refreshing in `verifying` never reopens the camera; explicit consent is required again. Refreshing in `in_progress` renders the existing stored end timestamp and does not restart verification or the countdown.

## Local computer vision

- Dependency: `@mediapipe/tasks-vision@0.10.22-rc.20250304` (pinned)
- Task: MediaPipe Pose Landmarker
- Model: Pose Landmarker Lite, float16
- Semantic output retained by the app: `present` or `absent` only
- Inference cadence: approximately 8 detections per second
- Pose count: one
- Segmentation output: disabled

The detector abstraction is in `src/break/presenceDetector.ts`. It immediately reduces each result to presence/absence and closes the result. The Break Page owns the video element, MediaStream, inference schedule, continuous-absence candidate, and resource cleanup.

The model and runtime files are committed as local extension assets:

```text
public/mediapipe/models/pose_landmarker_lite.task
public/mediapipe/wasm/vision_wasm_internal.js
public/mediapipe/wasm/vision_wasm_internal.wasm
public/mediapipe/wasm/vision_wasm_nosimd_internal.js
public/mediapipe/wasm/vision_wasm_nosimd_internal.wasm
```

Vite copies them without renaming to the equivalent `dist/mediapipe/...` paths. Application code resolves them with `chrome.runtime.getURL`; there is no runtime CDN/model download. The extension-page CSP allows local WASM compilation with `'wasm-unsafe-eval'` but does not permit remote scripts.

## Privacy architecture

- Camera permission is requested only from `break.html` after a user click.
- Normal webpages, content scripts, and the popup never request or access the camera.
- Frames remain inside the Break Page and MediaPipe runtime.
- Frames, images, video, landmarks, and model outputs are never serialized, stored, or messaged to the background.
- No video or screenshots are recorded.
- No backend, cloud inference, telemetry, analytics, accounts, or remote CV API exists.
- The background receives only typed abstract actions: begin verification, absence verified, manual fallback, or cancel verification.

The camera and local detector stop when verification succeeds, the user cancels, an error occurs, the page unmounts, or authoritative Break Mode leaves `verifying`. The camera does not remain active during the break countdown.

## Absence confirmation and fallback

Production requires three seconds of continuous absence:

```ts
export const PRODUCTION_ABSENCE_CONFIRMATION_MS = 3 * 1000
```

Development requires two seconds:

```ts
export const DEVELOPMENT_ABSENCE_CONFIRMATION_MS = 2 * 1000
```

Camera denial, missing hardware, playback errors, and detector/model initialization failures show **Retry** and **Continue without camera**. The fallback uses the same background-owned countdown transition but is not labeled CV-verified.

Phase 4 detects pose presence only. It does not recognize identity, faces, emotions, posture, head direction, neck motion, fatigue, or whether a particular person is present. Detection quality depends on camera framing, lighting, occlusion, and whether enough of a body is visible.

## Timing behavior

| Behavior | Production | Development |
| --- | ---: | ---: |
| Gentle reminder | User baseline with bounded adaptation | 30 seconds, adaptation paused |
| Required Break Mode | User-selected 60–180 minutes | 60 seconds |
| Break countdown | User-selected 1, 2, or 5 minutes | 10 seconds |
| Absence confirmation | 3 seconds | 2 seconds |
| Natural break | 5 minutes | 5 minutes |

`USE_DEVELOPMENT_REMINDER_TIMINGS` in `src/shared/config.ts` selects the development values as one centralized test mechanism. It defaults to `false`; enable it only during deliberate local timing tests. Working time visibility is no longer a build-time flag. It is a locally persisted Control Center setting and does not change timing thresholds.

## Install dependencies and build

1. Install a current [Node.js LTS release](https://nodejs.org/). It includes `npm`.
2. Open a terminal in the project directory.
3. Install the pinned MediaPipe dependency and the React/Vite/TypeScript dependencies declared in `package.json`:

   ```bash
   npm install
   ```

4. Run the TypeScript checks and production build:

   ```bash
   npm run build
   ```

The build command runs `tsc -b` before Vite. A successful build creates the loadable extension in `dist/`, including `dist/manifest.json`, the popup, background service worker, content script, Break Page, icon, and local MediaPipe files.

For a reproducible install from the committed `package-lock.json`, you may use `npm ci` instead of `npm install`. If dependencies are already installed, normally only `npm run build` is required after source changes.

## Load the unpacked extension

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked** and select this project's `dist` directory—not the repository root and not `public`.
4. Pin **Screen Wellness** from Chrome's Extensions menu if you want quick access to the Control Center.
5. Open a normal `http://` or `https://` webpage and use the extension popup.

After changing the code:

1. Run `npm run build` again.
2. Return to `chrome://extensions` and select **Reload** on the Screen Wellness card.
3. Reload webpages that were already open so Chrome replaces their old content-script context.

Chrome does not allow the content script to run on `chrome://` pages, the Chrome Web Store, or some other protected pages. Test the HUD, reminders, and blocking layer on a normal HTTP/HTTPS webpage.

Once the updated content script is installed, Break Mode lock/unlock transitions propagate without webpage refreshes.

### Local verification troubleshooting

If the Break Page reports that local verification is unavailable immediately after a rebuild, reload the extension itself on `chrome://extensions`; refreshing only `break.html` does not reload manifest changes. MediaPipe requires the loaded extension CSP to include `'wasm-unsafe-eval'`. In Break Page DevTools, the effective policy should include:

```text
script-src 'self' 'wasm-unsafe-eval'; object-src 'self'
```

After reloading the extension, close any stale Break Page tab and reopen it from the popup or blocking layer.

## Phase 5.1 manual verification checklist

- [ ] Open the popup and confirm the current session, next reminder, status, Break settings, Adaptive status, and **Take a Break Now** action render cleanly.
- [ ] Change every setting, close and reopen the popup, and confirm the values persist.
- [ ] Turn **Working time** off and on; confirm existing normal webpages remove and restore the draggable timer immediately.
- [ ] Set Gentle reminder to 90 minutes and confirm Break required cannot be earlier than 105 minutes.
- [ ] Select each break duration and, with production timings enabled, confirm the Break Page uses the selected duration.
- [ ] Turn Adaptive Timing off and confirm the effective reminder equals the baseline.
- [ ] With production timings enabled, seed two ignored outcomes and confirm Low is no more than 5 minutes earlier and Balanced is no more than 10 minutes earlier.
- [ ] Seed two natural-break outcomes and confirm the reminder moves later within the same bounds.
- [ ] Confirm the popup provides a plain-language reason whenever an adjustment is active.
- [ ] Confirm the HUD reflects the effective gentle-reminder countdown after a settings change.
- [ ] Change settings during an active session and confirm accumulated usage does not reset.
- [ ] Select **Take a Break Now** and confirm it enters the existing Break Page verification workflow.
- [ ] Inspect `chrome.storage.local`: `adaptiveHistory` contains at most five abstract outcomes and contains no CV, image, frame, or raw input data.
- [ ] Confirm repeated actions in one session do not append duplicate adaptive outcomes.
- [ ] Confirm no analytics or network requests were introduced.

## Phase 4 regression checklist

- [ ] Enter Break Mode and confirm the camera does not activate automatically.
- [ ] Select **Enable camera & start**, accept permission, and confirm the local preview appears.
- [ ] Remain in view and confirm **Person detected**.
- [ ] Briefly occlude or move out of view and confirm one miss does not begin the break.
- [ ] Return before the absence window completes and confirm progress resets.
- [ ] Leave view for the full configured window and confirm **Break verified**.
- [ ] Confirm Chrome's camera indicator turns off immediately after verification.
- [ ] Confirm the configured break countdown begins only after verification and persists across refresh.
- [ ] Confirm all normal tabs stay blocked in `verifying` and `in_progress`, then unlock without refresh after completion.
- [ ] Deny camera access and confirm **Retry** and **Continue without camera** are available.
- [ ] Use the fallback and confirm it starts the same authoritative countdown without a verified label.
- [ ] Refresh while `verifying`; confirm the camera stays off until another explicit click.
- [ ] Cancel verification and confirm the camera stops and state returns to `required`.
- [ ] Confirm popup **Take a Break Now** enters the same verified-break workflow.
- [ ] Confirm Phase 2 reminder UI is absent throughout Break Mode.
- [ ] Inspect Break Page DevTools Network: model and WASM requests must use `chrome-extension://` and no CV/frame request may leave the extension.
- [ ] Confirm the manifest has only `idle` and `storage` permissions and no camera or remote host permission.

## Project structure

```text
public/manifest.json                    MV3 manifest and local-WASM CSP
public/icons/screen-wellness.png        Extension icon and visual brand source
public/mediapipe/                       Local Pose Landmarker model and WASM assets
src/background/index.ts                Authoritative usage/reminder/Break Mode state machines
src/break/BreakPage.tsx                Consent, camera lifecycle, absence confirmation, fallback
src/break/presenceDetector.ts          Isolated MediaPipe presence abstraction
src/content/index.ts                   Activity, HUD, reminders, and browser blocking
src/popup/                              React Control Center and manual Break Mode entry
src/shared/config.ts                    Centralized production/development timings
src/shared/settings.ts                  Typed settings defaults, validation, and persistence
src/shared/adaptive.ts                  Five-outcome history and deterministic timing rules
src/shared/messages.ts                  Typed runtime messages and snapshots
src/shared/storage.ts                   Typed local state persistence
```
