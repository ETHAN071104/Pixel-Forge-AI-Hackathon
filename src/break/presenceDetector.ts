import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'

export type PresenceObservation = 'present' | 'absent'

export type PresenceDetector = {
  close: () => void
  observe: (video: HTMLVideoElement, timestampMs: number) => PresenceObservation
}

const WASM_ASSET_ROOT = 'mediapipe/wasm'
const POSE_MODEL_ASSET = 'mediapipe/models/pose_landmarker_lite.task'
const MINIMAL_WASM_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

async function verifyWasmPolicy(): Promise<void> {
  try {
    await WebAssembly.compile(MINIMAL_WASM_MODULE)
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Local WebAssembly is blocked. Reload the extension from chrome://extensions and retry. ${details}`,
    )
  }
}

export async function createLocalPresenceDetector(): Promise<PresenceDetector> {
  await verifyWasmPolicy()
  const wasmFileset = await FilesetResolver.forVisionTasks(
    chrome.runtime.getURL(WASM_ASSET_ROOT),
  )
  const poseLandmarker = await PoseLandmarker.createFromOptions(wasmFileset, {
    baseOptions: {
      delegate: 'CPU',
      modelAssetPath: chrome.runtime.getURL(POSE_MODEL_ASSET),
    },
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
    numPoses: 1,
    outputSegmentationMasks: false,
    runningMode: 'VIDEO',
  })

  return {
    close: () => poseLandmarker.close(),
    observe: (video, timestampMs) => {
      const result = poseLandmarker.detectForVideo(video, timestampMs)
      const observation = result.landmarks.length > 0 ? 'present' : 'absent'
      result.close()
      return observation
    },
  }
}
