import { Link, Outlet, useMatchRoute, type LinkProps } from '@tanstack/react-router'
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
  sections,
  pageRef,
}: Readonly<{
  title: string
  sections: readonly SettingsSection[]
  /** Receives the page's region, which can take focus. */
  pageRef?: (page: HTMLElement | null) => void
}>) {
  const matchRoute = useMatchRoute()
  const current = sections.find((section) => matchRoute({ to: section.to, fuzzy: true }))
  return (
    <div className={`${styles.settings} ${styles.railLayout}`}>
      <nav className={styles.settingsRail} aria-label={title}>
        <div className={styles.railTitle}>{title}</div>
        {sections.map((section) => (
          <Link
            key={section.to}
            to={section.to}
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
        <Outlet />
      </section>
    </div>
  )
}
