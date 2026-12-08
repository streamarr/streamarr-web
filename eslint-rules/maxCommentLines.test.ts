import css from '@eslint/css'
import { ESLint, RuleTester } from 'eslint'
import { dirname } from 'node:path'
import { describe, expect, it } from 'vitest'
import { maxCommentLines } from './maxCommentLines.ts'

RuleTester.describe = describe
RuleTester.it = it
RuleTester.itOnly = it.only

const lines = (...source: string[]) => source.join('\n')

// A directive that disables nothing is reported as unused, and that report is not under test.
const ruleTester = new RuleTester({ linterOptions: { reportUnusedDisableDirectives: 'off' } })

ruleTester.run('max-comment-lines', maxCommentLines, {
  valid: [
    {
      name: 'shouldAllowABlockCommentWhenItHoldsThreeLinesOfText',
      code: lines('/*', ' * one', ' * two', ' * three', ' */'),
    },
    {
      name: 'shouldAllowTsdocWhenOnlyDelimiterLinesTakeItPastThreeLines',
      code: lines('/**', ' * one', ' *', ' * two', ' * @returns three', ' */'),
    },
    {
      name: 'shouldAllowABlockCommentWhenItHoldsThreeLinesOfCommentMarkers',
      code: lines('/*', '   //', '   /*', '   //', ' */'),
    },
    {
      name: 'shouldAllowALineCommentRunWhenItHoldsThreeLinesOfText',
      code: lines('// one', '// two', '// three', 'const a = 1'),
    },
    {
      name: 'shouldAllowALineCommentRunWhenEmptyLineCommentsTakeItPastThreeLines',
      code: lines('// one', '//', '// two', '//', '// three'),
    },
    {
      name: 'shouldAllowALineCommentRunWhenATripleSlashLineTakesItPastThreeLines',
      code: lines('// one', '///', '// two', '// three'),
    },
    {
      name: 'shouldAllowTripleSlashLinesWhenTheyHoldNoText',
      code: lines('///', '///', '///', '///'),
    },
    {
      name: 'shouldAllowALineCommentRunWhenItsDelimiterLinesEndInWhitespace',
      code: lines('// one', '//\t', '///\t', '// two', '// three'),
    },
    {
      name: 'shouldEndALineCommentRunWhenABlankLineFollows',
      code: lines('// one', '// two', '// three', '', '// four'),
    },
    {
      name: 'shouldCountATrailingCommentAloneWhenLineCommentsFollowIt',
      code: lines('const a = 1 // one', '// two', '// three', '// four'),
    },
    {
      name: 'shouldCountATrailingCommentAloneWhenItFollowsALineCommentRun',
      code: lines('// one', '// two', '// three', 'const a = 1 // four'),
    },
    {
      name: 'shouldCountABlockCommentAloneWhenALineCommentRunFollowsIt',
      code: lines('/* one', '   two */', '// three', '// four'),
    },
    {
      name: 'shouldCountABlockCommentAloneWhenItFollowsALineCommentRun',
      code: lines('// one', '// two', '// three', '/* four */'),
    },
    {
      name: 'shouldCountEachBlockCommentAloneWhenBlockCommentsAreStacked',
      code: lines('/* one */', '/* two */', '/* three */', '/* four */'),
    },
    {
      name: 'shouldExemptALicenseNoticeWhenItHoldsCopyright',
      code: lines('/*', ' * Copyright 2026 one', ' * two', ' * three', ' * four', ' */'),
    },
    {
      name: 'shouldExemptALicenseNoticeWhenItHoldsLicense',
      code: lines('// Licensed under one', '// two', '// three', '// four'),
    },
    {
      name: 'shouldExemptALicenseNoticeWhenItHoldsSpdx',
      code: lines('// SPDX-FileContributor: one', '// two', '// three', '// four'),
    },
    {
      name: 'shouldExemptALicenseNoticeWhenALaterLineOfTheRunHoldsTheKeyword',
      code: lines('// one', '// two', '// Licensed under three', '// four'),
    },
    {
      name: 'shouldExemptALicenseNoticeWhenOnlyBlankLinesPrecedeIt',
      code: lines('', '  ', '/*', ' * Copyright 2026 one', ' * two', ' * three', ' * four', ' */'),
    },
    {
      name: 'shouldAllowADirectiveWhenItHoldsOneLine',
      code: lines('// eslint-disable-next-line no-console -- one reason', "console.log('kept')"),
    },
  ],
  invalid: [
    {
      name: 'shouldReportABlockCommentWhenItHoldsFourLinesOfText',
      code: lines('/*', ' * one', ' * two', ' * three', ' * four', ' */'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 6 }],
    },
    {
      name: 'shouldCountALineOfStarsWhenABlockCommentHoldsIt',
      code: lines('/*', ' * one', ' * two', ' * three', ' **', ' */'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 6 }],
    },
    {
      name: 'shouldCountALineOfSlashesWhenALineCommentRunHoldsIt',
      code: lines('// one', '// two', '// three', '// /'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldCountALineOfFourSlashesWhenALineCommentRunHoldsIt',
      code: lines('// one', '// two', '// three', '////'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldCountCommentMarkersAsTextWhenABlockCommentHoldsThem',
      code: lines('/*', '   //', '   /*', '   //', '   one', ' */'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 6 }],
    },
    {
      name: 'shouldCountTextOnTheDelimiterLinesWhenABlockOpensAndClosesBesideIt',
      code: lines('/** one', ' * two', ' * three', ' * four */'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldCountTsdocTagsWhenTheyTakeItPastThreeLines',
      code: lines(
        '/**',
        ' * Adds two numbers.',
        ' * @param a the first',
        ' * @param b the second',
        ' * @returns their sum',
        ' */',
      ),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 6 }],
    },
    {
      name: 'shouldReportALineCommentRunWhenItHoldsFourLinesOfText',
      code: lines('function f() {', '  // one', '  // two', '    // three', '  // four', '}'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 2, endLine: 5 }],
    },
    {
      name: 'shouldReportADirectiveWhenItsReasonRunsPastThreeLines',
      code: lines(
        '/* eslint-disable no-console --',
        '   two',
        '   three',
        '   four */',
        "console.log('kept')",
      ),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldCountADirectiveWhenItEndsALongerLineCommentRun',
      code: lines(
        '// one',
        '// two',
        '// three',
        '// eslint-disable-next-line no-console',
        "console.log('kept')",
      ),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldReportProseWhenItMentionsALicenseInLowerCase',
      code: lines('// one license', '// two', '// three', '// four'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldReportALicenseNoticeWhenCodePrecedesIt',
      code: lines(
        "import a from 'a'",
        '/*',
        ' * Copyright 2026 one',
        ' * two',
        ' * three',
        ' * four',
        ' */',
      ),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 2, endLine: 7 }],
    },
    {
      name: 'shouldReportALicenseNoticeWhenCodePrecedesItOnItsFirstLine',
      code: lines('const a = 1 /* Copyright 2026 one', '   two', '   three', '   four */'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 1, endLine: 4 }],
    },
    {
      name: 'shouldReportALicenseNoticeWhenAnotherCommentPrecedesIt',
      code: lines('// one', '', '// Licensed under two', '// three', '// four', '// five'),
      errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 3, endLine: 6 }],
    },
  ],
})

new RuleTester({ plugins: { css }, language: 'css/css' }).run(
  'max-comment-lines in CSS',
  maxCommentLines,
  {
    valid: [
      {
        name: 'shouldAllowACssCommentWhenItHoldsThreeLinesOfText',
        code: lines('/*', ' * one', ' *', ' * two', ' * three', ' */', 'a {}'),
      },
      {
        name: 'shouldExemptALicenseNoticeWhenItOpensACssFile',
        code: lines('/*', ' * Copyright 2026 one', ' * two', ' * three', ' * four', ' */', 'a {}'),
      },
    ],
    invalid: [
      {
        name: 'shouldReportACssCommentWhenItHoldsFourLinesOfText',
        code: lines('a {}', '/*', ' * one', ' * two', ' * three', ' * four', ' */'),
        errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 2, endLine: 7 }],
      },
      {
        name: 'shouldReportALicenseNoticeWhenACssRulePrecedesIt',
        code: lines('a {}', '/*', ' * Copyright 2026 one', ' * two', ' * three', ' * four', ' */'),
        errors: [{ messageId: 'tooManyLines', data: { count: 4 }, line: 2, endLine: 7 }],
      },
    ],
  },
)

describe('eslint.config.js', () => {
  const eslint = new ESLint({ cwd: dirname(import.meta.dirname) })

  it.each([
    'src/sw/decisions.ts',
    'src/streaming/Player.tsx',
    'e2e/direct-play.spec.ts',
    'e2e/stub-server.mjs',
    'postcss.config.cjs',
    'eslint.config.js',
    'src/streaming/PlaybackData.module.css',
  ])('shouldReportLongCommentsAsErrorsWhenLinting %s', async (filePath) => {
    const config: unknown = await eslint.calculateConfigForFile(filePath)

    expect(config).toMatchObject({ rules: { 'streamarr/max-comment-lines': [2] } })
  })

  it.each([
    'src/graphql/generated/graphql.ts',
    'src/api/generated/openapi.d.ts',
    'src/routeTree.gen.ts',
    'src/styles/tokens.generated.css',
  ])('shouldSkipLongCommentsWhenLintingGeneratedFile %s', async (filePath) => {
    expect(await eslint.isPathIgnored(filePath)).toBe(true)
  })
})
