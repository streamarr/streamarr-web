import { type ApolloClient, ApolloLink, Observable } from '@apollo/client'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import type {
  ChangeEncoderPresetMutation,
  ChangeEncoderPresetMutationVariables,
  EncoderPresetSettingFieldsFragment,
  EncoderPresetSettingQuery,
} from '../../graphql/generated/graphql'
import { deferred } from '../../test/deferred'
import { heldAnswer } from '../../test/graphqlResponses'
import { meFixture } from '../../test/meFixture'
import { renderAppAt } from '../../test/render'
import { server } from '../../test/server'

const ADMIN = meFixture({ scope: 'profile', serverAdmin: true })
const ENCODING = '/settings/server/encoding'
const SAVED_AUTOMATIC: EncoderPresetSettingFieldsFragment = {
  __typename: 'EncoderPresetSetting',
  preset: 'AUTOMATIC',
  automatic: {
    __typename: 'AutomaticEncoderPresets',
    h264: 'FASTER',
    hevc: 'VERYFAST',
    av1: 'FASTER',
  },
}

function serve(setting = SAVED_AUTOMATIC, me = ADMIN) {
  const state = { setting, settingReads: 0, changes: [] as string[] }
  server.use(
    graphql.query('Me', () => HttpResponse.json({ data: { me } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('AdminLibraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('IdleSegmentRetentionSetting', () =>
      HttpResponse.json({
        data: {
          idleSegmentRetentionSetting: {
            __typename: 'IdleSegmentRetentionSetting',
            id: '0b8f7a2e-5d41-4c3a-9e6f-2a1d8c7b4e90',
            minutes: 60,
            minimumMinutes: 5,
            maximumMinutes: 10_080,
          },
        },
      }),
    ),
    graphql.query('UploadBudgetSetting', () =>
      HttpResponse.json({
        data: {
          uploadBudgetSetting: {
            __typename: 'UploadBudgetSetting',
            internetUploadMegabitsPerSecond: null,
            streamSharePercent: 80,
            streamShareMegabitsPerSecond: null,
            minimumInternetUploadMegabitsPerSecond: 1,
            maximumInternetUploadMegabitsPerSecond: 10_000,
          },
        },
      }),
    ),
    graphql.query<EncoderPresetSettingQuery>('EncoderPresetSetting', () => {
      state.settingReads++
      return HttpResponse.json({ data: { encoderPresetSetting: state.setting } })
    }),
    graphql.mutation<ChangeEncoderPresetMutation, ChangeEncoderPresetMutationVariables>(
      'ChangeEncoderPreset',
      ({ variables }) => {
        state.changes.push(variables.input.preset)
        state.setting = {
          ...state.setting,
          preset: variables.input.preset as EncoderPresetSettingFieldsFragment['preset'],
        }
        return HttpResponse.json({
          data: { changeEncoderPreset: { encoderPresetSetting: state.setting, userErrors: [] } },
        })
      },
    ),
  )
  return state
}

async function presetSelect() {
  return screen.findByRole('combobox', { name: 'Encoder preset' })
}

async function choosePreset(user: UserEvent, name: string) {
  await user.click(await presetSelect())
  await user.click(screen.getByRole('option', { name }))
}

describe('encoding settings', () => {
  it('shouldSavePresetWhenAdminChoosesOne', async () => {
    const state = serve()
    const { user } = renderAppAt(ENCODING)
    await choosePreset(user, 'medium')
    await waitFor(() => expect(state.changes).toEqual(['MEDIUM']))
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Encoder preset' })).toHaveValue('medium'),
    )
  })

  it('shouldShowAutomaticWhenNothingIsSaved', async () => {
    serve()
    renderAppAt(ENCODING)
    expect(await presetSelect()).toHaveValue('Automatic')
    expect(screen.getByRole('heading', { level: 1, name: 'Encoding' })).toBeInTheDocument()
    expect(
      screen.getByText(
        'The quality profile the transcoder uses. Faster presets give lower-quality video but use fewer resources. Slower presets give higher-quality video but use more resources.',
      ),
    ).toBeInTheDocument()
  })

  it('shouldListAutomaticFirstThenPresetsFromFastestToSlowestWhenSelectOpens', async () => {
    serve()
    const { user } = renderAppAt(ENCODING)
    await user.click(await presetSelect())
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      'Automatic',
      'superfast',
      'veryfast',
      'faster',
      'fast',
      'medium',
      'slow',
      'slower',
      'veryslow',
    ])
  })

  it.each([
    {
      automatic: { h264: 'FASTER', hevc: 'VERYFAST', av1: 'FASTER' },
      line: 'Automatic uses faster for H.264 and AV1, and veryfast for HEVC.',
    },
    {
      automatic: { h264: 'FAST', hevc: 'FAST', av1: 'FAST' },
      line: 'Automatic uses fast for H.264, HEVC and AV1.',
    },
    {
      automatic: { h264: 'FASTER', hevc: 'VERYFAST', av1: 'MEDIUM' },
      line: 'Automatic uses faster for H.264, veryfast for HEVC, and medium for AV1.',
    },
  ] as const)('shouldNameWhatAutomaticUsesForEachCodec', async ({ automatic, line }) => {
    serve({
      ...SAVED_AUTOMATIC,
      automatic: { __typename: 'AutomaticEncoderPresets', ...automatic },
    })
    renderAppAt(ENCODING)
    expect(await screen.findByText(line)).toBeInTheDocument()
  })

  it('shouldSaveAutomaticWhenAdminChoosesAutomaticAgain', async () => {
    const state = serve({ ...SAVED_AUTOMATIC, preset: 'MEDIUM' })
    const { user } = renderAppAt(ENCODING)
    const select = await presetSelect()
    expect(select).toHaveValue('medium')
    await choosePreset(user, 'Automatic')
    await waitFor(() => expect(state.changes).toEqual(['AUTOMATIC']))
    await waitFor(() => expect(select).toHaveValue('Automatic'))
  })

  it('shouldShowServerMessageAndKeepSavedSettingWhenServerRefusesChange', async () => {
    const state = serve()
    server.use(
      graphql.mutation<ChangeEncoderPresetMutation, ChangeEncoderPresetMutationVariables>(
        'ChangeEncoderPreset',
        ({ variables }) => {
          state.changes.push(variables.input.preset)
          return HttpResponse.json({
            data: {
              changeEncoderPreset: {
                encoderPresetSetting: null,
                userErrors: [
                  {
                    __typename: 'UnknownEncoderPresetError',
                    message: 'The server does not know that encoder preset.',
                    inputPath: ['preset'],
                  },
                ],
              },
            },
          })
        },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    const select = await presetSelect()
    await choosePreset(user, 'slower')
    expect(
      await screen.findByText('The server does not know that encoder preset.'),
    ).toBeInTheDocument()
    expect(select).toHaveAccessibleDescription(
      expect.stringContaining('The server does not know that encoder preset.'),
    )
    expect(select).toHaveValue('Automatic')
    expect(state.changes).toEqual(['SLOWER'])
  })

  it('shouldShowFailureAndKeepSavedSettingWhenChangeCannotBeConfirmed', async () => {
    serve()
    server.use(
      graphql.mutation('ChangeEncoderPreset', () =>
        HttpResponse.json({ errors: [{ message: 'offline' }] }),
      ),
    )
    const { user } = renderAppAt(ENCODING)
    const select = await presetSelect()
    await choosePreset(user, 'fast')
    expect(
      await screen.findByText(
        "Couldn't confirm the change. Refresh the page to check the saved preset before trying again.",
      ),
    ).toBeInTheDocument()
    expect(select).toHaveValue('Automatic')
  })

  it('shouldChoosePresetWithKeyboardWhenSelectHasFocus', async () => {
    const state = serve()
    const { user } = renderAppAt(ENCODING)
    const select = await presetSelect()
    select.focus()
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    await waitFor(() => expect(state.changes).toEqual(['SUPERFAST']))
    await waitFor(() => expect(select).toHaveValue('superfast'))
  })

  it.each([
    { preset: 'AUTOMATIC', expected: 'SUPERFAST', label: 'superfast' },
    { preset: 'MEDIUM', expected: 'SLOW', label: 'slow' },
  ] as const)(
    'shouldNavigateFromSavedPresetBeforeOpeningRefreshRuns($preset)',
    async ({ preset, expected, label }) => {
      const state = serve({ ...SAVED_AUTOMATIC, preset })
      let release!: () => void
      const response = new Promise<void>((resolve) => {
        release = resolve
      })
      server.use(
        graphql.mutation<ChangeEncoderPresetMutation, ChangeEncoderPresetMutationVariables>(
          'ChangeEncoderPreset',
          async ({ variables }) => {
            state.changes.push(variables.input.preset)
            await response
            return HttpResponse.json({
              data: {
                changeEncoderPreset: {
                  encoderPresetSetting: { ...SAVED_AUTOMATIC, preset: expected },
                  userErrors: [],
                },
              },
            })
          },
        ),
      )
      renderAppAt(ENCODING)
      const select = await presetSelect()
      select.focus()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        fireEvent.keyDown(select, { key: 'ArrowDown', code: 'ArrowDown' })
        fireEvent.keyDown(select, { key: 'ArrowDown', code: 'ArrowDown' })
        await act(() => vi.runOnlyPendingTimers())
        fireEvent.keyDown(select, { key: 'Enter', code: 'Enter' })
      } finally {
        vi.useRealTimers()
      }
      await waitFor(() => expect(state.changes).toEqual([expected]))
      try {
        expect(select).toHaveValue(preset === 'AUTOMATIC' ? 'Automatic' : 'medium')
      } finally {
        release()
      }
      await waitFor(() => expect(select).toHaveValue(label))
    },
  )

  it('shouldShowSettingSavedElsewhereWhenAdminReturnsToEncoding', async () => {
    const state = serve()
    const { user } = renderAppAt(ENCODING)
    expect(await presetSelect()).toHaveValue('Automatic')
    const rail = screen.getByRole('navigation', { name: 'Server settings' })
    await user.click(within(rail).getByRole('link', { name: 'Libraries' }))
    await screen.findByRole('region', { name: 'Library administration' })
    state.setting = { ...state.setting, preset: 'SLOW' }
    await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
    await waitFor(async () => expect(await presetSelect()).toHaveValue('slow'))
  })

  it('shouldOfferRetryAndKeepLastSettingWhenRereadFailsOnReturn', async () => {
    const state = serve({ ...SAVED_AUTOMATIC, preset: 'MEDIUM' })
    const { user } = renderAppAt(ENCODING)
    expect(await presetSelect()).toHaveValue('medium')
    const rail = screen.getByRole('navigation', { name: 'Server settings' })
    await user.click(within(rail).getByRole('link', { name: 'Libraries' }))
    await screen.findByRole('region', { name: 'Library administration' })
    server.use(
      graphql.query(
        'EncoderPresetSetting',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
    expect(await screen.findByText("Couldn't load the latest encoder preset.")).toBeInTheDocument()
    expect(await presetSelect()).toHaveValue('medium')
    state.setting = { ...state.setting, preset: 'SLOW' }
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(async () => expect(await presetSelect()).toHaveValue('slow'))
    expect(screen.queryByText("Couldn't load the latest encoder preset.")).not.toBeInTheDocument()
  })

  it('shouldKeepNewerSettingWhenEarlierChangeAnswersAfterAdminReturns', async () => {
    const state = serve()
    const firstChange = deferred()
    server.use(
      graphql.mutation<ChangeEncoderPresetMutation, ChangeEncoderPresetMutationVariables>(
        'ChangeEncoderPreset',
        async () => {
          state.changes.push('MEDIUM')
          await firstChange.promise
          return HttpResponse.json({
            data: {
              changeEncoderPreset: {
                encoderPresetSetting: { ...state.setting, preset: 'MEDIUM' },
                userErrors: [],
              },
            },
          })
        },
        { once: true },
      ),
    )
    const { user, apolloClient } = renderAppAt(ENCODING)
    const answers = answersTakenBy(apolloClient)
    await choosePreset(user, 'medium')
    await waitFor(() => expect(state.changes).toEqual(['MEDIUM']))
    const rail = screen.getByRole('navigation', { name: 'Server settings' })
    await user.click(within(rail).getByRole('link', { name: 'Libraries' }))
    await screen.findByRole('region', { name: 'Library administration' })
    await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
    await choosePreset(user, 'fast')
    await waitFor(async () => expect(await presetSelect()).toHaveValue('fast'))
    expect(state.changes).toEqual(['MEDIUM', 'FAST'])

    const firstChangeTaken = answers.next('ChangeEncoderPreset')
    firstChange.resolve()
    await firstChangeTaken
    // The open page learns of a cache write only at Apollo's next broadcast. A page opened now,
    // with its read held, shows what the client kept.
    const reread = heldAnswer({ encoderPresetSetting: state.setting })
    server.use(graphql.query('EncoderPresetSetting', reread.answer, { once: true }))
    await user.click(within(rail).getByRole('link', { name: 'Libraries' }))
    await screen.findByRole('region', { name: 'Library administration' })
    await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
    expect(await presetSelect()).toHaveValue('fast')
    const rereadTaken = answers.next('EncoderPresetSetting')
    await act(async () => {
      reread.release()
      await rereadTaken
    })
  })

  it('shouldShowSavedPresetWhenServerSendsOneThisClientDoesNotKnow', async () => {
    serve({
      ...SAVED_AUTOMATIC,
      preset: 'PLACEBO' as EncoderPresetSettingFieldsFragment['preset'],
    })
    renderAppAt(ENCODING)
    expect(await presetSelect()).toHaveValue('placebo')
  })

  it('shouldRetryReadingSettingWhenFirstReadFails', async () => {
    const state = serve()
    server.use(
      graphql.query(
        'EncoderPresetSetting',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    await user.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await presetSelect()).toHaveValue('Automatic')
    expect(state.settingReads).toBe(1)
  })

  it('shouldShowServerSentenceWhenFirstReadFailsWithCode', async () => {
    serve()
    server.use(
      graphql.query('EncoderPresetSetting', () =>
        HttpResponse.json({
          errors: [
            { message: 'Settings storage is offline.', extensions: { code: 'UNAVAILABLE' } },
          ],
        }),
      ),
    )
    renderAppAt(ENCODING)
    expect(await screen.findByRole('alert')).toHaveTextContent('Settings storage is offline.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('shouldMarkEncodingAsCurrentSectionWhenEncodingIsOpen', async () => {
    serve()
    const { user, router } = renderAppAt('/settings/server/libraries')
    const rail = await screen.findByRole('navigation', { name: 'Server settings' })
    await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
    await presetSelect()
    expect(router.state.location.pathname).toBe(ENCODING)
    expect(within(rail).getByRole('link', { name: 'Encoding' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(rail).getByRole('link', { name: 'Libraries' })).not.toHaveAttribute(
      'aria-current',
    )
    expect(screen.getByRole('region', { name: 'Encoding' })).toBeInTheDocument()
  })

  it('shouldRejectIneligibleVisitBeforeReadingSettingWhenNotServerAdmin', async () => {
    const state = serve(undefined, { ...ADMIN, serverAdmin: false })
    renderAppAt(ENCODING)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Server settings are available to server admins',
    )
    expect(state.settingReads).toBe(0)
  })
})

// Apollo runs a mutation's update callback and cache writes while its link hands it the answer,
// so by the time `next` settles the client has kept or dropped that answer.
function answersTakenBy(client: ApolloClient) {
  const waiting = new Map<
    string | undefined,
    { resolve: () => void; reject: (reason: Error) => void }
  >()
  const waiterFor = (operationName: string | undefined) => {
    const waiter = waiting.get(operationName)
    waiting.delete(operationName)
    return waiter
  }
  client.setLink(
    ApolloLink.from([
      new ApolloLink(
        (operation, forward) =>
          new Observable((observer) =>
            forward(operation).subscribe({
              next: (answer) => {
                observer.next(answer)
                waiterFor(operation.operationName)?.resolve()
              },
              error: (error: unknown) => {
                observer.error(error)
                waiterFor(operation.operationName)?.reject(
                  new Error('The operation failed instead of answering.', { cause: error }),
                )
              },
              complete: () => observer.complete(),
            }),
          ),
      ),
      client.link,
    ]),
  )
  return {
    next: (operationName: string) =>
      new Promise<void>((resolve, reject) => waiting.set(operationName, { resolve, reject })),
  }
}
