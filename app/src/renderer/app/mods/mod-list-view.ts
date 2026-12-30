// What the mod list shows: filters, sorting and focus mode. The backend keeps them with
// the session, while the page is destroyed whenever another tab opens; so they live here
// and start over when another session (instance or profile) is opened.
import { Injectable, type WritableSignal, computed, inject, linkedSignal } from '@angular/core';

import type { ModSortKey } from '../../../shared/backend-api';
import { Workspace } from '../shell/workspace';

@Injectable({ providedIn: 'root' })
export class ModListView {
  private readonly ws = inject(Workspace);
  /** Edits replace the session object but keep its handle. */
  private readonly handle = computed(() => this.ws.session()?.handle);

  readonly filter = this.perSession('');
  /** Quick filters (`ModFlag` mask). */
  readonly flags = this.perSession(0);
  readonly category = this.perSession<number | null>(null);
  readonly sort = this.perSession<{ key: ModSortKey; desc: boolean }>({ key: 'priority', desc: false });
  /** Number of mods in focus mode (0: off). */
  readonly focusCount = this.perSession(0);

  private perSession<T>(initial: T): WritableSignal<T> {
    return linkedSignal<number | undefined, T>({ source: this.handle, computation: () => initial });
  }
}
