import { createFileRoute } from '@tanstack/react-router'
import { RecoverySettings } from '../../auth/RecoverySettings'

export const Route = createFileRoute('/_authenticated/settings/account/')({
  component: RecoverySettings,
})
