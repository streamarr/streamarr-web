export interface ResumeSearch {
  redirect?: string
}

/** The search that has the Profile picker lead back to the page at `href`. Home is its default. */
export function backTo(href: string): ResumeSearch {
  return href === '/' ? {} : { redirect: href }
}

/**
 * The ?redirect= target is untrusted: only an in-app href survives. '//' is protocol-relative,
 * and browsers normalize backslashes to slashes — '/\evil.example' is '//evil.example' in disguise.
 */
export function sanitizeResumeTarget(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/')) {
    return undefined
  }
  if (value.startsWith('//') || value.includes('\\')) {
    return undefined
  }
  return value
}
