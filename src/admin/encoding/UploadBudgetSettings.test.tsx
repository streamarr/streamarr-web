import { act, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { graphql, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import type {
  ChangeUploadBudgetMutation,
  ChangeUploadBudgetMutationVariables,
  EncoderPresetSettingQuery,
  UploadBudgetSettingFieldsFragment,
  UploadBudgetSettingQuery,
} from '../../graphql/generated/graphql'
import { answersTakenBy } from '../../test/answersTakenBy'
import { deferred } from '../../test/deferred'
import { heldAnswer } from '../../test/graphqlResponses'
import { meFixture } from '../../test/meFixture'
import { renderAppAt } from '../../test/render'
import { server } from '../../test/server'

const ENCODING = '/settings/server/encoding'
const OFF: UploadBudgetSettingFieldsFragment = {
  __typename: 'UploadBudgetSetting',
  internetUploadMegabitsPerSecond: null,
  streamSharePercent: 80,
  streamShareMegabitsPerSecond: null,
  minimumInternetUploadMegabitsPerSecond: 1,
  maximumInternetUploadMegabitsPerSecond: 10_000,
}
const UNCONFIRMED =
  "Couldn't confirm the change. Refresh the page to check the saved upload speed before trying again."

function on(megabitsPerSecond: number, share: number): UploadBudgetSettingFieldsFragment {
  return {
    ...OFF,
    internetUploadMegabitsPerSecond: megabitsPerSecond,
    streamShareMegabitsPerSecond: share,
  }
}

// The server owns the share: each save answers with the share it computed for the saved speed.
function serve(setting = OFF) {
  const state = { setting, changes: [] as (number | null | undefined)[], reads: 0 }
  server.use(
    graphql.query('Me', () =>
      HttpResponse.json({ data: { me: meFixture({ scope: 'profile', serverAdmin: true }) } }),
    ),
    graphql.query('AdminLibraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query('Libraries', () => HttpResponse.json({ data: { libraries: [] } })),
    graphql.query<EncoderPresetSettingQuery>('EncoderPresetSetting', () =>
      HttpResponse.json({
        data: {
          encoderPresetSetting: {
            __typename: 'EncoderPresetSetting',
            preset: 'AUTOMATIC',
            automatic: {
              __typename: 'AutomaticEncoderPresets',
              h264: 'FASTER',
              hevc: 'VERYFAST',
              av1: 'FASTER',
            },
          },
        },
      }),
    ),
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
    graphql.query<UploadBudgetSettingQuery>('UploadBudgetSetting', () => {
      state.reads++
      return HttpResponse.json({ data: { uploadBudgetSetting: state.setting } })
    }),
    graphql.mutation<ChangeUploadBudgetMutation, ChangeUploadBudgetMutationVariables>(
      'ChangeUploadBudget',
      ({ variables }) => {
        const speed = variables.input.internetUploadMegabitsPerSecond
        state.changes.push(speed)
        state.setting = typeof speed === 'number' ? on(speed, speed * 0.8) : OFF
        return HttpResponse.json({
          data: { changeUploadBudget: { uploadBudgetSetting: state.setting, userErrors: [] } },
        })
      },
    ),
  )
  return state
}

async function speedField() {
  return screen.findByRole('textbox', { name: 'Internet upload speed' })
}

function saveButton() {
  return screen.getByRole('button', { name: 'Save internet upload speed' })
}

async function enterSpeed(user: UserEvent, speed: string) {
  const field = await speedField()
  await user.clear(field)
  if (speed) await user.type(field, speed)
  return field
}

// Leaves for Libraries and comes back, so the page starts from the cached setting and reads again.
async function returnToEncoding(user: UserEvent) {
  const rail = screen.getByRole('navigation', { name: 'Server settings' })
  await user.click(within(rail).getByRole('link', { name: 'Libraries' }))
  await screen.findByRole('region', { name: 'Library administration' })
  await user.click(within(rail).getByRole('link', { name: 'Encoding' }))
}

describe('upload budget settings', () => {
  it('shouldShowTheBudgetOffWhenNoSpeedIsSaved', async () => {
    serve()
    renderAppAt(ENCODING)
    const field = await speedField()
    expect(field).toHaveValue('')
    expect(field).toHaveAttribute('placeholder', 'Off')
    expect(field).toHaveAccessibleDescription(
      'Your network upload speed, setting this enables quality of service for your users. Leave it empty for no limit, valid input is 1 Mb/s to 10,000 Mb/s.',
    )
    expect(screen.getByText('Mb/s')).toBeInTheDocument()
    expect(screen.getByText('Off: streams use as much upload as they need.')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
  })

  it.each([
    { speed: 20, share: 16, line: 'Streams use up to 80%: 16 of 20 Mb/s.' },
    { speed: 21, share: 16.8, line: 'Streams use up to 80%: 16.8 of 21 Mb/s.' },
    { speed: 10_000, share: 8_000, line: 'Streams use up to 80%: 8,000 of 10,000 Mb/s.' },
  ])('shouldShowTheStreamShareWhenASpeedIsSaved($line)', async ({ speed, share, line }) => {
    serve(on(speed, share))
    renderAppAt(ENCODING)
    expect(await speedField()).toHaveValue(String(speed))
    expect(screen.getByText(line)).toBeInTheDocument()
  })

  it('shouldNameTheShareAndRangeTheServerSends', async () => {
    serve({
      ...on(40, 30),
      streamSharePercent: 75,
      minimumInternetUploadMegabitsPerSecond: 5,
      maximumInternetUploadMegabitsPerSecond: 500,
    })
    renderAppAt(ENCODING)
    expect(await speedField()).toHaveAccessibleDescription(
      expect.stringContaining('valid input is 5 Mb/s to 500 Mb/s.'),
    )
    expect(screen.getByText('Streams use up to 75%: 30 of 40 Mb/s.')).toBeInTheDocument()
  })

  it('shouldSaveTheEnteredSpeedAndShowTheShareTheServerAnswers', async () => {
    const state = serve()
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, '20')
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([20]))
    expect(await screen.findByText('Streams use up to 80%: 16 of 20 Mb/s.')).toBeInTheDocument()
    expect(await speedField()).toHaveValue('20')
    expect(saveButton()).toBeDisabled()
  })

  it('shouldTurnTheBudgetOffWhenAdminEmptiesTheFieldAndSaves', async () => {
    const state = serve(on(20, 16))
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, '')
    expect(saveButton()).toBeEnabled()
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([null]))
    expect(
      await screen.findByText('Off: streams use as much upload as they need.'),
    ).toBeInTheDocument()
    expect(await speedField()).toHaveValue('')
  })

  it.each([
    { saved: OFF, entered: '', reason: 'the budget is off and the field is empty' },
    { saved: on(20, 16), entered: '20', reason: 'the entered speed is the saved one' },
  ])('shouldKeepSaveDisabledWhenNothingChanges($reason)', async ({ saved, entered }) => {
    serve(saved)
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, entered)
    expect(saveButton()).toBeDisabled()
  })

  it.each([
    { entered: '0', refusal: 'The lowest upload speed is 1 Mb/s.' },
    { entered: '00', refusal: 'The lowest upload speed is 1 Mb/s.' },
    { entered: '-5', refusal: 'The lowest upload speed is 1 Mb/s.' },
    { entered: '10001', refusal: 'The highest upload speed is 10,000 Mb/s.' },
    { entered: '2147483648', refusal: 'The highest upload speed is 10,000 Mb/s.' },
    { entered: '10000000000000', refusal: 'The highest upload speed is 10,000 Mb/s.' },
  ])(
    'shouldRefuseWithoutAskingTheServerWhenTheSpeedIsOutsideTheAllowedRange($entered)',
    async ({ entered, refusal }) => {
      const state = serve()
      const { user } = renderAppAt(ENCODING)
      const field = await enterSpeed(user, entered)
      expect(saveButton()).toBeEnabled()
      await user.click(saveButton())
      expect(await screen.findByText(refusal)).toBeInTheDocument()
      expect(field).toBeInvalid()
      expect(field).toHaveAccessibleDescription(expect.stringContaining(refusal))
      expect(field).toHaveValue(entered)
      expect(state.changes).toEqual([])
    },
  )

  // A speed test reports a fraction, and a copied speed can hold a thousands separator.
  it.each([
    { entered: '20.5', how: 'types' },
    { entered: '16.42', how: 'types' },
    { entered: '20,5', how: 'types' },
    { entered: '1,000', how: 'types' },
    { entered: '20.', how: 'types' },
    { entered: '-', how: 'types' },
    { entered: '10,000', how: 'pastes' },
    { entered: '1,000', how: 'pastes' },
    { entered: '20.5', how: 'pastes' },
    { entered: '940.25 Mbps', how: 'pastes' },
  ])(
    'shouldRefuseWithoutAskingTheServerWhenAdminEntersNoWholeNumber($how $entered)',
    async ({ entered, how }) => {
      const state = serve(on(20, 16))
      const { user } = renderAppAt(ENCODING)
      const field = await enterSpeed(user, '')
      if (how === 'pastes') await user.paste(entered)
      else await user.type(field, entered)
      expect(saveButton()).toBeEnabled()

      await user.click(saveButton())

      expect(await screen.findByText('Enter a whole number of Mb/s.')).toBeInTheDocument()
      expect(field).toBeInvalid()
      expect(field).toHaveValue(entered)
      expect(state.changes).toEqual([])
    },
  )

  it.each(['020', ' 20 '])(
    'shouldSaveTheWholeNumberWhenAdminEntersItInAnotherForm(%j)',
    async (entered) => {
      const state = serve()
      const { user } = renderAppAt(ENCODING)
      const field = await enterSpeed(user, `${entered}{Enter}`)
      await waitFor(() => expect(state.changes).toEqual([20]))
      await waitFor(() => expect(field).toHaveValue('20'))
    },
  )

  it('shouldKeepTheEnteredSpeedInTheFieldWhileASaveIsInFlight', async () => {
    const state = serve()
    const answer = deferred()
    server.use(
      graphql.mutation<ChangeUploadBudgetMutation, ChangeUploadBudgetMutationVariables>(
        'ChangeUploadBudget',
        async ({ variables }) => {
          state.changes.push(variables.input.internetUploadMegabitsPerSecond)
          await answer.promise
          return HttpResponse.json({
            data: { changeUploadBudget: { uploadBudgetSetting: on(30, 24), userErrors: [] } },
          })
        },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    const field = await enterSpeed(user, '30')
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([30]))

    await user.type(field, '5')

    expect(field).toHaveValue('30')
    answer.resolve()
    expect(await screen.findByText('Streams use up to 80%: 24 of 30 Mb/s.')).toBeInTheDocument()
  })

  it('shouldClearTheRefusalWhenAdminEditsARefusedSpeed', async () => {
    serve()
    const { user } = renderAppAt(ENCODING)
    const field = await enterSpeed(user, '10001')
    await user.click(saveButton())
    expect(await screen.findByText('The highest upload speed is 10,000 Mb/s.')).toBeInTheDocument()
    await enterSpeed(user, '20')
    expect(screen.queryByText('The highest upload speed is 10,000 Mb/s.')).not.toBeInTheDocument()
    expect(field).toBeValid()
  })

  it('shouldShowTheServerMessageAndKeepTheEntryWhenTheServerRefusesTheSpeed', async () => {
    const state = serve()
    server.use(
      graphql.mutation<ChangeUploadBudgetMutation, ChangeUploadBudgetMutationVariables>(
        'ChangeUploadBudget',
        ({ variables }) => {
          state.changes.push(variables.input.internetUploadMegabitsPerSecond)
          return HttpResponse.json({
            data: {
              changeUploadBudget: {
                uploadBudgetSetting: null,
                userErrors: [
                  {
                    __typename: 'UploadBudgetOutOfRangeError',
                    message:
                      'Enter an upload speed from 50 to 10,000 Mb/s, or turn the upload budget off.',
                    inputPath: ['internetUploadMegabitsPerSecond'],
                  },
                ],
              },
            },
          })
        },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    const field = await enterSpeed(user, '20')
    await user.click(saveButton())
    expect(
      await screen.findByText(
        'Enter an upload speed from 50 to 10,000 Mb/s, or turn the upload budget off.',
      ),
    ).toBeInTheDocument()
    expect(field).toHaveAccessibleDescription(
      expect.stringContaining(
        'Enter an upload speed from 50 to 10,000 Mb/s, or turn the upload budget off.',
      ),
    )
    expect(field).toHaveValue('20')
    expect(state.changes).toEqual([20])
    expect(screen.getByText('Off: streams use as much upload as they need.')).toBeInTheDocument()
  })

  it.each([
    { answer: 'a request error', body: { errors: [{ message: 'offline' }] } },
    {
      answer: 'neither a setting nor an error',
      body: { data: { changeUploadBudget: { uploadBudgetSetting: null, userErrors: [] } } },
    },
  ])('shouldShowAFailureWhenTheChangeCannotBeConfirmed($answer)', async ({ body }) => {
    serve()
    server.use(graphql.mutation('ChangeUploadBudget', () => HttpResponse.json(body)))
    const { user } = renderAppAt(ENCODING)
    const field = await enterSpeed(user, '20')
    await user.click(saveButton())
    expect(await screen.findByText(UNCONFIRMED)).toBeInTheDocument()
    expect(field).toHaveValue('20')
  })

  it('shouldKeepTheUnconfirmedMessageWhenAdminEntersAnotherSpeedAfterAnUnconfirmedSave', async () => {
    serve()
    server.use(
      graphql.mutation('ChangeUploadBudget', () =>
        HttpResponse.json({ errors: [{ message: 'offline' }] }),
      ),
    )
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, '20')
    await user.click(saveButton())
    expect(await screen.findByText(UNCONFIRMED)).toBeInTheDocument()
    const field = await enterSpeed(user, '10001')
    expect(field).toHaveAccessibleDescription(expect.stringContaining(UNCONFIRMED))
    await user.click(saveButton())
    expect(field).toHaveAccessibleDescription(
      expect.stringContaining('The highest upload speed is 10,000 Mb/s.'),
    )
    expect(field).toHaveAccessibleDescription(expect.stringContaining(UNCONFIRMED))
  })

  it('shouldClearTheUnconfirmedMessageWhenALaterSaveIsConfirmed', async () => {
    const state = serve()
    server.use(
      graphql.mutation(
        'ChangeUploadBudget',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, '20')
    await user.click(saveButton())
    expect(await screen.findByText(UNCONFIRMED)).toBeInTheDocument()
    await enterSpeed(user, '30')
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([30]))
    await waitFor(() => expect(screen.queryByText(UNCONFIRMED)).not.toBeInTheDocument())
    expect(await speedField()).toHaveValue('30')
  })

  it('shouldOfferRetryWhenTheBudgetCannotBeLoaded', async () => {
    const state = serve(on(20, 16))
    server.use(
      graphql.query(
        'UploadBudgetSetting',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    const { user } = renderAppAt(ENCODING)
    expect(await screen.findByText("Couldn't load the upload budget.")).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await speedField()).toHaveValue('20')
    expect(state.reads).toBe(1)
  })

  it('shouldShowTheSavedSpeedFromTheCacheWhenAdminReturnsBeforeTheRereadAnswers', async () => {
    const state = serve()
    const { user } = renderAppAt(ENCODING)
    await enterSpeed(user, '20')
    await user.click(saveButton())
    await waitFor(() => expect(saveButton()).toBeDisabled())
    const readsAfterSave = state.reads
    const reread = deferred()
    server.use(
      graphql.query<UploadBudgetSettingQuery>(
        'UploadBudgetSetting',
        async () => {
          state.reads++
          await reread.promise
          return HttpResponse.json({ data: { uploadBudgetSetting: state.setting } })
        },
        { once: true },
      ),
    )
    await returnToEncoding(user)
    expect(await speedField()).toHaveValue('20')
    expect(screen.getByText('Streams use up to 80%: 16 of 20 Mb/s.')).toBeInTheDocument()
    await waitFor(() => expect(state.reads).toBe(readsAfterSave + 1))
    reread.resolve()
  })

  it('shouldKeepTheEntryAndHoldSaveWhileARereadIsPending', async () => {
    const state = serve(on(20, 16))
    const { user } = renderAppAt(ENCODING)
    expect(await speedField()).toHaveValue('20')
    const reread = deferred()
    server.use(
      graphql.query<UploadBudgetSettingQuery>(
        'UploadBudgetSetting',
        async () => {
          await reread.promise
          return HttpResponse.json({ data: { uploadBudgetSetting: on(50, 40) } })
        },
        { once: true },
      ),
    )
    await returnToEncoding(user)
    await enterSpeed(user, '30')
    expect(saveButton()).toBeDisabled()
    reread.resolve()
    await waitFor(() =>
      expect(screen.getByText('Streams use up to 80%: 40 of 50 Mb/s.')).toBeInTheDocument(),
    )
    expect(await speedField()).toHaveValue('30')
    expect(saveButton()).toBeEnabled()
    expect(state.changes).toEqual([])
  })

  it('shouldShowARereadFailureAboveTheCachedSpeed', async () => {
    serve(on(20, 16))
    const { user } = renderAppAt(ENCODING)
    expect(await speedField()).toHaveValue('20')
    server.use(
      graphql.query(
        'UploadBudgetSetting',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    await returnToEncoding(user)
    expect(await screen.findByText("Couldn't load the latest upload budget.")).toBeInTheDocument()
    expect(await speedField()).toHaveValue('20')
  })

  it('shouldIgnoreRetryWhileASaveIsInFlight', async () => {
    const state = serve(on(20, 16))
    const { user } = renderAppAt(ENCODING)
    expect(await speedField()).toHaveValue('20')
    server.use(
      graphql.query(
        'UploadBudgetSetting',
        () => HttpResponse.json({ errors: [{ message: 'offline' }] }),
        { once: true },
      ),
    )
    await returnToEncoding(user)
    const retry = await screen.findByRole('button', { name: 'Retry' })
    const answer = deferred()
    server.use(
      graphql.mutation<ChangeUploadBudgetMutation, ChangeUploadBudgetMutationVariables>(
        'ChangeUploadBudget',
        async ({ variables }) => {
          state.changes.push(variables.input.internetUploadMegabitsPerSecond)
          await answer.promise
          state.setting = on(30, 24)
          return HttpResponse.json({
            data: { changeUploadBudget: { uploadBudgetSetting: state.setting, userErrors: [] } },
          })
        },
        { once: true },
      ),
    )
    await enterSpeed(user, '30')
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([30]))
    const readsDuringSave = state.reads
    await user.click(retry)
    answer.resolve()
    expect(await screen.findByText('Streams use up to 80%: 24 of 30 Mb/s.')).toBeInTheDocument()
    expect(state.reads).toBe(readsDuringSave)
  })

  it('shouldKeepTheNewerSpeedWhenAnEarlierSaveAnswersAfterTheAdminReturns', async () => {
    const state = serve()
    const firstAnswer = deferred()
    server.use(
      graphql.mutation<ChangeUploadBudgetMutation, ChangeUploadBudgetMutationVariables>(
        'ChangeUploadBudget',
        async ({ variables }) => {
          state.changes.push(variables.input.internetUploadMegabitsPerSecond)
          await firstAnswer.promise
          return HttpResponse.json({
            data: { changeUploadBudget: { uploadBudgetSetting: on(30, 24), userErrors: [] } },
          })
        },
        { once: true },
      ),
    )
    const { user, apolloClient } = renderAppAt(ENCODING)
    const answers = answersTakenBy(apolloClient)
    await enterSpeed(user, '30')
    await user.click(saveButton())
    await waitFor(() => expect(state.changes).toEqual([30]))
    await returnToEncoding(user)
    await enterSpeed(user, '40')
    await waitFor(() => expect(saveButton()).toBeEnabled())
    await user.click(saveButton())
    expect(await screen.findByText('Streams use up to 80%: 32 of 40 Mb/s.')).toBeInTheDocument()

    const firstAnswerTaken = answers.next('ChangeUploadBudget')
    firstAnswer.resolve()
    await firstAnswerTaken
    // The open page learns of a cache write only at Apollo's next broadcast. A page opened now,
    // with its read held, shows what the client kept.
    const reread = heldAnswer({ uploadBudgetSetting: state.setting })
    server.use(graphql.query('UploadBudgetSetting', reread.answer, { once: true }))
    await returnToEncoding(user)
    expect(await speedField()).toHaveValue('40')
    expect(screen.getByText('Streams use up to 80%: 32 of 40 Mb/s.')).toBeInTheDocument()
    const rereadTaken = answers.next('UploadBudgetSetting')
    await act(async () => {
      reread.release()
      await rereadTaken
    })
  })
})
