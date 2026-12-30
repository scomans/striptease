// The pages of the opened profile and the navigation between them. The router's URL
// (`#/mods?showMod=…`) is the one source of the shown page: back and forward work, and
// a page that sends the user elsewhere hands over what to show as query parameters,
// which the target page reads as inputs (see `routes.ts`).
import { Location } from '@angular/common';
import { Injectable, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, PRIMARY_OUTLET, Router } from '@angular/router';
import { filter, map } from 'rxjs';

export type Page =
  | 'overview'
  | 'mods'
  | 'plugins'
  | 'data'
  | 'archives'
  | 'saves'
  | 'skse'
  | 'world'
  | 'logs'
  | 'updates'
  | 'collections'
  | 'executables'
  | 'tools'
  | 'overwrite'
  | 'changes';

/** Header tabs in their order. */
export const PAGES: { id: Page; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'mods', label: 'Mods' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'data', label: 'Data' },
  { id: 'archives', label: 'Archives' },
  { id: 'saves', label: 'Saves' },
  { id: 'skse', label: 'SKSE' },
  { id: 'world', label: 'World' },
  { id: 'logs', label: 'Logs' },
  { id: 'updates', label: 'Updates' },
  { id: 'collections', label: 'Collections' },
  { id: 'executables', label: 'Run' },
  { id: 'tools', label: 'Tools' },
  { id: 'overwrite', label: 'Overwrite' },
  { id: 'changes', label: 'Changes' },
];

export const START_PAGE: Page = 'overview';

@Injectable({ providedIn: 'root' })
export class Pages {
  private readonly router = inject(Router);
  private readonly location = inject(Location);

  /** The shown page. */
  readonly current = toSignal(
    this.router.events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => this.pageOf(this.router.url)),
    ),
    { initialValue: START_PAGE },
  );

  /** Shows a page. `replace` leaves no history entry (opening a profile). */
  go(page: Page, replace = false): Promise<boolean> {
    return this.router.navigate(['/', page], { replaceUrl: replace });
  }

  /** The mod list filtered to the mods with the flags (`ModFlag` mask). */
  showMods(flags: number): void {
    void this.router.navigate(['/mods'], { queryParams: { showFlags: flags } });
  }

  /** The mod list with the named mod scrolled into view and selected. */
  showMod(name: string): void {
    void this.router.navigate(['/mods'], { queryParams: { showMod: name } });
  }

  /** The plugin list with the named plugins scrolled into view and selected. */
  showPlugins(names: string[]): void {
    void this.router.navigate(['/plugins'], { queryParams: { showPlugins: names } });
  }

  back(): void {
    this.location.back();
  }

  forward(): void {
    this.location.forward();
  }

  private pageOf(url: string): Page {
    const path = this.router.parseUrl(url).root.children[PRIMARY_OUTLET]?.segments[0]?.path;
    return PAGES.find((p) => p.id === path)?.id ?? START_PAGE;
  }
}
