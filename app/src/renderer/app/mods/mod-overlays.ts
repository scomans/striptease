// Overlays of the mod list (PLAN 4.10): "jump to mod" (Ctrl+G), separator layout
// import, and the hover card.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, type ElementRef, afterNextRender, inject, input, signal, viewChild } from '@angular/core';

import type { LayoutProposal, ModHover, ModRow } from '../../../shared/backend-api';
import { Backend } from '../shell/services';

export function separatorTitle(name: string): string {
  return name.replace(/_separator$/, '');
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}

/** Ctrl+G: type a name or a priority, Enter jumps there. Closes with the mod's index. */
@Component({
  selector: 'st-jump-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog jump" role="dialog" aria-label="Jump to mod">
      <input
        #field
        class="st-input"
        placeholder="Mod name or priority"
        [value]="query()"
        (input)="search($any($event.target).value)"
        (keydown)="key($event)"
      />
      <ul role="listbox">
        @for (r of results(); track r.index; let k = $index) {
          <li role="option" [class.active]="k === active()" [attr.aria-selected]="k === active()" (mousedown)="ref.close(r.index)">
            <span class="prio muted">{{ r.priority }}</span>
            @if (r.separator) {
              <span class="sep">{{ title(r.name) }}</span>
            } @else {
              <span [class.disabled]="r.state === 'Disabled'">{{ r.name }}</span>
            }
          </li>
        } @empty {
          @if (query()) {
            <li class="muted">No match</li>
          }
        }
      </ul>
    </div>
  `,
  styles: `
    .jump {
      width: min(560px, 90vw);
      gap: var(--st-space-2);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 50vh;
      overflow: auto;
    }
    li {
      display: flex;
      gap: var(--st-space-2);
      padding: 2px var(--st-space-2);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    li.active {
      background: var(--st-color-selection);
    }
    .prio {
      width: 4em;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .sep {
      font-weight: 600;
      color: var(--st-color-separator-fg);
    }
    .disabled {
      color: var(--st-color-fg-disabled);
    }
  `,
})
export class JumpDialog {
  readonly ref = inject<DialogRef<number>>(DialogRef);
  private readonly data = inject<{ handle: number }>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  readonly query = signal('');
  readonly results = signal<ModRow[]>([]);
  readonly active = signal(0);
  private seq = 0;

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
  }

  title = separatorTitle;

  async search(q: string) {
    this.query.set(q);
    const seq = ++this.seq;
    const rows = q.trim() ? await (await this.backend.ready).jumpCandidates(this.data.handle, q.trim(), 30) : [];
    if (seq !== this.seq) return;
    this.results.set(rows);
    this.active.set(0);
  }

  key(e: KeyboardEvent) {
    const n = this.results().length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.active.update((a) => (n ? (a + 1) % n : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.active.update((a) => (n ? (a - 1 + n) % n : 0));
    } else if (e.key === 'Enter') {
      const r = this.results()[this.active()];
      if (r) this.ref.close(r.index);
    }
  }
}

/** Where "Move to…" puts the selection: before full-list index `target`, or into a block. */
export interface MoveTarget {
  target: number;
  into?: number;
}

interface MoveOption {
  key: string;
  label: string;
  hint: string;
  result: MoveTarget;
}

/** "Move to…": a separator or group (into its block), a priority, or the end of the list. */
@Component({
  selector: 'st-move-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog jump" role="dialog" aria-label="Move to">
      <h1>Move {{ data.label }} to…</h1>
      <input
        #field
        class="st-input"
        placeholder="Separator, group or priority number"
        [value]="query()"
        (input)="search($any($event.target).value)"
        (keydown)="key($event)"
      />
      <ul role="listbox">
        @for (o of options(); track o.key; let k = $index) {
          <li role="option" [class.active]="k === active()" [attr.aria-selected]="k === active()" (mousedown)="ref.close(o.result)">
            <span>{{ o.label }}</span>
            <span class="muted">{{ o.hint }}</span>
          </li>
        } @empty {
          <li class="muted">No match</li>
        }
      </ul>
    </div>
  `,
  styles: `
    .jump {
      width: min(560px, 90vw);
      gap: var(--st-space-2);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 50vh;
      overflow: auto;
    }
    li {
      display: flex;
      justify-content: space-between;
      gap: var(--st-space-2);
      padding: 2px var(--st-space-2);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    li.active {
      background: var(--st-color-selection);
    }
  `,
})
export class MoveDialog {
  readonly ref = inject<DialogRef<MoveTarget>>(DialogRef);
  readonly data = inject<{ handle: number; label: string; modCount: number; exclude: number[] }>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  readonly query = signal('');
  readonly options = signal<MoveOption[]>([]);
  readonly active = signal(0);
  private seq = 0;

  constructor() {
    afterNextRender(() => this.field().nativeElement.focus());
    void this.search('');
  }

  async search(q: string) {
    this.query.set(q);
    const seq = ++this.seq;
    const text = q.trim();
    const client = await this.backend.ready;
    const out: MoveOption[] = [];
    if (/^\d+$/.test(text)) {
      const hit = (await client.jumpCandidates(this.data.handle, text, 1))[0];
      if (hit && hit.priority === Number(text)) {
        const name = hit.separator ? separatorTitle(hit.name) : hit.name;
        out.push({ key: `p${hit.index}`, label: `Priority ${hit.priority}`, hint: `before ${name}`, result: { target: hit.index } });
      }
    }
    if (!text || 'end'.startsWith(text.toLowerCase()) || 'highest'.startsWith(text.toLowerCase())) {
      out.push({ key: 'end', label: 'End of the list', hint: 'highest priority, wins conflicts', result: { target: this.data.modCount } });
    }
    // Every separator name ends in "_separator": an empty query lists them all.
    const seps = (await client.jumpCandidates(this.data.handle, text && !/^\d+$/.test(text) ? text : '_separator', 500)).filter(
      (r) => r.separator && !this.data.exclude.includes(r.index),
    );
    seps.sort((a, b) => a.index - b.index);
    for (const r of seps) {
      out.push({
        key: `s${r.index}`,
        label: `${'  '.repeat(r.level)}${separatorTitle(r.name)}`,
        hint: r.group ? 'into group' : 'into separator',
        result: { target: r.index, into: r.index },
      });
    }
    if (seq !== this.seq) return;
    this.options.set(out);
    this.active.set(0);
  }

  key(e: KeyboardEvent) {
    const n = this.options().length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.active.update((a) => (n ? (a + 1) % n : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.active.update((a) => (n ? (a - 1 + n) % n : 0));
    } else if (e.key === 'Enter') {
      const o = this.options()[this.active()];
      if (o) this.ref.close(o.result);
    }
  }
}

/** Preview of separator layouts from other MO2 plugins; closes with `true` to apply. */
@Component({
  selector: 'st-layout-import-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog wide" role="dialog" aria-labelledby="li-title">
      <h1 id="li-title">Import separator layout</h1>
      <p class="muted">
        Nesting and collapsed state that other MO2 plugins stored for this profile. Applying writes them in the MO2 Improved format (the
        separators' meta.ini), which MO2 with MO2 Improved shows the same way.
      </p>
      @if (items().length) {
        <table>
          <thead>
            <tr>
              <th>Separator</th>
              <th>From</th>
              <th>Level</th>
              <th>Ends after</th>
            </tr>
          </thead>
          <tbody>
            @for (i of items(); track i.separator) {
              <tr>
                <td>{{ title(i.separator) }}</td>
                <td class="muted">{{ i.source }}</td>
                <td>
                  {{ i.depth }}
                  @if (i.depth !== i.currentDepth) {
                    <span class="muted">(now {{ i.currentDepth }})</span>
                  }
                </td>
                <td>{{ i.last ?? '—' }}</td>
              </tr>
            }
          </tbody>
        </table>
      } @else {
        <p>No layout from another plugin found in this profile.</p>
      }
      <div class="buttons">
        <button class="st-button ghost" (click)="ref.close(false)">Cancel</button>
        <button class="st-button primary" [disabled]="!items().length" (click)="ref.close(true)">Apply</button>
      </div>
    </div>
  `,
  styles: `
    .wide {
      width: min(760px, 92vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th {
      text-align: left;
      color: var(--st-color-fg-muted);
      font-weight: normal;
    }
    td {
      padding: 1px var(--st-space-1);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class LayoutImportDialog {
  readonly ref = inject<DialogRef<boolean>>(DialogRef);
  readonly items = signal<LayoutProposal[]>(inject<{ items: LayoutProposal[] }>(DIALOG_DATA).items);
  title = separatorTitle;
}

/** Hover card: size, textures by resolution, plugins, BSAs, conflicts. */
@Component({
  selector: 'st-mod-hover-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let h = data();
    <strong>{{ h.name }}</strong>
    @if (h.summary) {
      <p class="summary">{{ h.summary }}</p>
    }
    <div class="muted">
      {{ h.files.toLocaleString() }} files · {{ size(h.size) }}
      @if (h.version) {
        · v{{ h.version }}
      }
      @if (h.updateAvailable) {
        <span class="update">update</span>
      }
    </div>
    @if (h.textures.dds) {
      <div class="line">
        <span class="label">Textures</span>
        {{ h.textures.dds.toLocaleString() }} DDS
        @if (h.textures.k8) {
          <span class="st-badge">8K {{ h.textures.k8 }}</span>
        }
        @if (h.textures.k4) {
          <span class="st-badge">4K {{ h.textures.k4 }}</span>
        }
        @if (h.textures.k2) {
          <span class="st-badge">2K {{ h.textures.k2 }}</span>
        }
        @if (h.textures.k1) {
          <span class="st-badge">1K {{ h.textures.k1 }}</span>
        }
        @if (h.textures.sampled < h.textures.dds) {
          <span class="muted">(sampled {{ h.textures.sampled }})</span>
        }
      </div>
    }
    @if (h.plugins.length) {
      <div class="line">
        <span class="label">Plugins</span>
        @for (p of h.plugins; track p.name) {
          <span class="plugin"
            >{{ p.name }}
            @if (p.light) {
              <span class="st-badge">ESL</span>
            } @else if (p.master) {
              <span class="st-badge">ESM</span>
            }
          </span>
        }
      </div>
    }
    @if (h.bsas.length) {
      <div class="line">
        <span class="label">BSA</span>
        @for (b of h.bsas; track b.name) {
          <span class="plugin"
            >{{ b.name }} <span class="muted">{{ size(b.size) }}</span></span
          >
        }
      </div>
    }
    @if (h.winning || h.losing) {
      <div class="line">
        <span class="label">Conflicts</span>
        @if (h.winning) {
          <span class="win">wins {{ h.winning }} file(s) against {{ h.overwrites }} mod(s)</span>
        }
        @if (h.losing) {
          <span class="lose">loses {{ h.losing }} to {{ h.overwrittenBy }}</span>
        }
      </div>
    }
  `,
  styles: `
    :host {
      position: fixed;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      gap: 3px;
      width: 340px;
      padding: var(--st-space-2) var(--st-space-3);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius-large);
      background: var(--st-color-surface);
      box-shadow: 0 8px 28px rgb(0 0 0 / 0.4);
      font-size: var(--st-font-size-small);
      pointer-events: none;
    }
    strong {
      font-size: var(--st-font-size);
      overflow-wrap: anywhere;
    }
    .summary {
      margin: 0;
      overflow-wrap: anywhere;
    }
    .line {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .label {
      width: 64px;
      color: var(--st-color-fg-muted);
    }
    .plugin {
      overflow-wrap: anywhere;
    }
    .update {
      color: var(--st-color-update);
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
  `,
})
export class ModHoverCard {
  readonly data = input.required<ModHover>();
  size = formatSize;
}
