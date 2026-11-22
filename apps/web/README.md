# Beacon web app

The browser UI for Beacon (Vite, React 19, dockview panels, TanStack Query). It talks to the
server through `@beacon/client` only.

```sh
pnpm --filter @beacon/web dev      # Vite dev server
pnpm --filter @beacon/web test     # Vitest
pnpm build && pnpm --filter @beacon/web e2e   # Playwright (needs a Chromium)
```

## Service panel and the layout lock

Operators land on a layout that holds only the **Service** panel: big GO and Back, the
current, next and surrounding cues, fade progress, the cuelist master, Grand Master,
Blackout, Restore House Look, Release All and Show Lock. It has no editing controls, and works
at 1024x768 and on a portrait tablet in every theme.

- Restore House Look is a 1 second press-and-hold. Set the server setting
  `playback.confirmRestoreHouse` to switch it to tap plus confirm dialog.
- Release All asks first unless `playback.confirmReleaseAll` is off.
- When the server connection is lost the panel shows a banner and GO is disabled with the
  reason next to it.
- When the signed-in user has `layoutLocked` set (a missing flag means unlocked) the layout
  cannot be changed: no Add panel or Layout menus, no tab close, float or pop-out buttons, and
  the layout is not saved back.

## Menu bar and Settings window

Screens people rarely need, and never next to other panels, are not dockable panels. They are
sections of the **Settings window**, opened from the **Setup** and **Admin** menus of the menu bar
(`src/workspace/menu-bar.tsx`; what each role sees is `menu-model.ts`). To add a section, export a
`defineSection({...})` value from the screen's file (`src/settings/section-definition.ts`) and list it
in `src/settings/registry.ts`; the menus, the sidebar and permission filtering follow. A section
renders its component without props. A screen with edits that are not saved calls
`useReportUnsaved(dirty)` (`src/settings/unsaved.tsx`) so the window asks before switching or closing.
Open the window from code with `useOpenSettings()` (or `useOpenPanel()` with the old panel id).

A saved layout that still names one of these screens as a panel loses it on load
(`dropMovedPanels` in `src/workspace/layout-manager.ts`). A layout with a locked flag
(`layoutLocked`) gets no Setup or Admin menu.

## Adding a language

All user-visible text goes through i18next. Never write a literal string in JSX (the
`test/i18n-scan.test.ts` test fails the build if you do); add a key to `src/i18n/en.json` and
use `const { t } = useTranslation()`.

1. Copy `src/i18n/en.json` to `src/i18n/<code>.json` (for example `de.json`) and translate the
   values. Keep the keys and the `{{placeholders}}`; plural keys use i18next suffixes
   (`_one`, `_other`; add the forms your language needs).
2. Register it in `src/i18n/index.ts`: import the file, add it to `resources`, and add the
   code to `SHIPPED_LANGUAGES`.
3. That is all. The language shows up in the user menu's Language picker. It is chosen from
   the saved choice (`localStorage` key `beacon.language`), then the browser's language list
   (`en-GB` falls back to `en`), then English. Missing keys fall back to English.

Numbers, dates, durations and lists are formatted with `Intl` through the helpers in
`src/i18n/format.ts` (`formatNumber`, `formatFixed`, `formatPercent`, `formatSeconds`, `formatClock`,
`formatDateTime`, `formatTime`). Use them rather than `toFixed` or hand-built date strings, so
every locale gets its own separators and order.

### Pseudo-locale

Development builds (and tests) offer `en-XA` in the Language picker. It accents every letter,
pads each string by about 40 percent, and brackets it, so untranslated strings and layouts that
cannot take longer German or Finnish text are obvious. It is not shipped in production builds.

## Keyboard shortcuts

Shortcut actions are declared once in `src/state/shortcut-registry.ts` (id, label key, default
keys, and a safety class). Each user's changes are stored in `localStorage`
(`beacon.shortcuts.v1.<user id>`). Open Help, Keyboard shortcuts, to rebind: choose
Change, press the keys, and a conflicting action is named before the key moves. Reset restores
the defaults.

Safety rules that rebinding cannot change:

- Shortcuts never fire while typing, in a dialog, or when a focused button, slider or similar
  control uses the key itself.
- Release, Highlight and Blackout have no default key, so a stray press cannot darken or
  release the show.
- Keys the browser keeps (Ctrl+W, Ctrl+T and similar) are refused.

To add an action, add it to the registry, handle it in `src/state/shortcuts.tsx` (or the panel
that owns it), and add its label to `en.json`.

## Pop-out windows on several monitors

Pop-out placement lives in `src/workspace/popout-placement.ts`. Where the browser supports the
Window Management API (`getScreenDetails`, Chromium) the layout records which screen each
pop-out was on and restores it there, moving a window the browser opened on the wrong screen.
The browser asks permission once, after the user chooses "Remember monitors for pop-outs" in
the Layout menu; each panel group's pop-out menu also has "Pop out to screen...". If
permission is denied or the API is missing, pop-outs open where the browser puts them and the
layout still loads.
