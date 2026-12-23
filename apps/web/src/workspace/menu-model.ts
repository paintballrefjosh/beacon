import type { Permission } from '@beacon/core';
import type { TranslationKey } from '../i18n/index.js';
import { availableSections, groupSections } from '../settings/registry.js';
import type { SettingsSection } from '../settings/section-definition.js';
import { PhoneIcon } from '../remote/remote-icons.js';
import {
  GridIcon,
  InfoIcon,
  KeyboardIcon,
  ListIcon,
  PlusIcon,
  PopoutIcon,
  ShowsIcon,
} from '../ui/icons.js';
import { PlayIcon } from '../ui/program-icons.js';
import type { IconComponent } from '../ui/icons.js';
import { ClockIcon, LinkIcon } from '../ui/m8-icons.js';
import { UploadIcon } from '../ui/rig-icons.js';
import { SlidersIcon } from '../ui/icons.js';
import type { PageId } from './pages.js';

export type MenuId = 'file' | 'setup' | 'admin' | 'view' | 'help';

/** Things a menu item does other than open a Settings window section. */
export type MenuActionId =
  | 'newShow'
  | 'openShow'
  | 'importShow'
  | 'importParts'
  | 'importVista'
  | 'save'
  | 'saveAs'
  | 'export'
  | 'newCuelist'
  | 'openCuelist'
  | 'phoneRemote'
  | 'setupGuide'
  | 'artnetDevices'
  | 'shortcuts'
  | 'apiDocs'
  | 'about';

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
  /** A show is open: Save, Save As, Export and the cuelist items need one. */
  showOpen?: boolean;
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

/** Every step of the setup guide is for someone who manages the whole installation. */
export function canSetUp(can: MenuContext['can']): boolean {
  return (
    can('show.manage') &&
    can('show.open') &&
    can('output.configure') &&
    can('system.settings') &&
    can('users.manage')
  );
}

/**
 * The menu bar as data: which menus exist for this user and what is in them. Items are filtered
 * by the same permissions the panels were (a settings section carries its old panel's
 * permission), and a menu with nothing in it is not offered at all.
 */
export function buildMenus({ can, layoutLocked, showOpen = true }: MenuContext): MenuSpec[] {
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
  // Art-Net Devices opens as a window over the page, with room for the list.
  if (!layoutLocked && can('output.configure')) {
    setupEntries.splice(afterOutput + 1, 0, {
      kind: 'action',
      id: 'artnetDevices',
      labelKey: 'artnet.panelTitle',
      icon: GridIcon,
    });
  }
  if (!layoutLocked && can('surfaces.configure')) {
    const afterArtnet = Math.max(
      afterOutput,
      setupEntries.findIndex((entry) => entry.kind === 'action' && entry.id === 'artnetDevices'),
    );
    setupEntries.splice(afterArtnet + 1, 0, {
      kind: 'page',
      id: 'surfaces',
      page: 'consoles',
      labelKey: 'surfaces.panelTitle',
      icon: SlidersIcon,
    });
  }

  const adminEntries = sectionEntries('admin');
  if (!layoutLocked && can('limits.manage')) {
    const limits = adminEntries.findIndex(
      (entry) => entry.kind === 'section' && entry.section.id === 'adminLimits',
    );
    adminEntries.splice(limits + 1, 0, {
      kind: 'page',
      id: 'compliance',
      page: 'compliance',
      labelKey: 'compliance.title',
      icon: ListIcon,
    });
  }

  const action = (
    id: MenuActionId,
    labelKey: TranslationKey,
    icon: IconComponent,
    allowed: boolean,
  ): MenuEntry[] => (allowed ? [{ kind: 'action', id, labelKey, icon }] : []);
  // File (SPEC §10.1): the show and its cuelists. Beacon saves every edit at once, so Save takes
  // a named snapshot and Save As copies the show under a new name.
  const fileEntries: MenuEntry[] = [
    ...action('newShow', 'fileMenu.newShow', PlusIcon, can('show.manage')),
    ...action('openShow', 'fileMenu.openShow', ShowsIcon, can('show.open')),
    ...action('importShow', 'fileMenu.importShow', UploadIcon, can('show.manage')),
    ...action('importVista', 'fileMenu.importVista', UploadIcon, can('show.manage')),
    ...action('importParts', 'fileMenu.importParts', UploadIcon, showOpen && can('program.edit')),
    { kind: 'separator' },
    ...action('save', 'fileMenu.save', ClockIcon, showOpen && can('program.edit')),
    ...action('saveAs', 'fileMenu.saveAs', ListIcon, showOpen && can('show.manage')),
    ...action('export', 'fileMenu.export', PopoutIcon, showOpen && can('show.manage')),
    { kind: 'separator' },
    ...action('newCuelist', 'fileMenu.newCuelist', PlusIcon, showOpen && can('program.edit')),
    ...action('openCuelist', 'fileMenu.openCuelist', PlayIcon, showOpen && !layoutLocked),
  ];

  const menus: MenuSpec[] = [
    { id: 'file', labelKey: 'menuBar.file', entries: fileEntries },
    { id: 'setup', labelKey: 'menuBar.setup', entries: setupEntries },
    { id: 'admin', labelKey: 'menuBar.admin', entries: adminEntries },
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
        ...(layoutLocked ? [] : action('setupGuide', 'setupGuide.open', PlayIcon, canSetUp(can))),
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
