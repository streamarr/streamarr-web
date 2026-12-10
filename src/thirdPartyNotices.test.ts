import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import viteConfig from '../vite.config'

const SHIPPED = 'public/licenses'

const BUNDLED_PACKAGE_LIST = 'licenses/bundled-packages.txt'

// Pinned so a changed text is a deliberate change, as the server pins its packaged license.
const PINNED: Record<string, string> = {
  'Apache-2.0.txt': '074e6e32c86a4c0ef8b3ed25b721ca23aca83df277cd88106ef7177c354615ff',
  'Brotli-MIT.txt': '3d180008e36922a4e8daec11c34c7af264fed5962d07924aea928c38e8663c94',
  'FreeType-FTL.txt': '5a5ee54c5001bbad1cdc1a57cc3dd4c42199b2da09d39c7ee41fab002d02967f',
  'FriBidi-LGPL-2.1.txt': '32434afcc8666ba060e111d715bfdb6c2d5dd8a35fa4d3ab8ad67d8f850d2f2b',
  'HarfBuzz-MIT.txt': 'ba8f810f2455c2f08e2d56bb49b72f37fcf68f1f4fade38977cfd7372050ad64',
  'JetBrainsMono-OFL.txt': '30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad',
  'LiberationSans-OFL.txt': '93fed46019c38bbe566b479d22148e2e8a1e85ada614accb0211c37b2c61c19b',
  'MIT.txt': 'b05785f9f18e6716bab63424b11454513b9943a222595b70411009202fc592b5',
  'blurhash-MIT.txt': 'e2066f9b0007ff98f6ab4677b2e2016a5cb183fe9d43d02570b56f4cb6fa76f0',
  'qss-MIT.txt': '306fa513e39b23a6e8747520de761809d206b99800ef41907b530226574c59ae',
  'react-remove-scroll-bar-MIT.txt':
    'a79aae0c0f21990d9d963bb3c5a79cdcea9a46f8523ba55c58d7fe776b6ebc84',
  'SpaceGrotesk-OFL.txt': 'c6dec685825f73b18c20926fddc65e8315642e12986f15db0699170940a09efc',
  'hls.js-embedded-notices.txt': '216611c65a5966fdd1ff3ec6b3d003af489af183ad847669081702c41aab2a6d',
  'jassub-MIT.txt': 'f300758600ecf59b736407f80f6dc8338a9879a062c6bcb16cc739d14814ec75',
  'jassub-libraries-COPYRIGHT.txt':
    'd89e63afb2f712905ac7ee2785af67967110625103f21ba8f48e364c4eaf0edc',
  'libass-ISC.txt': 'f7e30699d02798351e7f839e3d3bfeb29ce65e44efa7735c225464c4fd7dfe9c',
  'lucide-ISC.txt': 'b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57',
  'rolldown-MIT.txt': '23ecfff35a5a2e80d92142f75228912c3b1abc4b5a8337a821ff4397e2f9f734',
  'rolldown-THIRD-PARTY-LICENSE.txt':
    '06ca95d152cebd84d9b67ca6db331a35918fc6a4958f7fb4c6f235a86f74f8e0',
  'vite-MIT.txt': '692057af3d664cbb79ac38293eb50aa3c4987f8182e2a440136e59e08f1b4a54',
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('third-party notices', () => {
  it('shouldShipEveryLicenseTextTheNoticesNameAtItsPinnedBytes', () => {
    const notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8')
    const shipped = readdirSync(SHIPPED).sort()
    expect(shipped).toEqual(Object.keys(PINNED).sort())
    for (const file of shipped) {
      expect(notices).toContain(`${SHIPPED}/${file}`)
      expect(sha256(readFileSync(`${SHIPPED}/${file}`))).toBe(PINNED[file])
    }
  })

  it.each([
    ['lucide-ISC.txt', 'node_modules/lucide-react/LICENSE'],
    ['jassub-MIT.txt', 'node_modules/jassub/LICENSE'],
    ['rolldown-MIT.txt', 'node_modules/rolldown/LICENSE'],
    ['rolldown-THIRD-PARTY-LICENSE.txt', 'node_modules/rolldown/THIRD-PARTY-LICENSE'],
  ])('shouldShipTheLicense %s ByteIdenticalToThePinnedPackage', (shipped, packaged) => {
    expect(readFileSync(`${SHIPPED}/${shipped}`)).toEqual(readFileSync(packaged))
  })

  it('shouldShipViteOwnLicenseAsThePinnedPackageWritesItWhenItsFileAddsItsDependencies', () => {
    const packaged = readFileSync('node_modules/vite/LICENSE.md', 'utf8')
    expect(packaged).toContain(readFileSync(`${SHIPPED}/vite-MIT.txt`, 'utf8'))
  })

  it('shouldShipEachNoticeOfDerivedCodeAsThePinnedHlsJsBuildWritesItWhenItsLicenseFileLacksThem', () => {
    const packaged = readFileSync('node_modules/hls.js/dist/hls.mjs', 'utf8')
    const notices = readFileSync(`${SHIPPED}/hls.js-embedded-notices.txt`, 'utf8')
    const comments = notices.trimEnd().split(/(?<=\*\/)\n\n/)
    expect(comments).toHaveLength(3)
    for (const comment of comments) expect(packaged).toContain(comment)
  })

  it('shouldNameThePathWhereTheBuildWritesTheListOfBundledPackages', () => {
    expect(viteConfig.build?.license).toEqual({ fileName: BUNDLED_PACKAGE_LIST })
    expect(readFileSync('THIRD_PARTY_NOTICES.md', 'utf8')).toContain(`/${BUNDLED_PACKAGE_LIST}`)
  })
})
