import type { Permission } from '@beacon/core';
import type { TranslationKey } from '../i18n/index.js';
import { availableSections, groupSections } from '../settings/registry.js';
import type { SettingsSection } from '../settings/section-definition.js';
import { PhoneIcon } from '../remote/remote-icons.js';
import { GridIcon, InfoIcon, KeyboardIcon } from '../ui/icons.js';
import type { IconComponent } from '../ui/icons.js';
import { LinkIcon } from '../ui/m8-icons.js';
import { SlidersIcon } from '../ui/icons.js';
import type { PageId } from './pages.js';

export type MenuId = 'setup' | 'admin' | 'view' | 'help';

/** Things a menu item does other than open a Settings window section. */
export type MenuActionId = 'phoneRemote' | 'shortcuts' | 'apiDocs' | 'about';

export type MenuEntry =
  | { kind: 'section'; section: SettingsSection }
  | {
      kind: 'action';
      id: MenuActionId;
      labelKey: TranslationKey;
      icon: IconComponent;
      /** Shown on the right; the name of a key or a note, not a tooltip. */
      hintKey?: TranslationKey;
    }
  /** An item that goes to a workspace page instead of opening the Settings window. */
  | {
      kind: 'page';
      id: string;
      page: PageId;
      /** A panel to bring to the front on that page (opened there when its layout lacks it). */
      panel?: string;
      labelKey: TranslationKey;
      icon: IconComponent;
    }
  | { kind: 'theme' }
  | { kind: 'separator' };

export interface MenuSpec {
  id: MenuId;
  labelKey: TranslationKey;
  entries: MenuEntry[];
}

export interface MenuContext {
  can: (permission: Permission | null) => boolean;
  /**
   * An administrator locked the layout of this user. The Setup and Admin menus are left out then:
   * a locked workspace never offered the settings screens (they were panels, and a locked layout
   * cannot add panels), so the menu bar must not hand them out.
   */
  layoutLocked: boolean;
}

/** Drop leading, trailing and doubled separators. */
function tidy(entries: MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === 'separator' && (out.length === 0 || out.at(-1)?.kind === 'separator')) {
      continue;
    }
    out.push(entry);
  }
  while (out.at(-1)?.kind === 'separator') out.pop();
  return out;
}

/**
 * The menu bar as data: which menus exist for this user and what is in them. Items are filtered
 * by the same permissions the panels were (a settings section carries its old panel's
 * permission), and a menu with nothing in it is not offered at all.
 */
export function buildMenus({ can, layoutLocked }: MenuContext): MenuSpec[] {
  const sections = layoutLocked ? [] : availableSections(can);
  const groups = new Map(groupSections(sections).map((group) => [group.id, group.sections]));
  const sectionEntries = (id: 'setup' | 'admin'): MenuEntry[] =>
    (groups.get(id) ?? []).map((section) => ({ kind: 'section' as const, section }));
  // Control Surfaces used to be a Settings section. They are managed on the Consoles page now:
  // the menu item stays where it was and goes there (a locked layout has no pages to go to).
  const setupEntries = sectionEntries('setup');
  const afterOutput = setupEntries.findIndex(
    (entry) => entry.kind === 'section' && entry.section.id === 'outputSettings',
  );
  // Art-Net Devices is a panel of the Patch page, next to the Library.
  if (!layoutLocked && can('output.configure')) {
    setupEntries.splice(afterOutput + 1, 0, {
      kind: 'page',
      id: 'artnetDevices',
      page: 'patch',
      panel: 'artnetDevices',
      labelKey: 'artnet.panelTitle',
      icon: GridIcon,
    });
  }
  if (!layoutLocked && can('surfaces.configure')) {
    const afterArtnet = Math.max(
      afterOutput,
      setupEntries.findIndex((entry) => entry.kind === 'page' && entry.id === 'artnetDevices'),
    );
    setupEntries.splice(afterArtnet + 1, 0, {
      kind: 'page',
      id: 'surfaces',
      page: 'consoles',
      labelKey: 'surfaces.panelTitle',
      icon: SlidersIcon,
    });
  }

  const menus: MenuSpec[] = [
    { id: 'setup', labelKey: 'menuBar.setup', entries: setupEntries },
    { id: 'admin', labelKey: 'menuBar.admin', entries: sectionEntries('admin') },
    {
      id: 'view',
      labelKey: 'menuBar.view',
      entries: [
        { kind: 'theme' },
        ...(can('program.edit')
          ? [
              { kind: 'separator' as const },
              {
                kind: 'action' as const,
                id: 'phoneRemote' as const,
                labelKey: 'remote.share.menu' as const,
                icon: PhoneIcon,
              },
            ]
          : []),
      ],
    },
    {
      id: 'help',
      labelKey: 'menuBar.help',
      entries: [
        {
          kind: 'action',
          id: 'shortcuts',
          labelKey: 'shortcuts.open',
          icon: KeyboardIcon,
        },
        {
          kind: 'action',
          id: 'apiDocs',
          labelKey: 'menuBar.apiDocs',
          icon: LinkIcon,
        },
        { kind: 'separator' },
        { kind: 'action', id: 'about', labelKey: 'menuBar.about', icon: InfoIcon },
      ],
    },
  ];
  return menus
    .map((menu) => ({ ...menu, entries: tidy(menu.entries) }))
    .filter((menu) => menu.entries.some((entry) => entry.kind !== 'separator'));
}
