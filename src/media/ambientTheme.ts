// The server derives these role-named slots per title (AmbientColors.theme). A slot maps to the
// same surface whether the theme is dark or bright, so nothing here branches on which it got.
export interface AmbientTheme {
  base: string
  panel: string
  selected: string
  accent: string
  onAccent: string
  textPrimary: string
  textSecondary: string
}

export interface AmbientColors {
  topLeft: string
  topRight: string
  bottomRight: string
  bottomLeft: string
  primary: string
  theme: AmbientTheme
}

/**
 * A title's accent, the words on it, and the grey that a hover moves the accent toward. That grey
 * is the opposite of the words, because the server promises them no more than 4.5:1 at rest.
 */
export function accentVariables({ accent, onAccent }: Pick<AmbientTheme, 'accent' | 'onAccent'>) {
  return {
    '--ambient-accent': accent,
    '--ambient-on-accent': onAccent,
    '--ambient-accent-hover-toward': `oklch(from ${onAccent} calc(1 - l) 0 0)`,
  }
}
