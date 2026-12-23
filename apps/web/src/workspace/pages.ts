import type { Permission, Role } from '@beacon/core';
import type { TranslationKey } from '../i18n/index.js';
import { CubeIcon, LayoutIcon, LockIcon, SlidersIcon } from '../ui/icons.js';
import type { IconComponent } from '../ui/icons.js';
import { PlanIcon } from '../panels/plan/icons.js';
import { TableIcon } from '../ui/rig-icons.js';
import { PAGE_LAYOUTS } from './default-layouts.js';
import type { LayoutSpec } from './default-layouts.js';

/**
 * The top-level pages of the workspace (SPEC §10.1). Each page is its own dockview workspace
 * with its own saved layout. The ids double as the URL slugs (`#/2d`).
 */
export const PAGE_IDS = ['patch', '2d', '3d', 'consoles', 'custom', 'compliance'] as const;
export type PageId = (typeof PAGE_IDS)[number];

export function isPageId(value: unknown): value is PageId {
  return typeof value === 'string' && (PAGE_IDS as readonly string[]).includes(value);
}

export type PageShortcutAction = 'pagePatch' | 'page2d' | 'page3d' | 'pageConsoles' | 'pageCustom';

export interface PageDefinition {
  id: PageId;
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  icon: IconComponent;
  /**
   * The panel that is the point of the page. It cannot be closed (see `ensureMainPanel`), and a
   * user who may not use it does not see the page. `null`: a free-form page (Custom).
   */
  mainPanel: string | null;
  /** The shortcut action that opens the page. `null`: a page that opens from a menu only. */
  shortcut: PageShortcutAction | null;
  /**
   * The Cuelists panel, while it is the only panel of its group, is drawn without the dockview
   * tab header, so the panel's own LIVE and cuelist tabs are the tabs of that area (2D and 3D).
   */
  bareCuelists: boolean;
  /** The built-in layout (Custom uses the role layouts instead, see `layoutForPage`). */
  spec: LayoutSpec;
}

export const PAGES: readonly PageDefinition[] = [
  {
    id: 'patch',
    titleKey: 'pages.patch.title',
    descriptionKey: 'pages.patch.description',
    icon: TableIcon,
    mainPanel: 'patch',
    shortcut: 'pagePatch',
    bareCuelists: false,
    spec: PAGE_LAYOUTS.patch,
  },
  {
    id: '2d',
    titleKey: 'pages.plan2d.title',
    descriptionKey: 'pages.plan2d.description',
    icon: PlanIcon,
    mainPanel: 'plan2d',
    shortcut: 'page2d',
    bareCuelists: true,
    spec: PAGE_LAYOUTS['2d'],
  },
  {
    id: '3d',
    titleKey: 'pages.visualizer3d.title',
    descriptionKey: 'pages.visualizer3d.description',
    icon: CubeIcon,
    mainPanel: 'visualizer3d',
    shortcut: 'page3d',
    bareCuelists: true,
    spec: PAGE_LAYOUTS['3d'],
  },
  {
    id: 'consoles',
    titleKey: 'pages.consoles.title',
    descriptionKey: 'pages.consoles.description',
    icon: SlidersIcon,
    mainPanel: 'surfaces',
    shortcut: 'pageConsoles',
    bareCuelists: false,
    spec: PAGE_LAYOUTS.consoles,
  },
  {
    id: 'custom',
    titleKey: 'pages.custom.title',
    descriptionKey: 'pages.custom.description',
    icon: LayoutIcon,
    mainPanel: null,
    shortcut: 'pageCustom',
    bareCuelists: false,
    spec: [],
  },
  {
    id: 'compliance',
    titleKey: 'pages.compliance.title',
    descriptionKey: 'pages.compliance.description',
    icon: LockIcon,
    mainPanel: 'compliance',
    shortcut: null,
    bareCuelists: false,
    spec: PAGE_LAYOUTS.compliance,
  },
];

/** The pages of the page switcher: all but those of a menu, unless one of them is on show. */
export function switcherPages(
  pages: readonly PageDefinition[],
  active: PageId | undefined,
): PageDefinition[] {
  return pages.filter((page) => page.shortcut !== null || page.id === active);
}

const BY_ID: ReadonlyMap<PageId, PageDefinition> = new Map(PAGES.map((page) => [page.id, page]));

export function getPage(id: PageId): PageDefinition {
  const page = BY_ID.get(id);
  if (!page) throw new Error(`Unknown page "${id}"`);
  return page;
}

/** The page a URL hash (`#/2d`) names, or `null`. */
export function pageFromHash(hash: string): PageId | null {
  const slug = hash.replace(/^#\/?/, '').split(/[/?]/)[0] ?? '';
  return isPageId(slug) ? slug : null;
}

export function hashForPage(id: PageId): string {
  return `#/${id}`;
}

type PanelLookup = (panelId: string) => { permission: Permission | null } | undefined;

/**
 * The pages this user sees. A page whose main panel the user may not use is hidden: Consoles
 * needs `surfaces.configure`; Patch, 2D and 3D need `show.view` (editing the patch is guarded
 * by the server and by the panel itself, so a viewer sees the Patch page read-only). A page
 * whose main panel is not registered at all is hidden too.
 */
export function visiblePages(
  can: (permission: Permission | null) => boolean,
  lookup: PanelLookup,
): PageDefinition[] {
  return PAGES.filter((page) => {
    if (!page.mainPanel) return true;
    const main = lookup(page.mainPanel);
    return main !== undefined && can(main.permission);
  });
}

/**
 * The page a user without any saved layout starts on. Operators start on Custom, which holds
 * their Service panel; the others start on the 2D page.
 */
export function defaultPageForRole(role: Role | null): PageId {
  return role === 'programmer' || role === 'admin' ? '2d' : 'custom';
}
