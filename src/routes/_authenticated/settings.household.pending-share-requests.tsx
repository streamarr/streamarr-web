import { createFileRoute } from '@tanstack/react-router'
import { PendingShareRequestsScreen } from '../../identity/PendingShareRequestsScreen'

export const Route = createFileRoute('/_authenticated/settings/household/pending-share-requests')({
  component: PendingShareRequestsScreen,
})
