import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/settings/profile/')({
  beforeLoad: ({ search }) => {
    throw redirect({ to: '/settings/profile/languages', search })
  },
})
