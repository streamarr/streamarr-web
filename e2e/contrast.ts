import type { Locator, Page } from '@playwright/test'

/** WCAG 2 contrast ratio between two sRGB colors with channels from 0 to 255. */
export function contrast(one: number[], other: number[]): number {
  const luminance = (color: number[]) => {
    const [red, green, blue] = color.map((channel) => {
      const value = channel / 255
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue
  }
  const [lighter, darker] = [luminance(one), luminance(other)].sort((a, b) => b - a)
  return (lighter + 0.05) / (darker + 0.05)
}

/** An element's text color and what lies behind the text, as the browser computed them. */
export interface PaintedText {
  color: string
  /** The element first, then each ancestor outward. */
  layers: { background: string; opacity: string }[]
}

/** Reads the computed styles that `textContrast` judges. Background images are not read. */
export async function paintedText(element: Locator): Promise<PaintedText> {
  return element.evaluate((node) => {
    const layers: { background: string; opacity: string }[] = []
    for (let layer: Element | null = node; layer; layer = layer.parentElement) {
      const { backgroundColor, opacity } = getComputedStyle(layer)
      layers.push({ background: backgroundColor, opacity })
    }
    return { color: getComputedStyle(node).color, layers }
  })
}

/**
 * WCAG 2 contrast ratio of text against the nearest opaque background behind it, compositing the
 * text's alpha and every translucent background between. Throws rather than guess when no
 * background is opaque, a layer's opacity is below 1, or a color is not in sRGB.
 */
export function textContrast({ color, layers }: PaintedText): number {
  const seeThrough = layers.find(({ opacity }) => opacity !== '1')
  if (seeThrough) {
    throw new Error(`A layer behind the text has opacity ${seeThrough.opacity}`)
  }
  const backgrounds = layers.map(({ background }) => parse(background))
  const opaque = backgrounds.findIndex(({ alpha }) => alpha === 1)
  if (opaque === -1) {
    throw new Error('No opaque background lies behind the text')
  }
  const backdrop = backgrounds
    .slice(0, opaque)
    .reduceRight((below, paint) => over(paint, below), backgrounds[opaque].channels)
  return contrast(over(parse(color), backdrop), backdrop)
}

interface Paint {
  channels: number[]
  alpha: number
}

function parse(computed: string): Paint {
  const plain = /^rgba?\(([^)]+)\)$/.exec(computed)?.[1].split(',')
  // How the browser reports a `color-mix()`: each channel from 0 to 1.
  const mixed = /^color\(srgb ([^)]+)\)$/.exec(computed)?.[1].split(/[ /]+/)
  const [red, green, blue, alpha = 1] = (mixed ?? plain ?? []).map(Number)
  const paint = { channels: [red, green, blue].map((part) => (mixed ? part * 255 : part)), alpha }
  if (![...paint.channels, alpha].every(Number.isFinite)) {
    throw new Error(`Cannot read the computed color ${computed}`)
  }
  return paint
}

function over({ channels, alpha }: Paint, below: number[]): number[] {
  return channels.map((channel, index) => alpha * channel + (1 - alpha) * below[index])
}

/** The color of each pixel in an element's box as the browser paints it, read from a screenshot. */
export async function paintedPixels(element: Locator): Promise<number[][]> {
  return screenshotPixels(element.page(), await element.screenshot())
}

/** The color of each pixel in a PNG screenshot, row by row, decoded by the page's browser. */
export async function screenshotPixels(page: Page, png: Buffer): Promise<number[][]> {
  return page.evaluate(async (base64) => {
    const image = new Image()
    image.src = `data:image/png;base64,${base64}`
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.width
    canvas.height = image.height
    const context = canvas.getContext('2d')
    if (!context) {
      throw new Error('No 2D canvas to read the screenshot')
    }
    context.drawImage(image, 0, 0)
    const { data } = context.getImageData(0, 0, image.width, image.height)
    return Array.from({ length: data.length / 4 }, (_, pixel) =>
      Array.from(data.subarray(pixel * 4, pixel * 4 + 3)),
    )
  }, png.toString('base64'))
}

/**
 * A mark and what it is painted on, from the pixels of its box. The most common color is the
 * backdrop, and the pixel that contrasts most with it is the mark's solid color: the pixels along
 * the mark's edges blend the two. Throws when there are no pixels.
 */
export function paintedMark(pixels: number[][]): { mark: number[]; backdrop: number[] } {
  if (pixels.length === 0) {
    throw new Error('No pixels to read')
  }
  const counts = new Map<string, number>()
  for (const color of pixels) {
    counts.set(String(color), (counts.get(String(color)) ?? 0) + 1)
  }
  const count = (color: number[]) => counts.get(String(color)) ?? 0
  const backdrop = pixels.reduce((most, next) => (count(next) > count(most) ? next : most))
  const mark = pixels.reduce((most, next) =>
    contrast(next, backdrop) > contrast(most, backdrop) ? next : most,
  )
  return { mark, backdrop }
}
