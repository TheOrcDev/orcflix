import { useMemo } from 'react';
import { usePart, usePrimitive } from '@ui-sdk/react/primitive';
import logo from '../assets/orcflix-logo.svg';
import type { Section } from '../nav/sections';
import { useZone } from '../nav/focus-zones';
import { Icon } from './Icon';
import { sidebar } from './sidebar';

interface SidebarProps {
  sections: Section[];
  selected: string;
  onOpen: (id: string) => void;
  onExit: () => void;
}

export function Sidebar({ sections, selected, onOpen, onExit }: SidebarProps) {
  const handle = usePrimitive(sidebar, { value: selected, onOpen, onExit });
  const api = handle.api;
  useZone(
    'sidebar',
    useMemo(() => ({ focus: () => api.focusSelected() }), [api]),
  );

  return usePart(
    handle,
    'root',
    {},
    {
      className: 'sidebar',
      children: (
        <nav aria-label="Categories">
          <img className="sidebar-logo" src={logo} alt="OrcFlix" width={640} height={244} />
          <ul className="sidebar-list">
            {sections
              .filter((section) => section.group !== 'media')
              .map((section) => (
                <li key={section.id}>
                  <SidebarItem section={section} />
                </li>
              ))}
          </ul>
          {sections.some((section) => section.group === 'media') && (
            <>
              <p className="sidebar-heading" id="sidebar-media">
                Media
              </p>
              <ul className="sidebar-list" aria-labelledby="sidebar-media">
                {sections
                  .filter((section) => section.group === 'media')
                  .map((section) => (
                    <li key={section.id}>
                      <SidebarItem section={section} />
                    </li>
                  ))}
              </ul>
            </>
          )}
        </nav>
      ),
    },
    'aside',
  );
}

function SidebarItem({ section }: { section: Section }) {
  return usePart(
    sidebar,
    'item',
    { value: section.id },
    {
      className: 'sidebar-item',
      children: (
        <>
          <Icon name={section.icon} className="sidebar-icon" />
          <span className="sidebar-label">{section.label}</span>
        </>
      ),
    },
    'button',
  );
}
