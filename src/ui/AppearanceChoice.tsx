import { useMantineColorScheme } from '@mantine/core'
import { useId } from 'react'
import styles from './AppearanceChoice.module.css'

const options = [
  ['auto', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
] as const

export function AppearanceChoice() {
  const name = useId()
  const { colorScheme, setColorScheme } = useMantineColorScheme()
  return (
    <fieldset className={styles.appearance}>
      <legend>Appearance</legend>
      <div className={styles.options}>
        {options.map(([value, label]) => (
          <label key={value}>
            <input
              name={name}
              type="radio"
              value={value}
              checked={colorScheme === value}
              onChange={() => setColorScheme(value)}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
