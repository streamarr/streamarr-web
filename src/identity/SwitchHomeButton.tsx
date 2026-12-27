import { Button, type ButtonProps } from '@mantine/core'
import styles from './SwitchHomeButton.module.css'

/**
 * A button that switches to the Household it names, over as many lines as the name takes. It keeps
 * focus while the switch is underway, so that a refusal is read from there.
 */
export function SwitchHomeButton({
  switching,
  className,
  ...props
}: Readonly<
  ButtonProps & { switching: boolean; onClick: () => void; 'aria-describedby'?: string }
>) {
  return (
    <Button
      {...props}
      aria-busy={switching}
      aria-disabled={switching}
      classNames={{ root: styles.button, label: styles.label }}
      className={className}
    />
  )
}
