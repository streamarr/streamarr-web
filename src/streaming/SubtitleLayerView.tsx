import { type RefObject, useEffect, useEffectEvent, useRef } from 'react'
import styles from './Player.module.css'
import { readOriginalDocument, type SessionSubtitles, type SubtitleLayer } from './subtitleLayer'

/**
 * The view in which the subtitle layer draws the document at `documentUrl` with every font of its
 * stream session, or nothing while it is null. A new `attempt` reads the document again, and only
 * the read the view still waits for reports whether the document loaded.
 */
export function SubtitleLayerView({
  videoRef,
  layer,
  documentUrl,
  fonts,
  attempt,
  onDocumentLoaded,
  onDocumentFailed,
}: Readonly<{
  videoRef: RefObject<HTMLVideoElement | null>
  layer: SubtitleLayer | undefined
  documentUrl: string | null
  fonts: SessionSubtitles['fonts']
  attempt: number
  onDocumentLoaded: (documentUrl: string) => void
  onDocumentFailed: () => void
}>) {
  const viewRef = useRef<HTMLDivElement>(null)
  const loaded = useEffectEvent(onDocumentLoaded)
  const failed = useEffectEvent(onDocumentFailed)
  useEffect(() => {
    const video = videoRef.current
    const view = viewRef.current
    if (!layer || !video || !view || documentUrl === null) {
      return undefined
    }
    const reading = new AbortController()
    let stopDrawing: (() => void) | undefined
    void readOriginalDocument(documentUrl, reading.signal).then((document) => {
      if (reading.signal.aborted) return
      if (document === null) {
        failed()
        return
      }
      loaded(documentUrl)
      stopDrawing = layer.draw(
        { video, layer: view },
        { document, fontUrls: fonts.map((font) => font.url) },
      )
    })
    return () => {
      reading.abort()
      stopDrawing?.()
    }
  }, [layer, videoRef, documentUrl, fonts, attempt])
  return <div ref={viewRef} className={styles.subtitleLayer} data-testid="subtitle-layer" />
}
