import { SourceCode, type Rule } from 'eslint'

type Comment = ReturnType<SourceCode['getAllComments']>[number]

interface CommentBlock {
  readonly comments: Comment[]
  last: Comment
}

const MAX_LINES = 3
const HOLDS_TEXT = /[^\s*/]/
const LICENSE_NOTICE = /\b(?:Copyright|License|SPDX)/

// ESLint's JavaScript SourceCode implements this TextSourceCode method; its typings leave it out.
type DirectiveAwareSourceCode = SourceCode & { getInlineConfigNodes(): Comment[] }

export const maxCommentLines: Rule.RuleModule = {
  meta: {
    type: 'suggestion',
    docs: { description: `Limit each comment to ${MAX_LINES} lines of text` },
    schema: [],
    messages: {
      tooManyLines:
        `Comment has {{count}} lines of text; the limit is ${MAX_LINES}. Keep what the code ` +
        'cannot say, and move the rest into the code, a test, an ADR or an issue.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode as DirectiveAwareSourceCode
    const directives = new Set(sourceCode.getInlineConfigNodes())

    return {
      Program() {
        for (const block of commentBlocks(sourceCode)) {
          const count = block.comments.reduce((sum, comment) => sum + textLines(comment), 0)
          if (count <= MAX_LINES || isExempt(block, directives)) continue

          context.report({
            loc: {
              start: sourceCode.getLoc(block.comments[0]).start,
              end: sourceCode.getLoc(block.last).end,
            },
            messageId: 'tooManyLines',
            data: { count },
          })
        }
      },
    }
  },
}

function commentBlocks(sourceCode: SourceCode): CommentBlock[] {
  const blocks: CommentBlock[] = []
  let block: CommentBlock | null = null
  for (const comment of sourceCode.getAllComments()) {
    if (block === null || !continuesRun(sourceCode, block.last, comment)) {
      block = { comments: [], last: comment }
      blocks.push(block)
    }
    block.comments.push(comment)
    block.last = comment
  }
  return blocks
}

function continuesRun(sourceCode: SourceCode, previous: Comment, comment: Comment): boolean {
  return (
    previous.type === 'Line' &&
    comment.type === 'Line' &&
    sourceCode.getLoc(comment).start.line === sourceCode.getLoc(previous).end.line + 1 &&
    standsAlone(sourceCode, previous) &&
    standsAlone(sourceCode, comment)
  )
}

function standsAlone(sourceCode: SourceCode, comment: Comment): boolean {
  const { line, column } = sourceCode.getLoc(comment).start
  return sourceCode.lines[line - 1].slice(0, column).trim() === ''
}

function textLines(comment: Comment): number {
  return SourceCode.splitLines(comment.value).filter((line) => HOLDS_TEXT.test(line)).length
}

function isExempt(block: CommentBlock, directives: Set<Comment>): boolean {
  if (block.comments.length === 1 && directives.has(block.last)) return true
  return block.comments.some((comment) => LICENSE_NOTICE.test(comment.value))
}
