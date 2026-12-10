import JASSUB from 'jassub'
import fallbackFontUrl from 'jassub/dist/default.woff2?url'
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import wasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'
import wasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import workerUrl from 'jassub/dist/worker/worker.js?worker&url'
import type { DrawSubtitles, SubtitleLayer } from './subtitleLayer'

// JASSUB's own Liberation Sans: libass draws a line in it when no font of the media file holds it.
const FALLBACK_FONT = 'liberation sans'

/** The web player's subtitle layer: libass, through JASSUB, draws ASS original documents. */
export const jassubSubtitleLayer: SubtitleLayer = { formats: ['ASS'], draw: drawWithJassub }

// Each drawing gets its own canvas, since JASSUB hands a canvas's control to its worker for good.
// Only the media file's fonts and the fallback are drawn, never a font of this machine or the web.
function drawWithJassub(
  ...[{ video, layer }, { documentUrl, fontUrls }]: Parameters<DrawSubtitles>
): ReturnType<DrawSubtitles> {
  const canvas = document.createElement('canvas')
  layer.append(canvas)
  let drawing: JASSUB
  try {
    drawing = new JASSUB({
      video,
      canvas,
      subUrl: documentUrl,
      fonts: [...fontUrls, fallbackFontUrl],
      defaultFont: FALLBACK_FONT,
      queryFonts: false,
      workerUrl,
      wasmUrl,
      wasmWorkerUrl,
      modernWasmUrl,
      modernWasmWorkerUrl,
    })
  } catch (error) {
    canvas.remove()
    reportFailure(error)
    return () => undefined
  }
  let stopped = false
  void drawing.ready.then(
    () => {
      if (!stopped) drawShownFrame(drawing, video)
    },
    (error: unknown) => {
      if (!stopped) reportFailure(error)
    },
  )
  return () => {
    stopped = true
    void drawing.destroy().catch(() => undefined)
  }
}

// JASSUB draws at each new frame, so a paused or stalled video shows no subtitle until it moves.
function drawShownFrame(drawing: JASSUB, video: HTMLVideoElement) {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return
  }
  void drawing
    .manualRender({
      mediaTime: video.currentTime,
      width: video.videoWidth,
      height: video.videoHeight,
      expectedDisplayTime: performance.now(),
    })
    .catch(reportFailure)
}

// The video plays on without the subtitle; the console tells a developer why it is missing.
function reportFailure(error: unknown) {
  console.error('The subtitle layer could not draw its subtitle.', error)
}
