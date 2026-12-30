// One route per page of the opened profile. The overview (start page) is in the start
// bundle, the other pages load on first use.
import type { Route, Routes } from '@angular/router';

import { OverviewPage } from './instance/overview-page/overview-page';
import { PAGES, type Page, START_PAGE } from './shell/pages';

const PAGE_ROUTES: Record<Page, Pick<Route, 'component' | 'loadComponent'>> = {
  overview: { component: OverviewPage },
  mods: { loadComponent: () => import('./mods/mod-list-page/mod-list-page').then((m) => m.ModListPage) },
  plugins: { loadComponent: () => import('./plugins/plugins-page/plugins-page').then((m) => m.PluginsPage) },
  data: { loadComponent: () => import('./data/data-page/data-page').then((m) => m.DataPage) },
  archives: { loadComponent: () => import('./data/archives-page/archives-page').then((m) => m.ArchivesPage) },
  saves: { loadComponent: () => import('./data/saves-page/saves-page').then((m) => m.SavesPage) },
  skse: { loadComponent: () => import('./plugins/skse-page/skse-page').then((m) => m.SksePage) },
  world: { loadComponent: () => import('./plugins/world-page/world-page').then((m) => m.WorldPage) },
  logs: { loadComponent: () => import('./data/logs-page/logs-page').then((m) => m.LogsPage) },
  updates: { loadComponent: () => import('./mods/updates-page/updates-page').then((m) => m.UpdatesPage) },
  collections: { loadComponent: () => import('./collections/collections-page/collections-page').then((m) => m.CollectionsPage) },
  executables: { loadComponent: () => import('./tools/executables-page/executables-page').then((m) => m.ExecutablesPage) },
  tools: { loadComponent: () => import('./tools/tools-page/tools-page').then((m) => m.ToolsPage) },
  overwrite: { loadComponent: () => import('./instance/overwrite-page/overwrite-page').then((m) => m.OverwritePage) },
  changes: { loadComponent: () => import('./changes/changes-page/changes-page').then((m) => m.ChangesPage) },
};

export const routes: Routes = [...PAGES.map((p): Route => ({ path: p.id, ...PAGE_ROUTES[p.id] })), { path: '**', redirectTo: START_PAGE }];
