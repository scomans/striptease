// Asset check (PLAN Phase 9, Asset Detective): damaged meshes and textures, for the whole
// instance, one mod (Data page) or the files a crash log names (Logs page). The backend
// reads DDS headers and NIF structure only; it changes nothing.
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import type { AssetScan } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

@Component({
  selector: 'st-asset-check',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './asset-check.html',
  styleUrl: './asset-check.css',
})
export class AssetCheck {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  /** `all` (choice of whole instance or `mod`) or `crash` (`target` = log name). */
  readonly scope = input<'all' | 'crash'>('all');
  readonly target = input<string | null>(null);
  /** A mod offered as narrower scope (the Data page's "provided by" filter). */
  readonly mod = input<string | null>(null);
  readonly closable = input(false);
  /** Paths are links (`openPath`). */
  readonly linkable = input(true);
  readonly openPath = output<string>();
  readonly closed = output<void>();
  readonly which = signal<'all' | 'mod'>('all');
  readonly archives = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly result = signal<AssetScan | null>(null);
  readonly effectiveScope = computed(() => (this.scope() === 'crash' ? 'crash' : this.mod() ? this.which() : 'all'));

  isError(f: AssetScan['files'][number]): boolean {
    return f.issues.some((i) => i.severity === 'error');
  }

  async run() {
    const s = this.ws.session();
    if (!s) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const scope = this.effectiveScope();
      const target = scope === 'crash' ? this.target() : scope === 'mod' ? this.mod() : null;
      this.result.set(await (await this.backend.ready).assetScan(s.handle, scope, target, this.archives()));
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }
}
