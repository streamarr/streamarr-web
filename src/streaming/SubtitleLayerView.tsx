import { type RefObject, useEffect, useRef } from 'react'
import styles from './Player.module.css'
import { readOriginalDocument, type SessionSubtitles, type SubtitleLayer } from './subtitleLayer'

/**
 * The view above the video in which the subtitle layer draws the original document at
 * `documentUrl` with every font of its stream session, once the document is read; it draws nothing
 * while `documentUrl` is null.
 */
export function SubtitleLayerView({
  videoRef,
  layer,
  documentUrl,
  fonts,
}: Readonly<{
  videoRef: RefObject<HTMLVideoElement | null>
  layer: SubtitleLayer | undefined
  documentUrl: string | null
  fonts: SessionSubtitles['fonts']
}>) {
  const viewRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const video = videoRef.current
    const view = viewRef.current
    if (!layer || !video || !view || documentUrl === null) {
      return undefined
    }
    const reading = new AbortController()
    let stopDrawing: (() => void) | undefined
    void readOriginalDocument(documentUrl, reading.signal).then((document) => {
      if (document === null || reading.signal.aborted) return
      stopDrawing = layer.draw(
        { video, layer: view },
        { document, fontUrls: fonts.map((font) => font.url) },
      )
    })
    return () => {
      reading.abort()
      stopDrawing?.()
    }
  }, [layer, videoRef, documentUrl, fonts])
  return <div ref={viewRef} className={styles.subtitleLayer} data-testid="subtitle-layer" />
}
