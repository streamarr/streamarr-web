import { expect, test } from '@playwright/test'
import { servePages, type PageServer } from './pageServer'
import {
  CODEC_FIXTURES,
  judgeChannelOrder,
  CHANNEL_ORDER_PAGE,
  channelOrderMultivariant,
} from './sevenOneChannelOrder'

const PLAYLIST = '/e2e/fixtures/aac-5-1/multivariant.m3u8'
let server: PageServer

test.beforeAll(async () => {
  server = await servePages(
    new Map([
      ['/aac', { html: CHANNEL_ORDER_PAGE }],
      ['/declaration', { html: '<!doctype html><title>AAC declaration</title>' }],
      [
        PLAYLIST,
        {
          contentType: 'application/vnd.apple.mpegurl',
          body: channelOrderMultivariant(CODEC_FIXTURES.AAC.codecs),
        },
      ],
    ]),
  )
})

test.afterAll(async () => {
  await server.close()
})

test('AAC 5.1 plays to the end through hls.js on MSE with six distinct decoded channels', async ({
  page,
  browser,
}) => {
  await page.goto(`${server.origin}/aac?stream=${PLAYLIST}`)
  await page.getByRole('button', { name: 'Start' }).click()

  const measurement = await page.evaluate(() => window.channelOrder!)
  const verdict = judgeChannelOrder(measurement, 6)

  expect(verdict.result, verdict.findings.join(' ')).toBe('passed')
  expect(measurement.readings.at(-1)?.mediaTime).toBeGreaterThan(7)
  console.log(
    `${process.platform} ${browser.version()} AAC 5.1 outputs ${verdict.tones.map((tone) => tone.output).join(', ')}`,
  )
})

type Capabilities = typeof import('../src/streaming/playbackCapabilities')

test('the client declares stereo AAC for HLS when decodingInfo refuses six channels and allows two', async ({
  page,
}) => {
  await page.goto(`${server.origin}/declaration`)

  const { declaration, refusedSix } = await page.evaluate(
    async ({ path, codec }) => {
      const capabilities = (await import(/* @vite-ignore */ path)) as Capabilities
      const platform = capabilities.browserPlaybackPlatform(document.createElement('video'))
      let refusedSix = false
      const declaration = await capabilities.declarePlaybackCapabilities({
        ...platform,
        // A runner without audio hardware would ask about stereo alone.
        audioOutputChannels: async () => 6,
        decodingInfo: async (configuration) => {
          const { type, audio } = configuration
          if (type !== 'media-source' || !audio?.contentType.includes(codec)) {
            return platform.decodingInfo!(configuration)
          }
          refusedSix ||= audio.channels === '6'
          const supported = audio.channels === '2'
          return { supported, smooth: supported, powerEfficient: false }
        },
      })
      return { declaration, refusedSix }
    },
    { path: '/src/streaming/playbackCapabilities.ts', codec: CODEC_FIXTURES.AAC.codecs },
  )

  expect(refusedSix).toBe(true)
  const aac = declaration.audio.filter((entry) => entry.codec === 'AAC' && entry.hls)
  expect(aac.map((entry) => entry.maxChannels)).toEqual([2])
})
