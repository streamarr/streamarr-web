import type { VisitorDevicesQuery } from '../graphql/generated/graphql'
import { HOUSEHOLD_ID } from './meFixture'

export type DeviceNode = VisitorDevicesQuery['householdDevices']['edges'][number]['node'] & {
  __typename: 'DeviceRegistrationDetails'
}

export const DEVICE_ID = '66666666-6666-6666-6666-666666666666'

export function device(overrides: Partial<DeviceNode> = {}): DeviceNode {
  return {
    __typename: 'DeviceRegistrationDetails',
    id: DEVICE_ID,
    householdId: HOUSEHOLD_ID,
    displayName: 'Living room TV',
    authorizingAccountDisplayName: 'Sam',
    status: 'ACTIVE',
    // A local time, so that the page's date reads the same in every time zone.
    pairedAt: new Date(2026, 10, 11, 12).toISOString(),
    ...overrides,
  }
}

export function devicesData(devices: DeviceNode[] = [], hasNextPage = false) {
  return {
    householdDevices: {
      __typename: 'DeviceRegistrationConnection',
      edges: devices.map((node) => ({
        __typename: 'DeviceRegistrationEdge',
        cursor: node.id,
        node,
      })),
      pageInfo: { hasNextPage, endCursor: devices.at(-1)?.id ?? null },
    },
  }
}
