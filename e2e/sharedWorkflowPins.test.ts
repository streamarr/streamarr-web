import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const SHARED_REFERENCE = /uses:\s*['"]?(streamarr\/streamarr-workflows\/.*)$/gm

function sharedWorkflowReferences(): string[] {
  return readdirSync('.github', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) =>
      [...readFileSync(join('.github', file), 'utf8').matchAll(SHARED_REFERENCE)].map(
        ([, reference]) => `${file}: ${reference}`,
      ),
    )
}

describe('the shared workflow pins in CI', () => {
  // Renovate follows a commit pin through the branch its comment names, and skips a pin without
  // one as an unversioned reference, and says nothing.
  it('shouldPinEachToAFullCommitThatRenovateFollowsOnMain', () => {
    const references = sharedWorkflowReferences()

    expect(references).not.toEqual([])
    expect(references.filter((reference) => !/@[a-f0-9]{40} # main$/.test(reference))).toEqual([])
  })
})
