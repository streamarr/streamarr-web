import { createFileRoute } from '@tanstack/react-router'
import { ProfileSettings, validateProfileSearch } from '../../profile/ProfileSettings'

export const Route = createFileRoute('/_authenticated/settings/profile')({
  validateSearch: validateProfileSearch,
  component: ProfileSettings,
})
