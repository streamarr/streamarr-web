import { Component, createRef, type ReactNode } from 'react'

const sectionSelector = '[data-home-order]'
const control = 'button, a[href]'
export const LIBRARY_LIST_ORDER = 1
type Props = Readonly<{ children: ReactNode }>
interface Position {
  anchor?: HTMLElement
  top: number
  retry?: HTMLElement
  order: number
}

function focusAfterRetry(root: HTMLElement, order: number) {
  const sections = Array.from(root.querySelectorAll<HTMLElement>(sectionSelector))
  const following = sections.filter((section) => Number(section.dataset.homeOrder) > order)
  const recovered =
    order === LIBRARY_LIST_ORDER
      ? following.find((section) => section.querySelector('[data-home-card]'))
      : sections.find((section) => Number(section.dataset.homeOrder) === order)
  const previous = sections.filter((section) => Number(section.dataset.homeOrder) < order).at(-1)
  const target =
    recovered?.querySelector<HTMLElement>('[data-home-card]') ??
    (order < 0 ? root.querySelector<HTMLElement>('[data-home-card]') : null) ??
    (recovered ?? following[0] ?? previous)?.querySelector<HTMLElement>(control) ??
    root.querySelector<HTMLElement>(control) ??
    root.ownerDocument.querySelector<HTMLElement>('nav a[href="/"]')
  target?.focus()
}

function readingAnchor(root: HTMLElement, active: Element | null) {
  const main = root.closest('main')
  if (!main) return
  const bounds = main.getBoundingClientRect()
  if (active instanceof HTMLElement && root.contains(active)) {
    const rect = active.getBoundingClientRect()
    if (rect.bottom > bounds.top && rect.top < bounds.bottom) return active
  }
  if (!main.scrollTop) return
  return Array.from(root.querySelectorAll<HTMLElement>(sectionSelector)).find((section) => {
    const rect = section.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  })
}

// Measure before React inserts shelves or removes a focused Retry. A layout effect runs too late.
export class HomePosition extends Component<Props, unknown, Position | undefined> {
  private readonly root = createRef<HTMLDivElement>()

  getSnapshotBeforeUpdate() {
    const root = this.root.current
    if (!root) return
    const active = root.ownerDocument.activeElement
    const anchor = readingAnchor(root, active)
    const retry =
      active instanceof HTMLElement && root.contains(active) && active.matches('button[aria-busy]')
        ? active
        : undefined
    const order = Number(retry?.closest<HTMLElement>(sectionSelector)?.dataset.homeOrder ?? -1)
    return { anchor, top: anchor?.getBoundingClientRect().top ?? 0, retry, order }
  }

  componentDidUpdate(_props: Props, _state: unknown, position?: Position) {
    const root = this.root.current
    if (!root || !position) return
    const { anchor, retry, top, order } = position
    const main = root.closest('main')
    if (main && anchor?.isConnected) main.scrollTop += anchor.getBoundingClientRect().top - top
    if (retry && !retry.isConnected && root.ownerDocument.activeElement === root.ownerDocument.body)
      focusAfterRetry(root, order)
  }

  render() {
    return <div ref={this.root}>{this.props.children}</div>
  }
}
