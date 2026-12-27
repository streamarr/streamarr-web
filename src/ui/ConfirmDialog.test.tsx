import { act, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/render'
import { ConfirmDialog } from './ConfirmDialog'

function renderDialog(overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  const rendered = renderWithProviders(
    <ConfirmDialog
      opened
      title="Mark Northern Line as watched?"
      body="Every episode across 12 seasons will be marked watched."
      confirmLabel="Mark watched"
      icon="watched-action"
      onConfirm={onConfirm}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { ...rendered, onConfirm, onClose }
}

describe('ConfirmDialog', () => {
  it('presents the question, the consequence, and the two verbs', () => {
    renderDialog()
    const dialog = screen.getByRole('dialog', { name: 'Mark Northern Line as watched?' })
    expect(dialog).toHaveTextContent('Every episode across 12 seasons will be marked watched.')
    expect(screen.getByRole('button', { name: 'Mark watched' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('confirms without closing on its own, leaving that to the caller', async () => {
    const { user, onConfirm, onClose } = renderDialog()
    await user.click(screen.getByRole('button', { name: 'Mark watched' }))
    expect(onConfirm).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes on Cancel without confirming', async () => {
    const { user, onConfirm, onClose } = renderDialog()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('shouldDismissWithTheGivenLabelWhenTheCallerNamesTheDismissButton', async () => {
    const { user, onConfirm, onClose } = renderDialog({ dismissLabel: 'Go back' })
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Go back' }))

    expect(onClose).toHaveBeenCalledOnce()
    expect(onConfirm).not.toHaveBeenCalled()
  })

  function RefusedQuestion({ field = false }: Readonly<{ field?: boolean }>) {
    const [pending, setPending] = useState(false)
    const [error, setError] = useState<string | null>(null)
    return (
      <>
        <button>Behind</button>
        <ConfirmDialog
          opened
          title="Delete it?"
          body="Nobody can undo this."
          confirmLabel="Delete"
          icon={null}
          pending={pending}
          error={error}
          onConfirm={() => setPending(true)}
          onClose={vi.fn()}
        >
          {field && <input aria-label="Password" onKeyDown={() => setPending(true)} />}
        </ConfirmDialog>
        <output
          data-testid="refuse"
          onClick={() => {
            setPending(false)
            setError('Not allowed.')
          }}
        />
        <output data-testid="succeed" onClick={() => setPending(false)} />
      </>
    )
  }
  const refuse = () => act(() => screen.getByTestId('refuse').click())
  const succeed = () => act(() => screen.getByTestId('succeed').click())
  /** Settles once the dialog has put the first focus, which it does a moment after it opens. */
  const opened = () =>
    waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())

  it('shouldKeepTheKeyboardInTheQuestionFromTheConfirmationToTheRefusal', async () => {
    const { user } = renderWithProviders(<RefusedQuestion />)
    await opened()
    screen.getByRole('button', { name: 'Delete' }).focus()

    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog')).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('dialog')).toHaveFocus()

    refuse()
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  })

  it('shouldLeaveFocusInTheFieldThatThePersonConfirmsFrom', async () => {
    const { user } = renderWithProviders(<RefusedQuestion field />)
    await opened()
    const field = screen.getByRole('textbox', { name: 'Password' })
    field.focus()

    await user.keyboard('x')
    expect(field).toHaveFocus()

    refuse()
    expect(field).toHaveFocus()
  })

  it('shouldLeaveFocusWhereASuccessPutItWhenTheQuestionClosesAMomentLater', async () => {
    const { user } = renderWithProviders(<RefusedQuestion />)
    await opened()
    await user.click(screen.getByRole('button', { name: 'Delete' }))
    const behind = screen.getByText('Behind')
    behind.focus()

    succeed()

    expect(behind).toHaveFocus()
  })

  it("keeps the confirm button's name while a request is pending", () => {
    renderDialog({ pending: true })
    const confirm = screen.getByRole('button', { name: 'Mark watched' })
    expect(confirm).toBeDisabled()
    expect(confirm).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('announces a pending request through a live region that is already mounted', async () => {
    function Harness() {
      const [pending, setPending] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setPending(true)}>
            Start
          </button>
          <ConfirmDialog
            opened
            title="Remove Movies?"
            body="Your files stay on disk."
            confirmLabel="Remove library"
            icon={null}
            pending={pending}
            onConfirm={vi.fn()}
            onClose={vi.fn()}
          />
        </>
      )
    }
    const { user } = renderWithProviders(<Harness />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    await user.click(screen.getByRole('button', { name: 'Start' }))
    expect(screen.getByRole('status')).toHaveTextContent('Working…')
    expect(screen.getByRole('button', { name: 'Remove library' })).toBeDisabled()
  })

  it('renders nothing while closed', () => {
    renderDialog({ opened: false })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
