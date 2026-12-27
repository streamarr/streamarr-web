import { createFileRoute } from '@tanstack/react-router'
import { HouseholdSettingsStart } from '../../identity/HouseholdSettingsStart'

export const Route = createFileRoute('/_authenticated/settings/household/')({
  component: HouseholdSettingsStart,
})
