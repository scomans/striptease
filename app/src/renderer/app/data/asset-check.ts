// Asset check (PLAN Phase 9, Asset Detective): damaged meshes and textures, for the whole
// instance, one mod (Data page) or the files a crash log names (Logs page). The backend
// reads DDS headers and NIF structure only; it changes nothing.
import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';

import type { AssetScan } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

@Component({
  selector: 'st-asset-check',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="bar">
      @if (scope() === 'crash') {
        <span>Meshes and textures named in this crash log</span>
      } @else {
        <select class="st-select" [value]="which()" (change)="which.set($any($event.target).value)">
          <option value="all">Whole instance</option>
          @if (mod()) {
            <option value="mod">Only {{ mod() }}</option>
          }
        </select>
        <label class="check" title="Also read the meshes and textures inside mod archives (slower)">
          <input type="checkbox" [checked]="archives()" (change)="archives.set($any($event.target).checked)" /> Mod archives
        </label>
      }
      <button class="st-button" [disabled]="busy()" (click)="run()">{{ busy() ? 'Checking…' : 'Check' }}</button>
      @if (result(); as r) {
        <span class="muted">
          {{ r.checked.toLocaleString() }} checked · {{ r.errors }} broken · {{ r.warnings }} questionable
          {{ r.missing.length ? ' · ' + r.missing.length + ' missing' : '' }}
        </span>
      }
      <span class="st-spacer"></span>
      @if (closable()) {
        <button class="st-button ghost" (click)="closed.emit()">Close</button>
      }
    </div>
    @if (error()) {
      <p class="bad">{{ error() }}</p>
    }
    @if (result(); as r) {
      @if (!r.files.length && !r.missing.length) {
        <p class="muted">No damaged meshes or textures found.</p>
      }
      <div class="rows">
        @for (f of r.files; track f.path + f.source) {
          <div class="row" [class.error]="isError(f)">
            @if (linkable()) {
              <button class="link mono" title="Show in the Data tab" (click)="openPath.emit(f.path)">{{ f.path }}</button>
            } @else {
              <span class="mono">{{ f.path }}</span>
            }
            <span class="muted">{{ f.mod ?? f.source }}{{ f.mod && f.source !== f.mod ? ' (' + f.source + ')' : '' }}</span>
            @for (i of f.issues; track i.message) {
              <span class="issue" [class.bad]="i.severity === 'error'">{{ i.message }}</span>
            }
          </div>
        }
        @for (m of r.missing; track m) {
          <div class="row error">
            <span class="mono">{{ m }}</span>
            <span class="issue bad">not in the load order (missing file)</span>
          </div>
        }
        @if (r.truncated) {
          <p class="muted">Only the first 2000 files are listed.</p>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      flex-wrap: wrap;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .rows {
      margin-top: var(--st-space-1);
      max-height: 40vh;
      overflow: auto;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 2px var(--st-space-2);
      padding: 2px 0 2px var(--st-space-2);
      border-left: 3px solid var(--st-color-warning);
      margin-bottom: 2px;
    }
    .row.error {
      border-left-color: var(--st-color-danger);
    }
    .issue {
      font-size: var(--st-font-size-small);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .link {
      all: unset;
      cursor: pointer;
      text-decoration: underline;
    }
  `,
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
