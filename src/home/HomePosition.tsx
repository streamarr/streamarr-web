import { Component, createRef, type ReactNode } from 'react'

const sectionSelector = '[data-home-order]'
const control = 'button, a[href]'
export const LIBRARY_LIST_ORDER = 1
type Props = Readonly<{ children: ReactNode }>
interface Position {
  anchor?: HTMLElement
  top: number
  focused?: HTMLElement
  shown?: { height: number; top: number }
  card: number
  order: number
  libraryId?: string
}

function cardsIn(section: HTMLElement | null | undefined) {
  return Array.from(section?.querySelectorAll<HTMLElement>('[data-home-card]') ?? [])
}

// The card that took the place of a lost one, or else the nearest control.
function focusNearby(root: HTMLElement, { card, order, libraryId }: Position) {
  const sections = Array.from(root.querySelectorAll<HTMLElement>(sectionSelector))
  const following = sections.filter((section) => Number(section.dataset.homeOrder) >= order)
  const same = libraryId
    ? sections.find((section) => section.dataset.homeLibrary === libraryId)
    : sections.find((section) => Number(section.dataset.homeOrder) === order)
  const cards = cardsIn(
    order === LIBRARY_LIST_ORDER || order < 0
      ? following.find((section) => cardsIn(section).length > 0)
      : same,
  )
  const previous = sections.findLast((section) => Number(section.dataset.homeOrder) < order)
  const target =
    cards[Math.min(card, cards.length - 1)] ??
    (same ?? following[0] ?? previous)?.querySelector<HTMLElement>(control) ??
    root.querySelector<HTMLElement>(control) ??
    root.ownerDocument.querySelector<HTMLElement>('nav a[href="/"]')
  target?.focus()
}

// How much of a card its shelf and the page let the viewer see.
function shownPart(card: HTMLElement | undefined) {
  const panel = card?.closest<HTMLElement>('[data-scroll-panel]')
  const main = card?.closest('main')
  if (!card || !panel || !main) return
  const [{ top, bottom }, ...frames] = [card, panel, main].map((box) => box.getBoundingClientRect())
  const height =
    Math.min(bottom, ...frames.map((frame) => frame.bottom)) -
    Math.max(top, ...frames.map((frame) => frame.top))
  return { height: Math.max(0, height), top }
}

// The shelf puts a card back where it was. Only a card that its shelf cannot bring back moves the
// page. A card that the viewer had scrolled away has no visible part to lose.
function keepShown(card: HTMLElement, before: NonNullable<Position['shown']>) {
  const hidden = () => (shownPart(card)?.height ?? 0) < before.height - 1
  const panel = card.closest('[data-scroll-panel]')
  if (!panel || !hidden()) return
  panel.scrollTop += card.getBoundingClientRect().top - before.top
  if (hidden()) card.scrollIntoView({ block: 'nearest' })
}

function readingAnchor(root: HTMLElement, active: Element | null) {
  const main = root.closest('main')
  if (!main) return
  const bounds = main.getBoundingClientRect()
  if (active instanceof HTMLElement && root.contains(active)) {
    const rect = active.getBoundingClientRect()
    // A card can move inside its own shelf, and the page must not follow it.
    if (rect.bottom > bounds.top && rect.top < bounds.bottom)
      return active.closest<HTMLElement>(sectionSelector) ?? active
  }
  if (!main.scrollTop) return
  return Array.from(root.querySelectorAll<HTMLElement>(sectionSelector)).find((section) => {
    const rect = section.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  })
}

// Measure before React inserts shelves or removes a focused control. A layout effect runs too late.
export class HomePosition extends Component<Props, unknown, Position | undefined> {
  private readonly root = createRef<HTMLDivElement>()

  getSnapshotBeforeUpdate() {
    const root = this.root.current
    if (!root) return
    const active = root.ownerDocument.activeElement
    const anchor = readingAnchor(root, active)
    const focused = active instanceof HTMLElement && root.contains(active) ? active : undefined
    const section = focused?.closest<HTMLElement>(sectionSelector)
    return {
      anchor,
      top: anchor?.getBoundingClientRect().top ?? 0,
      focused,
      shown: shownPart(focused),
      card: focused ? Math.max(cardsIn(section).indexOf(focused), 0) : 0,
      order: Number(section?.dataset.homeOrder ?? -1),
      libraryId: section?.dataset.homeLibrary,
    }
  }

  componentDidUpdate(_props: Props, _state: unknown, position?: Position) {
    const root = this.root.current
    if (!root || !position) return
    const { anchor, focused, shown, top } = position
    const main = root.closest('main')
    if (main && anchor?.isConnected) main.scrollTop += anchor.getBoundingClientRect().top - top
    if (shown && focused?.isConnected) keepShown(focused, shown)
    const lost = focused && !focused.isConnected
    if (lost && root.ownerDocument.activeElement === root.ownerDocument.body)
      focusNearby(root, position)
  }

  render() {
    return <div ref={this.root}>{this.props.children}</div>
  }
}
