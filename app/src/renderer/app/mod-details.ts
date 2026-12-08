// Details panel of the selected mod: notes, tags, findings, conflict partners, the
// conflicting files themselves (paged from the backend), and the recorded FOMOD choices.
import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';

import { type ConflictFilePage, type FomodRecordInfo, ModFlag, type ModDetails, type ModRow } from '../../shared/backend-api';
import { EndorseButton } from './endorse';
import { Backend } from './services';
import { Workspace } from './workspace';

type Kind = 'all' | 'winning' | 'losing';
const PAGE = 300;

@Component({
  selector: 'st-mod-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EndorseButton],
  template: `
    @let sel = row();
    <div class="details-head">
      <h2>{{ sel.name }}</h2>
      <span class="muted">{{ sel.files }} files · {{ sel.state }}</span>
      <nav class="tabs">
        <button class="tab" [class.active]="tab() === 'info'" (click)="tab.set('info')">Info</button>
        <button class="tab" [class.active]="tab() === 'files'" [disabled]="!sel.winning && !sel.losing" (click)="showFiles()">
          Conflicting files <span class="muted">{{ sel.winning + sel.losing }}</span>
        </button>
        <button class="tab" [class.active]="tab() === 'fomod'" [disabled]="!isFomod(sel)" (click)="showFomod()">FOMOD</button>
      </nav>
      <button
        class="st-button ghost st-claude"
        title="Opens the terminal: Claude Code explains what this mod does and how it fits into the list (/explain-mod)"
        (click)="ws.runInTerminal('/explain-mod ' + sel.name)"
      >
        Explain with Claude
      </button>
      <span class="st-spacer"></span>
      <button class="st-button ghost" (click)="closed.emit()">Close</button>
    </div>
    @if (tab() === 'files') {
      <div class="files-bar">
        <select class="st-select" [value]="kind()" (change)="setKind($any($event.target).value)">
          <option value="all">All ({{ sel.winning + sel.losing }})</option>
          <option value="winning">Wins ({{ sel.winning }})</option>
          <option value="losing">Loses ({{ sel.losing }})</option>
        </select>
        <input class="st-input" placeholder="Filter path" [value]="fileFilter()" (input)="setFileFilter($any($event.target).value)" />
        @if (files(); as f) {
          <span class="muted">{{ f.total }} files</span>
        }
      </div>
      <table class="files">
        <thead>
          <tr>
            <th></th>
            <th>Path</th>
            <th>Provided in game by</th>
            <th>Also in</th>
          </tr>
        </thead>
        <tbody>
          @for (f of fileRows(); track f.path) {
            <tr>
              <td>
                @if (f.wins) {
                  <span class="st-icon win" title="This mod wins" style="--icon: var(--st-icon-win)"></span>
                } @else {
                  <span class="st-icon lose" title="This mod loses" style="--icon: var(--st-icon-lose)"></span>
                }
              </td>
              <td class="mono">{{ f.path }}</td>
              <td>{{ f.winner }}</td>
              <td class="muted">{{ others(f.providers, f.winner) }}</td>
            </tr>
          }
        </tbody>
      </table>
      @if (files(); as f) {
        @if (fileRows().length < f.total) {
          <button class="st-button" (click)="moreFiles()">Show more ({{ f.total - fileRows().length }} left)</button>
        }
      }
    } @else if (tab() === 'fomod') {
      @if (fomod(); as f) {
        <div class="fomod-head">
          @if (f.record; as r) {
            <span>{{ sourceLabel(r.source) }}</span>
            @if (r.confidence !== null) {
              <span class="muted">· {{ pct(r.confidence) }} certain</span>
            }
            @if (f.recordedAt) {
              <span class="muted">· {{ date(f.recordedAt) }}</span>
            }
            @if (r.module) {
              <span class="muted">· {{ r.module }} {{ r.version }}</span>
            }
          } @else if (f.fomodPlus) {
            <span>Installed with FOMOD (MO2 FOMOD Plus, no choices kept)</span>
          }
          <span class="st-spacer"></span>
          <button class="st-button" [disabled]="!f.archiveExists" [title]="f.archive ?? ''" (click)="reconstruct.emit(sel.index)">
            Reconstruct
          </button>
          <button class="st-button" [disabled]="!f.archiveExists" [title]="f.archive ?? ''" (click)="reinstall.emit(sel.index)">
            Reinstall…
          </button>
        </div>
        @if (!f.archiveExists) {
          <p class="muted small">
            {{ f.archive ? 'The download ' + f.archive + ' is not in the downloads folder.' : 'The download is unknown.' }}
          </p>
        }
        @if (f.record; as r) {
          @if (r.steps.length) {
            <table class="choices">
              @for (st of r.steps; track $index) {
                @for (g of st.groups; track $index) {
                  <tr>
                    <td class="muted">{{ st.name }}</td>
                    <td>{{ g.name }}</td>
                    <td>{{ g.chosen.join(', ') || '—' }}</td>
                  </tr>
                }
              }
            </table>
          } @else {
            <p class="muted">No choices recorded.</p>
          }
          @if (r.uncertain.length) {
            <p class="muted small">Undecided (no visible effect): {{ r.uncertain.join('; ') }}</p>
          }
        }
      }
    } @else if (details(); as d) {
      <div class="grid3">
        <div>
          <h3>Notes</h3>
          <textarea class="st-input notes" rows="4" [value]="d.notes" (change)="saveNotes(d, $any($event.target).value)"></textarea>
          <h3>Tags</h3>
          <input
            class="st-input tags"
            placeholder="comma separated"
            [value]="d.tags.join(', ')"
            (change)="saveTags(d, $any($event.target).value)"
          />
          @if (d.meta.hasMo2Notes) {
            <p class="muted small">MO2 has notes for this mod as well (meta.ini).</p>
          }
          @if (d.meta.installationFile) {
            <p class="muted small">Installed from {{ d.meta.installationFile }}</p>
          }
          @if (d.meta.nexusId) {
            <p><st-endorse [modId]="d.meta.nexusId" [name]="d.name" /></p>
          }
        </div>
        <div>
          @if (d.findings; as f) {
            <h3>Findings</h3>
            <ul>
              @for (dll of f.dlls; track dll.file) {
                <li [class.bad]="isBroken(dll.state)">
                  SKSE {{ dll.name }}: {{ dll.state }}
                  @if (dll.reason; as why) {
                    <div class="why">{{ why }}</div>
                  }
                </li>
              }
              @for (p of f.plugins; track p.index) {
                @for (m of p.missingMasters; track m) {
                  <li class="bad">{{ p.name }}: master {{ m }} missing</li>
                }
                @for (m of p.lateMasters; track m) {
                  <li class="bad">{{ p.name }}: master {{ m }} loads later</li>
                }
                @if (p.error) {
                  <li class="bad">{{ p.name }}: {{ p.error }}</li>
                }
                @if (p.loot; as l) {
                  @for (msg of l.messages; track $index) {
                    <li [class.bad]="msg.severity === 'Error'" [class.warn]="msg.severity === 'Warn'">{{ p.name }}: {{ msg.text }}</li>
                  }
                  @if (l.dirty.length) {
                    <li class="warn">{{ p.name }}: dirty, clean with {{ l.dirty[0]?.utility }}</li>
                  }
                }
              } @empty {
                @if (!f.dlls.length) {
                  <li class="muted">No plugins or SKSE plugins.</li>
                }
              }
            </ul>
            <h3>Requires ({{ f.requires.length }})</h3>
            <p class="small">{{ f.requires.join(', ') || '—' }}</p>
            <h3>Required by ({{ f.requiredBy.length }})</h3>
            <p class="small">{{ f.requiredBy.join(', ') || '—' }}</p>
          } @else {
            <p class="muted">Findings appear after the analysis.</p>
          }
        </div>
        <div>
          <h3>Overwrites ({{ d.overwrites.length }})</h3>
          <ul>
            @for (p of d.overwrites; track p.name) {
              <li>
                <span class="st-icon win" style="--icon: var(--st-icon-win)"></span>{{ p.name }}
                <span class="muted">{{ p.files }}</span>
              </li>
            } @empty {
              <li class="muted">nothing</li>
            }
          </ul>
          <h3>Overwritten by ({{ d.overwrittenBy.length }})</h3>
          <ul>
            @for (p of d.overwrittenBy; track p.name) {
              <li>
                <span class="st-icon lose" style="--icon: var(--st-icon-lose)"></span>{{ p.name }}
                <span class="muted">{{ p.files }}</span>
              </li>
            } @empty {
              <li class="muted">nothing</li>
            }
          </ul>
        </div>
      </div>
    }
  `,
  styles: `
    :host {
      display: block;
      overflow: auto;
      border-top: 1px solid var(--st-color-border);
      background: var(--st-color-surface);
      padding: var(--st-space-2) var(--st-space-3);
    }
    .details-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    h2 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .tabs {
      display: flex;
      gap: 2px;
      margin-left: var(--st-space-3);
    }
    .fomod-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      margin: var(--st-space-2) 0;
    }
    .choices td {
      padding: 1px var(--st-space-3) 1px 0;
      vertical-align: top;
    }
    .tab {
      height: 26px;
      padding: 0 var(--st-space-2);
      border: none;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--st-color-fg-muted);
      font: inherit;
      cursor: pointer;
    }
    .tab.active {
      border-bottom-color: var(--st-color-accent);
      color: var(--st-color-fg);
    }
    .tab:disabled {
      cursor: default;
      color: var(--st-color-fg-disabled);
    }
    .grid3 {
      display: grid;
      grid-template-columns: 1fr 1.4fr 1fr;
      gap: var(--st-space-3);
    }
    .notes,
    .tags {
      width: 100%;
    }
    .notes {
      height: auto;
      padding: var(--st-space-1) var(--st-space-2);
      resize: vertical;
    }
    .files-bar {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      margin: var(--st-space-2) 0;
    }
    .files-bar .st-input {
      width: 280px;
    }
    table.files {
      width: 100%;
      border-collapse: collapse;
      font-size: var(--st-font-size-small);
    }
    .files th {
      text-align: left;
      color: var(--st-color-fg-muted);
      font-weight: normal;
    }
    .files td {
      padding: 1px var(--st-space-1);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 520px;
    }
    .win {
      color: var(--st-color-conflict-win);
    }
    .lose {
      color: var(--st-color-conflict-lose);
    }
    .why {
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .bad {
      color: var(--st-color-danger);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    p {
      margin: 2px 0;
    }
    h3 {
      margin: var(--st-space-2) 0 var(--st-space-1);
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
      text-transform: uppercase;
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    li {
      display: flex;
      align-items: center;
      gap: var(--st-space-1);
      padding: 1px 0;
    }
  `,
})
export class ModDetailsPanel {
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);

  readonly handle = input.required<number>();
  readonly row = input.required<ModRow>();
  /** Increases when the list changed (reload the details). */
  readonly version = input(0);
  readonly closed = output<void>();
  /** Notes or tags changed: the list should re-apply its filter. */
  readonly annotated = output<number>();
  readonly reinstall = output<number>();
  readonly reconstruct = output<number>();

  readonly tab = signal<'info' | 'files' | 'fomod'>('info');
  readonly fomod = signal<FomodRecordInfo | null>(null);
  readonly details = signal<ModDetails | null>(null);
  readonly kind = signal<Kind>('all');
  readonly fileFilter = signal('');
  readonly files = signal<ConflictFilePage | null>(null);
  readonly fileRows = signal<ConflictFilePage['files']>([]);
  private filterTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      const index = this.row().index;
      const handle = this.handle();
      this.version();
      untracked(() => {
        void this.loadDetails(handle, index);
        if (this.tab() === 'files') void this.loadFiles(true);
        if (this.tab() === 'fomod') {
          if (this.row().flags & ModFlag.Fomod) void this.loadFomod();
          else this.tab.set('info');
        }
      });
    });
  }

  private async loadDetails(handle: number, index: number) {
    const client = await this.backend.ready;
    try {
      const d = await client.modDetails(handle, index);
      if (this.row().index === index) this.details.set(d);
    } catch {
      this.details.set(null);
    }
  }

  isFomod(row: ModRow): boolean {
    return (row.flags & ModFlag.Fomod) !== 0;
  }

  showFomod() {
    this.tab.set('fomod');
    void this.loadFomod();
  }

  private async loadFomod() {
    const index = this.row().index;
    const f = await (await this.backend.ready).fomodRecord(this.handle(), index);
    if (this.row().index === index) this.fomod.set(f);
  }

  sourceLabel(s: string): string {
    return (
      {
        installer: 'Recorded at installation',
        reconstructed: 'Reconstructed from the download',
        fomodPlus: 'Taken over from FOMOD Plus',
        mo2Improved: 'Taken over from MO2 Improved',
        rememberChoices: 'Taken over from Remember Installation Choices',
        manual: 'Marked as FOMOD install by hand',
      }[s] ?? s
    );
  }

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }

  date(secs: number): string {
    return new Date(secs * 1000).toLocaleString();
  }

  showFiles() {
    this.tab.set('files');
    void this.loadFiles(true);
  }

  setKind(k: Kind) {
    this.kind.set(k);
    void this.loadFiles(true);
  }

  setFileFilter(text: string) {
    this.fileFilter.set(text);
    clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => void this.loadFiles(true), 150);
  }

  moreFiles() {
    void this.loadFiles(false);
  }

  private async loadFiles(fresh: boolean) {
    const client = await this.backend.ready;
    const index = this.row().index;
    const offset = fresh ? 0 : this.fileRows().length;
    const page = await client.modConflictFiles(this.handle(), index, this.kind(), this.fileFilter(), offset, PAGE);
    if (this.row().index !== index) return;
    this.files.set(page);
    this.fileRows.set(fresh ? page.files : [...this.fileRows(), ...page.files]);
  }

  others(providers: string[], winner: string): string {
    return providers.filter((p) => p !== winner && p !== this.row().name).join(', ');
  }

  isBroken(state: string): boolean {
    return state === 'Incompatible' || state === 'MissingAddressLibrary' || state === 'Error';
  }

  async saveNotes(d: ModDetails, notes: string) {
    await (await this.backend.ready).setModNotes(this.handle(), d.index, notes);
    this.annotated.emit(d.index);
  }

  async saveTags(d: ModDetails, text: string) {
    const tags = text
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await (await this.backend.ready).setModTags(this.handle(), d.index, tags);
    this.annotated.emit(d.index);
  }
}
