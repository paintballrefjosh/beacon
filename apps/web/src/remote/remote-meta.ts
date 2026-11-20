function ensureMeta(doc: Document, name: string, content: string): HTMLMetaElement {
  let meta = doc.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = doc.createElement('meta');
    meta.name = name;
    doc.head.append(meta);
  }
  meta.content = content;
  return meta;
}

/**
 * Give the page its "installable app" feel when it is the remote: a web manifest (a static
 * file in `public/`), the mobile web-app meta tags, a theme colour that follows the theme, and
 * a flag on `<html>` the stylesheet keys on (safe areas, no overscroll). Only the remote does
 * this, so the desktop page stays what it was.
 */
export function installRemoteMeta(doc: Document = document): void {
  doc.documentElement.dataset['remote'] = 'true';
  if (!doc.head.querySelector('link[rel="manifest"]')) {
    const link = doc.createElement('link');
    link.rel = 'manifest';
    link.href = '/remote.webmanifest';
    doc.head.append(link);
  }
  ensureMeta(doc, 'apple-mobile-web-app-capable', 'yes');
  ensureMeta(doc, 'mobile-web-app-capable', 'yes');
  ensureMeta(doc, 'apple-mobile-web-app-status-bar-style', 'black-translucent');
  ensureMeta(doc, 'theme-color', '#0f1216');
}

/** Make the browser chrome match the app background (call after the theme changes). */
export function syncThemeColor(doc: Document = document): void {
  const color = getComputedStyle(doc.documentElement).getPropertyValue('--bg-surface').trim();
  if (color) ensureMeta(doc, 'theme-color', color);
}
