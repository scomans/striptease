// Custom protocols:
//   striptease-app://bundle/<path>     the Angular renderer bundle (dist/renderer)
//   striptease-theme://<id>/<path>     theme files; user themes override bundled ones
//
// Both are "standard + secure" so ES modules, relative URLs and the CSP work as on https.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { net, protocol } from 'electron';

import type { ThemeInfo } from '../shared/app-api';

export const APP_SCHEME = 'striptease-app';
export const THEME_SCHEME = 'striptease-theme';

/** Must run before `app.whenReady()`. */
export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
    { scheme: THEME_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

/** Resolves `rel` inside `root`, refusing paths that escape it. */
function inside(root: string, rel: string): string | null {
  const full = normalize(join(root, decodeURIComponent(rel)));
  return full === root || full.startsWith(root + sep) ? full : null;
}

function serveFile(file: string | null): Promise<Response> | Response {
  if (!file || !existsSync(file) || !statSync(file).isFile()) return new Response('not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString());
}

export class Themes {
  /** Searched in order: user themes first, then bundled ones. */
  constructor(private readonly dirs: string[]) {}

  private themeDir(id: string): string | null {
    if (!/^[\w.-]+$/.test(id)) return null;
    return this.dirs.map((d) => join(d, id)).find((d) => existsSync(join(d, 'theme.json'))) ?? null;
  }

  list(): ThemeInfo[] {
    const seen = new Map<string, ThemeInfo>();
    for (const dir of this.dirs) {
      if (!existsSync(dir)) continue;
      for (const id of readdirSync(dir)) {
        if (seen.has(id)) continue;
        try {
          const meta = JSON.parse(readFileSync(join(dir, id, 'theme.json'), 'utf8')) as Omit<ThemeInfo, 'id'>;
          seen.set(id, { ...meta, id });
        } catch {
          // Not a theme folder.
        }
      }
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  serve(url: URL): Promise<Response> | Response {
    const dir = this.themeDir(url.hostname);
    return serveFile(dir ? inside(dir, url.pathname) : null);
  }
}

export function handleProtocols(rendererDir: string, themes: Themes): void {
  protocol.handle(APP_SCHEME, (req) => {
    const url = new URL(req.url);
    const path = url.pathname === '/' ? '/index.html' : url.pathname;
    return serveFile(inside(rendererDir, path));
  });
  protocol.handle(THEME_SCHEME, (req) => themes.serve(new URL(req.url)));
}
