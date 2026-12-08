import css from '@eslint/css'
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import { maxCommentLines } from './eslint-rules/maxCommentLines.ts'

export default defineConfig(
  // Vendored or generated: other tools own these files.
  globalIgnores([
    'dist/',
    'coverage/',
    'test-results/',
    'playwright-report/',
    'blob-report/',
    'src/graphql/generated/',
    'src/api/generated/',
    'src/routeTree.gen.ts',
    'src/styles/tokens.generated.css',
  ]),
  { files: ['**/*.css'], plugins: { css }, language: 'css/css' },
  {
    plugins: { streamarr: { rules: { 'max-comment-lines': maxCommentLines } } },
    rules: { 'streamarr/max-comment-lines': 'error' },
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    extends: [js.configs.recommended],
    // The router closes over a client that is assigned after the closure is created.
    rules: { 'prefer-const': ['error', { ignoreReadBeforeAssign: true }] },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // Omitting a key with `const { dropped: _dropped, ...rest } = value` leaves `_dropped` unused
      // on purpose; TypeScript's noUnusedLocals already allows it.
      '@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
      // An async function without await is how a fake or a no-op satisfies a Promise-returning type.
      '@typescript-eslint/require-await': 'off',
      // React calls event-handler props and ignores what they return.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      // TanStack Router redirects by throwing the object redirect() returns.
      '@typescript-eslint/only-throw-error': [
        'error',
        { allow: [{ from: 'package', package: '@tanstack/router-core', name: 'Redirect' }] },
      ],
    },
  },
  {
    // tsconfig.e2e.json owns these; the project service only discovers tsconfig.json.
    files: [
      'e2e/**/*.ts',
      'playwright.config.ts',
      'playwright.replay.config.ts',
      'playwright.audio-end.config.ts',
      'codegen.ts',
      'eslint-rules/**/*.ts',
    ],
    languageOptions: {
      parserOptions: { projectService: false, project: './tsconfig.e2e.json' },
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: { ...globals.browser, ...globals.serviceworker } },
  },
  {
    // The entry imports these files at run time. A value import of hls.js, or of
    // playbackCapabilities.ts, which imports it, would put hls.js in the entry's chunk.
    files: [
      'src/main.tsx',
      'src/router.ts',
      'src/streaming/decodingAnswers.ts',
      'src/streaming/videoQuestionsAfterLoad.ts',
      'src/streaming/webKit.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'hls.js',
              allowTypeImports: true,
              message: 'hls.js loads with the play route. Import only its types here.',
            },
          ],
          patterns: [
            {
              group: ['**/playbackCapabilities'],
              allowTypeImports: true,
              message: 'playbackCapabilities.ts imports hls.js. Import only its types here.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.test.{ts,tsx}'],
    // Asserting on a spy reads the method without calling it: expect(scope.skipWaiting).
    rules: { '@typescript-eslint/unbound-method': 'off' },
  },
  {
    // CSS Modules generate class names from file and class names, so a selector on them breaks
    // when either is renamed. Strings are matched, so selectors inside page.evaluate count too.
    files: ['e2e/**/*.ts', 'src/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: String.raw`Literal[value=/\[class[*^$~|]?=/]`,
          message: 'Find elements by role, label, text or data-testid, not by class names.',
        },
        {
          selector: String.raw`TemplateElement[value.raw=/\[class[*^$~|]?=/]`,
          message: 'Find elements by role, label, text or data-testid, not by class names.',
        },
      ],
    },
  },
  {
    files: ['scripts/**/*.mjs', 'e2e/**/*.mjs', '*.config.{js,cjs,ts}', 'codegen.ts'],
    languageOptions: { globals: globals.node },
  },
  // Last: turns off the stylistic rules Prettier already decides.
  prettier,
)
