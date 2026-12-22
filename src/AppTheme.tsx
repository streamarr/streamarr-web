import { MantineProvider, useMantineColorScheme, type MantineProviderProps } from '@mantine/core'
import { useLayoutEffect, type ReactNode } from 'react'
import { cssVariablesResolver, theme } from './theme'

export function AppTheme({
  children,
  env,
}: Readonly<{ children: ReactNode; env?: MantineProviderProps['env'] }>) {
  return (
    <MantineProvider
      env={env}
      defaultColorScheme="auto"
      theme={theme}
      cssVariablesResolver={cssVariablesResolver}
    >
      <TokenAppearance />
      {children}
    </MantineProvider>
  )
}

// Mantine remembers the preference and resolves auto for its widgets. The token stylesheet
// needs the preference itself so its media query can follow the OS.
function TokenAppearance() {
  const { colorScheme } = useMantineColorScheme()
  useLayoutEffect(() => {
    document.documentElement.dataset.colorScheme = colorScheme === 'auto' ? 'system' : colorScheme
  }, [colorScheme])
  return null
}
