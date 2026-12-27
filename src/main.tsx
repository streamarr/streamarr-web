import '@mantine/core/styles.css'
import './styles/tokens.generated.css'
import './styles/fonts.css'

import { ApolloProvider } from '@apollo/client/react'
import { RouterProvider } from '@tanstack/react-router'
import { MotionConfig } from 'motion/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AuthProvider } from './auth/AuthProvider'
import { postCsrfTokenToServiceWorker } from './auth/csrf'
import { inactiveRenewalBridge } from './auth/renewalBridge'
import { createBrowserRenewalBridge, registerSessionServiceWorker } from './auth/renewalBrowser'
import { createAppRouter } from './router'
import { browserDecodingAnswers } from './streaming/decodingAnswers'
import { askVideoQuestionsAfterLoad } from './streaming/videoQuestionsAfterLoad'
import { AppTheme } from './AppTheme'

const renewal = 'serviceWorker' in navigator ? createBrowserRenewalBridge() : inactiveRenewalBridge
const decodingAnswers = browserDecodingAnswers()
const { router, apolloClient, session, subscriptions } = createAppRouter({
  renewal,
  decodingAnswers,
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppTheme>
      <MotionConfig reducedMotion="user">
        <ApolloProvider client={apolloClient}>
          <AuthProvider sessionStore={session} renewal={renewal} subscriptions={subscriptions}>
            <RouterProvider router={router} />
          </AuthProvider>
        </ApolloProvider>
      </MotionConfig>
    </AppTheme>
  </StrictMode>,
)

void askVideoQuestionsAfterLoad({
  pageAnswers: decodingAnswers,
  page: window,
  loadCapabilities: () => import('./streaming/playbackCapabilities'),
})

// Registered after rendering starts, so the page never waits on the worker.
if ('serviceWorker' in navigator) {
  try {
    await registerSessionServiceWorker()
    postCsrfTokenToServiceWorker()
  } catch {
    // Best-effort: the app works without the worker.
  }
}
