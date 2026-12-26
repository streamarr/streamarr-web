import { createFileRoute } from '@tanstack/react-router'
import { ShareOffersScreen } from '../../identity/PendingShareRequestsScreen'

export const Route = createFileRoute('/_authenticated/settings/household/pending-share-requests')({
  component: ShareOffersScreen,
})
