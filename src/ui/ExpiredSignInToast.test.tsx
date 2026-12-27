import { act, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { resizeObserverInstances } from '../../vitest.setup'
import { AppTheme } from '../AppTheme'
import { renderWithProviders } from '../test/render'
import { ExpiredSignInToast } from './ExpiredSignInToast'

function reportedHeight() {
  return document.documentElement.style.getPropertyValue('--toast-height')
}

describe('ExpiredSignInToast', () => {
  it('shouldSignInAgainOnlyWhenThePersonAsks', async () => {
    const onSignInAgain = vi.fn()
    const { user } = renderWithProviders(<ExpiredSignInToast shown onSignInAgain={onSignInAgain} />)
    expect(onSignInAgain).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Sign in again' }))

    expect(onSignInAgain).toHaveBeenCalledOnce()
  })

  it('shouldTellThePageItsHeightOnlyWhileItShows', () => {
    const { rerender } = renderWithProviders(<ExpiredSignInToast shown onSignInAgain={() => {}} />)
    act(() => {
      for (const observer of resizeObserverInstances)
        observer.callback(
          [
            {
              borderBoxSize: [{ blockSize: 76, inlineSize: 480 }],
            } as unknown as ResizeObserverEntry,
          ],
          observer,
        )
    })
    expect(reportedHeight()).toBe('76px')

    rerender(
      <AppTheme env="test">
        <ExpiredSignInToast shown={false} onSignInAgain={() => {}} />
      </AppTheme>,
    )
    expect(reportedHeight()).toBe('')
  })
})
