import { useMantineColorScheme, VisuallyHidden } from '@mantine/core'
import { useId } from 'react'
import styles from './AppearanceChoice.module.css'
import { Icon } from './Icon'

const options = [
  ['auto', 'System', 'appearance-system'],
  ['light', 'Light', 'appearance-light'],
  ['dark', 'Dark', 'appearance-dark'],
] as const

export function AppearanceChoice() {
  const name = useId()
  const { colorScheme, setColorScheme } = useMantineColorScheme()
  return (
    <fieldset className={styles.appearance}>
      <VisuallyHidden component="legend">Appearance</VisuallyHidden>
      {options.map(([value, label, icon]) => (
        <label key={value} title={label}>
          <input
            name={name}
            type="radio"
            value={value}
            checked={colorScheme === value}
            onChange={() => setColorScheme(value)}
          />
          <span className={styles.glyph}>
            <Icon name={icon} size={16} />
          </span>
          <VisuallyHidden>{label}</VisuallyHidden>
        </label>
      ))}
    </fieldset>
  )
}
