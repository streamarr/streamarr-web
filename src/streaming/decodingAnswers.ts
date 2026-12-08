import type { DecodingAnswer, PlaybackPlatform } from './playbackCapabilities'
import { isWebKit } from './webKit'

type DecodingInfo = NonNullable<PlaybackPlatform['decodingInfo']>

/** The answers a browser gave to decodingInfo while the page stays open. */
export interface DecodingAnswers {
  /**
   * Answers as the browser's decodingInfo does, reusing a supported answer. Questions go to the
   * browser one at a time in ask order, each with a 250 ms turn; while one outlasts its turn, none
   * waits. A refusal or a rejection is not kept, so the next ask goes to the browser again.
   */
  ask: DecodingInfo
}

// WebKit answers one question at a time, and a synchronous canPlayType or isTypeSupported call for
// a new type waits behind them all (docs/research/webkit-decoding-info.md). Safari 26.6 took 114 ms
// over one question of a page's first declaration, so a shorter turn would give up on it.
const QUESTION_TURN_MS = 250

interface Question {
  answer?: DecodingAnswer
  // Settles with the browser's first supported answer, whichever sending of the question it answers.
  answered: Promise<DecodingAnswer>
  keep: (answer: DecodingAnswer) => void
  // The sending that another ask shares while it waits in line or is within its turn.
  shared?: Promise<DecodingAnswer>
}

/** Asks the browser's own `MediaCapabilities.decodingInfo`. */
export function browserDecodingInfo(
  configuration: MediaDecodingConfiguration,
): Promise<DecodingAnswer> {
  return navigator.mediaCapabilities.decodingInfo(configuration)
}

/**
 * The decoding answers this page keeps: a store on Apple's WebKit, and none in any other browser or
 * where the browser lacks MediaCapabilities.
 */
export function browserDecodingAnswers(): DecodingAnswers | undefined {
  // A source study found that Apple's WebKit answers from page settings alone and keeps no answer
  // (docs/research/webkit-decoding-info.md). Chromium answers from how earlier playback went, and
  // no study covers Firefox or WebKit's other ports, such as GStreamer on Linux.
  const onApplesWebKit =
    isWebKit(navigator.userAgent) && /^(?:Mac|iPhone|iPad|iPod)/.test(navigator.platform)
  if (!onApplesWebKit || !('mediaCapabilities' in navigator)) {
    return undefined
  }
  return createDecodingAnswers({ decodingInfo: browserDecodingInfo })
}

/**
 * Keeps each answer of `decodingInfo` that says supported, for as long as the returned object
 * lives. A page creates at most one, and nothing reaches storage, so the answers end when the page
 * closes.
 */
export function createDecodingAnswers({
  decodingInfo,
}: {
  decodingInfo: DecodingInfo
}): DecodingAnswers {
  const questions = new Map<string, Question>()
  const line = createQuestionLine()

  function questionAbout(configuration: MediaDecodingConfiguration): Question {
    const key = questionKey(configuration)
    const known = questions.get(key)
    if (known) {
      return known
    }
    const question = unansweredQuestion()
    questions.set(key, question)
    return question
  }

  async function sendInLine(
    question: Question,
    configuration: MediaDecodingConfiguration,
  ): Promise<DecodingAnswer> {
    let sharing = true
    const stopSharing = () => {
      if (sharing) {
        sharing = false
        question.shared = undefined
      }
    }
    const turn = await line.takeTurn()
    if (question.answer) {
      turn.end()
      return question.answer
    }
    const turnPasses = setTimeout(() => {
      stopSharing()
      turn.pass()
    }, QUESTION_TURN_MS)
    try {
      const answer = await decodingInfo(configuration)
      // WebKit resolves a question whose reply it cancelled with the values of a refusal
      // (docs/research/webkit-decoding-info.md), so a refusal may be no answer at all.
      if (!answer.supported) {
        stopSharing()
        return answer
      }
      question.keep(answer)
      return answer
    } catch (error) {
      stopSharing()
      throw error
    } finally {
      clearTimeout(turnPasses)
      turn.end()
    }
  }

  return {
    ask: (configuration) => {
      const question = questionAbout(configuration)
      if (question.answer) {
        return Promise.resolve(question.answer)
      }
      question.shared ??= Promise.race([sendInLine(question, configuration), question.answered])
      return question.shared
    },
  }
}

interface Turn {
  // The browser settled the question, or the question needs no sending. Lets the next question in
  // line go to the browser.
  end: () => void
  // The turn passed without an answer. The question is overdue until `end`.
  pass: () => void
}

// Lets one question at a time go to the browser, in the order the questions take their turns.
// While a question is overdue, every question goes at once and holds no line.
function createQuestionLine() {
  const waiting: ((holdsLine: boolean) => void)[] = []
  let held = false
  let overdue = 0

  function letWaitingGo() {
    if (overdue > 0) {
      waiting.splice(0).forEach((go) => go(false))
      return
    }
    if (held || waiting.length === 0) {
      return
    }
    held = true
    waiting.shift()?.(true)
  }

  function turnOf(holdsLine: boolean): Turn {
    let holding = holdsLine
    let owed = false
    const leaveLine = () => {
      if (holding) {
        holding = false
        held = false
      }
      letWaitingGo()
    }
    return {
      pass: () => {
        owed = true
        overdue += 1
        leaveLine()
      },
      end: () => {
        if (owed) {
          owed = false
          overdue -= 1
        }
        leaveLine()
      },
    }
  }

  return {
    takeTurn: () =>
      new Promise<Turn>((resolve) => {
        waiting.push((holdsLine) => resolve(turnOf(holdsLine)))
        letWaitingGo()
      }),
  }
}

function unansweredQuestion(): Question {
  let resolveAnswered: (answer: DecodingAnswer) => void = () => {}
  const question: Question = {
    answered: new Promise((resolve) => {
      resolveAnswered = resolve
    }),
    keep: (answer) => {
      question.answer ??= answer
      resolveAnswered(answer)
    },
  }
  return question
}

// Two configurations are the same question only when every field is equal, in whatever order the
// fields were written.
function questionKey(configuration: MediaDecodingConfiguration): string {
  return JSON.stringify(configuration, (_field, value: unknown) => withSortedFields(value))
}

function withSortedFields(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value
  }
  return Object.fromEntries(
    Object.entries(value).sort(([first], [second]) => first.localeCompare(second)),
  )
}
