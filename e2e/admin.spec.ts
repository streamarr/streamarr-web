import { watchingConnection } from '../src/test/continueWatchingFixtures'
import { expect, test, type Page } from '@playwright/test'
import type {
  AddLibraryInput,
  ChangeEncoderPresetInput,
  ChangeUploadBudgetInput,
  EncoderPresetSettingFieldsFragment,
  RemoveLibraryInput,
  UploadBudgetSettingFieldsFragment,
} from '../src/graphql/generated/graphql'
import type { LibraryAdministration, ManagedLibrary } from '../src/admin/libraries/libraryModel'
import { meFixture, profileFixture } from '../src/test/meFixture'
import { LIGHT_RING, ringOnActiveElement } from './focusRing'
import { recentlyAddedShelf } from '../src/test/recentlyAddedFixtures'
import { routeGraphqlSocket } from './graphqlSocket'

test.use({ serviceWorkers: 'block' })

const SETTINGS = '/settings/server/libraries'
// A library whose administration the server resolved, as every fixture here starts.
type AdministeredLibrary = ManagedLibrary & { administration: LibraryAdministration }

const movie: AdministeredLibrary = {
  __typename: 'Library',
  id: 'movies',
  name: 'Movies',
  type: 'MOVIE',
  backend: 'LOCAL',
  administration: {
    filepathUri: 'file:///media/movies/',
    status: 'HEALTHY',
    scanStartedOn: '2026-09-21T13:00:00Z',
    scanCompletedOn: '2026-09-21T13:01:00Z',
  },
}
const shows = managed(
  { ...movie, id: 'shows', name: 'TV shows', type: 'SERIES' },
  { filepathUri: 'file:///media/tv/' },
)

// The library with some of its administration facts changed.
function managed(
  library: AdministeredLibrary,
  administration: Partial<LibraryAdministration>,
): AdministeredLibrary {
  return { ...library, administration: { ...library.administration, ...administration } }
}

async function fixture(page: Page, libraries = [movie, shows]) {
  const state = {
    libraries,
    me: meFixture({
      scope: 'profile',
      profiles: [profileFixture({ selected: true })],
      serverAdmin: true,
    }),
    calls: [] as { operationName: string; variables: Record<string, unknown> }[],
    inventoryFails: false,
    encoderPresetSetting: {
      __typename: 'EncoderPresetSetting',
      preset: 'AUTOMATIC',
      automatic: {
        __typename: 'AutomaticEncoderPresets',
        h264: 'FASTER',
        hevc: 'VERYFAST',
        av1: 'FASTER',
      },
    } as EncoderPresetSettingFieldsFragment,
    uploadBudgetSetting: {
      __typename: 'UploadBudgetSetting',
      internetUploadMegabitsPerSecond: null,
      streamSharePercent: 80,
      streamShareMegabitsPerSecond: null,
      minimumInternetUploadMegabitsPerSecond: 1,
      maximumInternetUploadMegabitsPerSecond: 10_000,
    } as UploadBudgetSettingFieldsFragment,
    socket: await routeGraphqlSocket(page),
  }
  await page.route('**/graphql', async (route) => {
    const { operationName, variables } = route.request().postDataJSON() as {
      operationName: string
      variables: Record<string, unknown>
    }
    state.calls.push({ operationName, variables })
    const reply = (data: unknown) => route.fulfill({ json: { data } })
    if (operationName === 'Me') return reply({ me: state.me })
    if (operationName === 'Libraries') return reply({ libraries: state.libraries })
    if (operationName === 'AdminLibraries') {
      if (state.inventoryFails) return route.fulfill({ json: { errors: [{ message: 'offline' }] } })
      return reply({ libraries: state.libraries })
    }
    if (operationName === 'Home')
      return reply({
        continueWatching: watchingConnection([]),
        libraries: state.libraries.map((library) => ({
          ...library,
          recentlyAdded: recentlyAddedShelf(),
        })),
      })
    if (operationName === 'AddLibrary') {
      const input = variables.input as AddLibraryInput
      if (input.filepath === '/missing')
        return reply({
          addLibrary: {
            library: null,
            userErrors: [
              {
                __typename: 'LibraryPathNotFoundError',
                message: 'Folder not found on the server.',
                inputPath: ['filepath'],
              },
            ],
          },
        })
      const library = managed(
        { ...movie, id: 'new-library', name: input.name, type: input.type },
        { filepathUri: input.filepath, status: 'SCANNING', scanCompletedOn: null },
      )
      state.libraries.push(library)
      return reply({ addLibrary: { library, userErrors: [] } })
    }
    if (operationName === 'StartLibraryScan' || operationName === 'StartLibraryRefresh') {
      const { libraryId } = variables.input as { libraryId: string }
      const status = operationName === 'StartLibraryScan' ? 'SCANNING' : 'REFRESHING'
      state.libraries = state.libraries.map((library) =>
        library.id === libraryId ? managed(library, { status }) : library,
      )
      const library = state.libraries.find((candidate) => candidate.id === libraryId)
      const payload = { library, userErrors: [] }
      return reply(
        operationName === 'StartLibraryScan'
          ? { startLibraryScan: payload }
          : { startLibraryRefresh: payload },
      )
    }
    if (operationName === 'StopLibraryScan' || operationName === 'StopLibraryRefresh') {
      const { libraryId } = variables.input as { libraryId: string }
      state.libraries = state.libraries.map((library) =>
        library.id === libraryId ? managed(library, { status: 'STOPPING' }) : library,
      )
      const library = state.libraries.find((candidate) => candidate.id === libraryId)
      const payload = { library, userErrors: [] }
      return reply(
        operationName === 'StopLibraryScan'
          ? { stopLibraryScan: payload }
          : { stopLibraryRefresh: payload },
      )
    }
    if (operationName === 'IdleSegmentRetentionSetting')
      return reply({
        idleSegmentRetentionSetting: {
          __typename: 'IdleSegmentRetentionSetting',
          id: '0b8f7a2e-5d41-4c3a-9e6f-2a1d8c7b4e90',
          minutes: 60,
          minimumMinutes: 5,
          maximumMinutes: 10_080,
        },
      })
    if (operationName === 'EncoderPresetSetting')
      return reply({ encoderPresetSetting: state.encoderPresetSetting })
    if (operationName === 'ChangeEncoderPreset') {
      const { preset } = variables.input as ChangeEncoderPresetInput
      state.encoderPresetSetting = {
        ...state.encoderPresetSetting,
        preset: preset as EncoderPresetSettingFieldsFragment['preset'],
      }
      return reply({
        changeEncoderPreset: { encoderPresetSetting: state.encoderPresetSetting, userErrors: [] },
      })
    }
    if (operationName === 'UploadBudgetSetting')
      return reply({ uploadBudgetSetting: state.uploadBudgetSetting })
    if (operationName === 'ChangeUploadBudget') {
      const { internetUploadMegabitsPerSecond: speed } = variables.input as ChangeUploadBudgetInput
      state.uploadBudgetSetting = {
        ...state.uploadBudgetSetting,
        internetUploadMegabitsPerSecond: speed ?? null,
        streamShareMegabitsPerSecond: typeof speed === 'number' ? speed * 0.8 : null,
      }
      return reply({
        changeUploadBudget: { uploadBudgetSetting: state.uploadBudgetSetting, userErrors: [] },
      })
    }
    if (operationName === 'RemoveLibrary') {
      const { libraryId } = variables.input as RemoveLibraryInput
      state.libraries = state.libraries.filter((library) => library.id !== libraryId)
      return reply({ removeLibrary: { removedLibraryId: libraryId, userErrors: [] } })
    }
    return route.continue()
  })
  return state
}

test('first-run creation validates the server path and stays in settings', async ({ page }) => {
  const state = await fixture(page, [])
  await page.goto('/')
  await page.getByRole('link', { name: 'Add library', exact: true }).click()
  await expect(page).toHaveURL(`${SETTINGS}/new`)
  await page.getByRole('radio', { name: 'TV shows' }).check()
  await page.getByRole('textbox', { name: 'Library name' }).fill('Family TV')
  await page.getByRole('textbox', { name: 'Server folder' }).fill('/missing')
  await page.getByRole('button', { name: 'Add library', exact: true }).click()
  await expect(page.getByText('Folder not found on the server.')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Server folder' })).toBeFocused()
  await page.getByRole('textbox', { name: 'Server folder' }).fill('/media/family')
  await page.getByRole('button', { name: 'Add library', exact: true }).click()
  await expect(page).toHaveURL(`${SETTINGS}?library=new-library`)
  const detail = page.getByRole('article', { name: 'Family TV settings' })
  await expect(detail).toContainText('Scanning')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeDisabled()
  await expect(
    page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Family TV' }),
  ).toBeVisible()
  state.libraries = state.libraries.map((library) => managed(library, { status: 'HEALTHY' }))
  await page.reload()
  await expect(detail).toContainText('Healthy')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeEnabled()
})

test('settings reuse the app chrome and preserve selection across reload and back', async ({
  page,
}) => {
  await fixture(page)
  await page.goto('/')
  await page.getByRole('button', { name: /Profile menu/ }).click()
  await page.getByRole('button', { name: 'Server settings', exact: true }).click()
  await page
    .getByRole('navigation', { name: 'Libraries to manage' })
    .getByRole('button', { name: /TV shows/ })
    .click()
  await page.reload()
  await expect(page.getByRole('article', { name: 'TV shows settings' })).toBeVisible()
  await page
    .getByRole('navigation', { name: 'Libraries to manage' })
    .getByRole('button', { name: /Movies/ })
    .click()
  await page.goBack()
  await expect(page.getByRole('article', { name: 'TV shows settings' })).toBeVisible()
  await expect(page.getByRole('banner')).toHaveCount(1)
})

test('settings never read the inventory again on a timer or on focus', async ({ page }) => {
  const state = await fixture(page)
  await page.clock.install()
  await page.goto(SETTINGS)
  const detail = page.getByRole('article', { name: 'Movies settings' })
  await expect(detail).toContainText('Healthy')
  await expect(
    page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Movies' }),
  ).toBeVisible()
  const reads = () =>
    state.calls.filter((call) => ['Me', 'AdminLibraries', 'Libraries'].includes(call.operationName))
      .length
  const initialReads = reads()
  state.libraries = [managed(movie, { status: 'UNHEALTHY' })]
  await page.clock.fastForward(65_000)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(1_000)
  await expect(detail.locator('[data-library-status]')).toHaveText('Healthy')
  expect(reads()).toBe(initialReads)

  await page.reload()
  await expect(detail.locator('[data-library-status]')).toHaveText('Unhealthy')
  expect(reads()).toBeGreaterThan(initialReads)
})

const inventoryReads = (state: Awaited<ReturnType<typeof fixture>>) =>
  state.calls.filter((call) => call.operationName === 'AdminLibraries').length

test('library status changes show live without reading the inventory again', async ({ page }) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const detail = page.getByRole('article', { name: 'Movies settings' })
  const status = detail.locator('[data-library-status]')
  await expect(status).toHaveText('Healthy')
  await expect.poll(() => state.socket.isLive('LibraryStatusChanged')).toBe(true)
  const reads = inventoryReads(state)

  state.socket.publish('LibraryStatusChanged', {
    data: { libraryStatusChanged: managed(movie, { status: 'SCANNING' }) },
  })
  await expect(status).toHaveText('Scanning')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeDisabled()

  state.socket.publish('LibraryStatusChanged', {
    data: {
      libraryStatusChanged: managed(movie, {
        scanStartedOn: '2026-10-15T13:00:00Z',
        scanCompletedOn: '2026-10-15T13:05:00Z',
      }),
    },
  })
  await expect(status).toHaveText('Healthy')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeEnabled()
  await expect(detail).toContainText('Oct 15, 2026')
  expect(inventoryReads(state)).toBe(reads)
})

test('stopping a scan shows STOPPING at once, then the restored status and that the scan stopped', async ({
  page,
}) => {
  const state = await fixture(page, [managed(movie, { status: 'SCANNING' }), shows])
  await page.goto(SETTINGS)
  const detail = page.getByRole('article', { name: 'Movies settings' })
  const status = detail.locator('[data-library-status]')
  await expect(status).toHaveText('Scanning')
  await expect.poll(() => state.socket.isLive('LibraryStatusChanged')).toBe(true)
  const reads = inventoryReads(state)

  await detail.getByRole('button', { name: 'Stop scan' }).click()

  await expect(status).toHaveText('Stopping')
  await expect(detail.locator('output:has([data-library-status])')).toBeFocused()
  await expect(detail.getByRole('button', { name: 'Stop scan' })).toHaveCount(0)
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeDisabled()
  expect(state.calls.find((call) => call.operationName === 'StopLibraryScan')?.variables).toEqual({
    input: { libraryId: 'movies' },
  })

  state.socket.publish('LibraryStatusChanged', {
    data: { libraryStatusChanged: managed(movie, { status: 'STOPPING' }) },
  })
  state.socket.publish('LibraryStatusChanged', { data: { libraryStatusChanged: movie } })

  await expect(status).toHaveText('Healthy')
  await expect(
    detail.getByText(
      'Scan stopped. Details such as cast photos can still appear for titles the scan already processed.',
    ),
  ).toBeVisible()
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeEnabled()
  expect(inventoryReads(state)).toBe(reads)
})

test("another session's added and removed libraries join and leave the inventory live", async ({
  page,
}) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const inventory = page.getByRole('navigation', { name: 'Libraries to manage' })
  await expect(inventory.getByRole('button')).toHaveCount(2)
  await expect.poll(() => state.socket.isLive('AdminLibraryAdded')).toBe(true)
  const family = managed(
    { ...movie, id: 'family', name: 'Family' },
    { status: 'SCANNING' as const },
  )

  state.socket.publish('AdminLibraryAdded', { data: { libraryAdded: family } })
  state.socket.publish('AdminLibraryAdded', { data: { libraryAdded: family } })
  await expect(inventory.getByRole('button', { name: /Family/ })).toHaveCount(1)
  await expect(inventory.getByRole('button')).toHaveCount(3)
  await expect(
    page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'Family' }),
  ).toBeVisible()

  state.socket.publish('LibraryRemoved', {
    data: { libraryRemoved: { __typename: 'RemovedLibrary', libraryId: 'shows' } },
  })
  await expect(inventory.getByRole('button', { name: /TV shows/ })).toHaveCount(0)
  await expect(
    page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'TV shows' }),
  ).toHaveCount(0)
})

test('a server restart reconnects, subscribes again, and reads the inventory once', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const status = page
    .getByRole('article', { name: 'Movies settings' })
    .locator('[data-library-status]')
  await expect(status).toHaveText('Healthy')
  await expect.poll(() => state.socket.isLive('LibraryStatusChanged')).toBe(true)
  const reads = inventoryReads(state)
  state.libraries = [managed(movie, { status: 'REFRESHING' }), shows]

  await state.socket.closeAll(1001, 'Going away')

  await expect(status).toHaveText('Refreshing')
  await expect.poll(() => state.socket.isLive('LibraryStatusChanged')).toBe(true)
  expect(state.socket.state.connections).toBe(2)
  expect(inventoryReads(state)).toBe(reads + 1)
})

test('returning to the page reads the inventory again once', async ({ page }) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const status = page
    .getByRole('article', { name: 'Movies settings' })
    .locator('[data-library-status]')
  await expect(status).toHaveText('Healthy')
  const reads = inventoryReads(state)
  state.libraries = [managed(movie, { status: 'UNHEALTHY' }), shows]

  await page.evaluate(() => {
    let visibility: DocumentVisibilityState = 'hidden'
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('online'))
    visibility = 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
  })

  await expect(status).toHaveText('Unhealthy')
  expect(inventoryReads(state)).toBe(reads + 1)
})

test('refresh expands in place with aligned controls and acknowledges the started refresh', async ({
  page,
}, testInfo) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const trigger = page.getByRole('button', { name: 'Refresh metadata', exact: true })
  await trigger.click()
  const editor = page.getByRole('region', { name: 'Refresh metadata for Movies' })
  await expect(editor).toBeVisible()
  await expect
    .poll(async () =>
      editor
        .getByRole('combobox', { name: 'Images' })
        .evaluate((node) => node.getBoundingClientRect().height),
    )
    .toBe(42)
  const heights = await editor
    .locator('input:not([type=hidden]), button')
    .evaluateAll((nodes) =>
      nodes
        .filter((node) => node.getBoundingClientRect().height > 0)
        .map((node) => node.getBoundingClientRect().height),
    )
  expect(heights.every((height) => height === 42)).toBe(true)
  const metadata = await page.locator('dl').boundingBox()
  expect((await editor.boundingBox())!.y).toBeGreaterThan(metadata!.y)
  // Wait for the height transition before comparing the final document flow.
  await expect
    .poll(async () => {
      const inline = await editor.boundingBox()
      const actions = await page.getByRole('heading', { name: 'Library actions' }).boundingBox()
      return inline!.y + inline!.height <= actions!.y + 1
    })
    .toBe(true)
  await page.screenshot({ path: testInfo.outputPath('admin-refresh-desktop.png') })
  await editor.getByRole('button', { name: 'Cancel' }).click()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await editor.getByRole('combobox', { name: 'Images' }).click()
  await page.getByRole('option', { name: 'Update changed images' }).click()
  const inventoryRequests = state.calls.filter(
    (call) => call.operationName === 'AdminLibraries',
  ).length
  await editor.getByRole('button', { name: 'Refresh metadata' }).click()
  await expect(page.getByText('Metadata refresh requested for Movies.')).toBeFocused()
  await expect(page.getByRole('article').locator('[data-library-status]')).toHaveText('Refreshing')
  await expect(trigger).toBeDisabled()
  expect(state.calls.filter((call) => call.operationName === 'AdminLibraries')).toHaveLength(
    inventoryRequests,
  )
  expect(
    state.calls.find((call) => call.operationName === 'StartLibraryRefresh')?.variables,
  ).toEqual({ input: { libraryId: 'movies', imageRefreshMode: 'REFRESH_IF_CHANGED' } })
})

async function answer(page: Page, operationName: string, body: object) {
  await page.route('**/graphql', async (route) => {
    const request = route.request().postDataJSON() as { operationName: string }
    if (request.operationName !== operationName) return route.fallback()
    return route.fulfill({ json: body })
  })
}

test('a busy refusal shows its message and the status it carries', async ({ page }) => {
  await fixture(page)
  await answer(page, 'StartLibraryScan', {
    data: {
      startLibraryScan: {
        library: null,
        userErrors: [
          {
            __typename: 'LibraryBusyError',
            message: 'A library scan is already in progress.',
            status: 'SCANNING',
          },
        ],
      },
    },
  })
  await page.goto(SETTINGS)
  const detail = page.getByRole('article', { name: 'Movies settings' })

  await detail.getByRole('button', { name: 'Scan library' }).click()

  await expect(detail.getByRole('alert')).toHaveText('A library scan is already in progress.')
  await expect(detail.locator('[data-library-status]')).toHaveText('Scanning')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeDisabled()
})

test('a scan the server could not start says that nothing started', async ({ page }) => {
  await fixture(page)
  await answer(page, 'StartLibraryScan', {
    data: { startLibraryScan: null },
    errors: [
      {
        message: 'Service unavailable',
        path: ['startLibraryScan'],
        extensions: { classification: 'UNAVAILABLE', code: 'LIBRARY_OPERATION_NOT_STARTED' },
      },
    ],
  })
  await page.goto(SETTINGS)
  const detail = page.getByRole('article', { name: 'Movies settings' })

  await detail.getByRole('button', { name: 'Scan library' }).click()

  await expect(detail.getByRole('alert')).toHaveText(
    'Nothing started. The library is unchanged. Try again.',
  )
  await expect(detail.locator('[data-library-status]')).toHaveText('Healthy')
  await expect(detail.getByRole('button', { name: 'Scan library' })).toBeEnabled()
})

test("keyboard focus draws the light theme ring on the page's own controls", async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await fixture(page)
  await page.goto(SETTINGS)
  await page.getByRole('button', { name: 'Refresh metadata', exact: true }).focus()
  await page.keyboard.press('Tab')
  expect(await ringOnActiveElement(page)).toEqual({ name: 'Remove library', ...LIGHT_RING })
})

test('the confirm dialog centers in the viewport, not in the pane that opened it', async ({
  page,
}) => {
  await fixture(page)
  await page.goto(SETTINGS)
  await page.getByRole('button', { name: 'Remove library', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Remove Movies?' })
  await expect(dialog).toBeVisible()
  const box = (await dialog.boundingBox())!
  const viewport = page.viewportSize()!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
  expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(2)
})

test('Library workspace and creation share a width and fit phone and desktop layouts', async ({
  page,
}, testInfo) => {
  await fixture(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(SETTINGS)
    await expect(page.getByRole('article')).toBeVisible()
    const workspace = await page.getByTestId('library-workspace').boundingBox()
    await page.getByRole('button', { name: 'Refresh metadata', exact: true }).click()
    await expect(page.getByRole('region', { name: 'Refresh metadata for Movies' })).toBeVisible()
    expect(
      await page.locator('main').evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true)
    await page.screenshot({
      path: testInfo.outputPath(`admin-workspace-${width}.png`),
      fullPage: true,
    })
    await page.getByRole('link', { name: 'Add library', exact: true }).click()
    await expect(page.getByRole('textbox', { name: 'Server folder' })).toBeVisible()
    const form = await page.getByTestId('add-library-panel').boundingBox()
    expect(form!.width).toBeCloseTo(workspace!.width, 0)
    expect(
      await page.locator('main').evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true)
    await page.screenshot({
      path: testInfo.outputPath(`admin-create-${width}.png`),
      fullPage: true,
    })
  }
})

test('the Encoding section saves a preset and survives reload and back', async ({ page }) => {
  const state = await fixture(page)
  await page.goto(SETTINGS)
  const rail = page.getByRole('navigation', { name: 'Server settings' })
  await rail.getByRole('link', { name: 'Encoding' }).click()
  await expect(page).toHaveURL('/settings/server/encoding')
  const preset = page.getByRole('combobox', { name: 'Encoder preset' })
  await expect(preset).toHaveValue('Automatic')
  await expect(
    page.getByText('Automatic uses faster for H.264 and AV1, and veryfast for HEVC.'),
  ).toBeVisible()
  await preset.click()
  await page.getByRole('option', { name: 'medium', exact: true }).click()
  await expect(preset).toHaveValue('medium')
  expect(state.encoderPresetSetting.preset).toBe('MEDIUM')

  await page.reload()
  await expect(rail.getByRole('link', { name: 'Encoding' })).toHaveAttribute('aria-current', 'page')
  await expect(preset).toHaveValue('medium')
  await rail.getByRole('link', { name: 'Libraries' }).click()
  await expect(page.getByRole('article', { name: 'Movies settings' })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL('/settings/server/encoding')
  await expect(preset).toHaveValue('medium')
})

test('the Encoding select keeps focus after a keyboard choice saves', async ({ page }) => {
  const state = await fixture(page)
  await page.goto('/settings/server/encoding')
  const preset = page.getByRole('combobox', { name: 'Encoder preset' })
  await expect(preset).toHaveValue('Automatic')
  await preset.focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('listbox')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(preset).toHaveValue('superfast')
  expect(state.encoderPresetSetting.preset).toBe('SUPERFAST')
  await expect(preset).toBeFocused()
})

test('the Encoding section saves the internet upload speed and shows the stream share', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings/server/encoding')
  const speed = page.getByRole('textbox', { name: 'Internet upload speed' })
  await expect(speed).toHaveValue('')
  await expect(page.getByText('Off: streams use as much upload as they need.')).toBeVisible()
  await speed.fill('20')
  await page.getByRole('button', { name: 'Save internet upload speed' }).click()
  await expect(page.getByText('Streams use up to 80%: 16 of 20 Mb/s.')).toBeVisible()
  expect(state.uploadBudgetSetting.internetUploadMegabitsPerSecond).toBe(20)
  expect(await page.locator('main').evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(
    true,
  )

  await page.reload()
  await expect(speed).toHaveValue('20')
  await expect(page.getByText('Streams use up to 80%: 16 of 20 Mb/s.')).toBeVisible()
})
