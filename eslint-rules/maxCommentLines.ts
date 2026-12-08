import type { CSSSourceCode } from '@eslint/css'
import { SourceCode, type Rule } from 'eslint'

interface Comment {
  readonly kind: 'line' | 'block'
  readonly value: string
  readonly loc: ReturnType<SourceCode['getLoc']>
  readonly start: number
}

interface CommentBlock {
  readonly comments: Comment[]
  last: Comment
}

const MAX_LINES = 3
// A line comment's body is a delimiter when empty or the lone `/` that `///` leaves, so `// /` is
// text. A block comment's line is a delimiter when it holds only whitespace and at most one `*`.
const isDelimiterLine = {
  line: (line: string) => ['', '/'].includes(line.trimEnd()),
  block: (line: string) => ['', '*'].includes(line.trim()),
}
const LICENSE_NOTICE = /\b(?:Copyright|License|SPDX)/

export const maxCommentLines: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    languages: ['js/js', 'css/css'],
    docs: { description: `Limit each comment to ${MAX_LINES} lines of text` },
    schema: [],
    messages: {
      tooManyLines:
        `Comment has {{count}} lines of text; the limit is ${MAX_LINES}. Keep what the code ` +
        'cannot say, and move the rest into the code, a test, an ADR or an issue.',
    },
  },
  create(context) {
    const sourceCode: SourceCode | CSSSourceCode = context.sourceCode
    const check = () => {
      for (const block of commentBlocks(sourceCode)) {
        const count = block.comments.reduce((sum, comment) => sum + textLines(comment), 0)
        if (count <= MAX_LINES || isLicenseNotice(sourceCode.text, block)) continue

        context.report({
          loc: { start: block.comments[0].loc.start, end: block.last.loc.end },
          messageId: 'tooManyLines',
          data: { count },
        })
      }
    }
    return { Program: check, StyleSheet: check }
  },
}

function commentsOf(sourceCode: SourceCode | CSSSourceCode): Comment[] {
  if (!('getAllComments' in sourceCode)) {
    return (sourceCode.comments ?? []).map((comment) => ({
      kind: 'block',
      value: comment.value,
      loc: sourceCode.getLoc(comment),
      start: sourceCode.getRange(comment)[0],
    }))
  }
  return sourceCode.getAllComments().map((comment) => ({
    kind: comment.type === 'Line' ? 'line' : 'block',
    value: comment.value,
    loc: sourceCode.getLoc(comment),
    start: sourceCode.getRange(comment)[0],
  }))
}

function commentBlocks(sourceCode: SourceCode | CSSSourceCode): CommentBlock[] {
  const blocks: CommentBlock[] = []
  let block: CommentBlock | null = null
  for (const comment of commentsOf(sourceCode)) {
    if (block === null || !continuesRun(sourceCode.lines, block.last, comment)) {
      block = { comments: [], last: comment }
      blocks.push(block)
    }
    block.comments.push(comment)
    block.last = comment
  }
  return blocks
}

function continuesRun(lines: string[], previous: Comment, comment: Comment): boolean {
  return (
    previous.kind === 'line' &&
    comment.kind === 'line' &&
    comment.loc.start.line === previous.loc.end.line + 1 &&
    standsAlone(lines, previous) &&
    standsAlone(lines, comment)
  )
}

function standsAlone(lines: string[], comment: Comment): boolean {
  const { line, column } = comment.loc.start
  return lines[line - 1].slice(0, column).trim() === ''
}

function textLines(comment: Comment): number {
  const lines = SourceCode.splitLines(comment.value)
  return lines.filter((line) => !isDelimiterLine[comment.kind](line)).length
}

function isLicenseNotice(text: string, block: CommentBlock): boolean {
  return (
    leadsTheFile(text, block.comments[0]) &&
    block.comments.some((comment) => LICENSE_NOTICE.test(comment.value))
  )
}

function leadsTheFile(text: string, comment: Comment): boolean {
  return text.slice(0, comment.start).trim() === ''
}
