import { Link, Outlet, useMatchRoute, type LinkProps } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import styles from '../styles/settings.module.css'
import { Icon, type IconName } from './Icon'

/** One page of a settings area: where it lives, and how the menu and the page region say it. */
export interface SettingsSection {
  to: NonNullable<LinkProps['to']>
  icon: IconName
  label: string
  region: string
}

/** A settings area: its menu of sections beside the page of the section that the route shows. */
export function SettingsLayout({
  title,
  subject,
  sections,
  search,
  pageRef,
  children = <Outlet />,
}: Readonly<{
  title: string
  /** What the settings are about, under the title of their menu. */
  subject?: ReactNode
  sections: readonly SettingsSection[]
  /** What the address of each section says beside the section itself. */
  search?: LinkProps['search']
  /** Receives the page's region, which can take focus. */
  pageRef?: (page: HTMLElement | null) => void
  /** What stands around the page of the section, or in its place while it can't be shown. */
  children?: ReactNode
}>) {
  const matchRoute = useMatchRoute()
  const current = sections.find((section) => matchRoute({ to: section.to, fuzzy: true }))
  return (
    <div className={`${styles.settings} ${styles.railLayout}`}>
      <nav className={styles.settingsRail} aria-label={title}>
        <div className={styles.railTitle}>{title}</div>
        {subject}
        {sections.map((section) => (
          <Link
            key={section.to}
            to={section.to}
            search={search}
            className={styles.section}
            aria-current={section === current ? 'page' : undefined}
          >
            <Icon name={section.icon} size={16} />
            <span className={styles.sectionName}>{section.label}</span>
          </Link>
        ))}
      </nav>
      <section
        ref={pageRef}
        tabIndex={pageRef ? -1 : undefined}
        className={styles.railContent}
        aria-label={current?.region}
      >
        {children}
      </section>
    </div>
  )
}
