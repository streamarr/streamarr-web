import { Button, Checkbox, Stack, Textarea } from '@mantine/core'
import { useBlocker } from '@tanstack/react-router'
import { useState } from 'react'
import { useDiscardOnPageHide } from './useDiscardOnPageHide'

export function SaveRecoveryCode({
  code,
  onSaved,
  onDiscard = onSaved,
}: Readonly<{ code: string; onSaved: () => void; onDiscard?: () => void }>) {
  const [saved, setSaved] = useState(false)
  useDiscardOnPageHide(onDiscard)
  useBlocker({
    disabled: saved,
    shouldBlockFn: ({ current, next }) => {
      if (current.pathname === '/settings/account' && next.pathname === '/login') return false
      return !window.confirm(
        'Leave without saving? You won’t be able to see this recovery code again.',
      )
    },
  })

  return (
    <Stack>
      <Textarea
        label="Offline recovery code"
        description="This code is only shown once. Save it offline, separate from your password. Anyone with it can reset your password once without a server admin."
        value={code}
        autoComplete="off"
        spellCheck={false}
        readOnly
        autoFocus
        autosize
        ff="monospace"
        onFocus={(event) => event.currentTarget.select()}
      />
      <Checkbox
        label="I’ve saved my recovery code"
        checked={saved}
        onChange={(event) => setSaved(event.currentTarget.checked)}
      />
      <Button disabled={!saved} onClick={onSaved}>
        Continue
      </Button>
    </Stack>
  )
}
