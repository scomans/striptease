// Mod information (PLAN Phase 8 "Mod-Info-Dialog"): notes, tags, categories, findings,
// conflict partners, all files (hide/unhide, preview), the conflicting files (paged from
// the backend), INI files (edit), images, the Nexus data and the recorded FOMOD choices.
// Shown as the details panel under the mod list, or large in its own dialog.
import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';

import {
  type CategoryRow,
  type ConflictFilePage,
  type FilePreview,
  type FomodRecordInfo,
  ModFlag,
  type ModDetails,
  type ModFile,
  type ModFilePage,
  type ModRow,
} from '../../../shared/backend-api';
import { EndorseButton } from '../downloads/endorse';
import { FilePreviewView } from '../data/file-preview';
import { formatSize } from './mod-overlays';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

type Kind = 'all' | 'winning' | 'losing';
export type DetailsTab = 'info' | 'files' | 'conflicts' | 'inis' | 'images' | 'nexus' | 'fomod';
const PAGE = 300;
const INI_EXTS = 'ini,json,toml,yaml,yml,xml,cfg,txt';
const IMAGE_EXTS = 'png,jpg,jpeg,gif,webp,bmp,dds';
const THUMBS = 60;

@Component({
  selector: 'st-mod-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EndorseButton, FilePreviewView],
  host: { '[class.large]': 'large()' },
  template: `
    @let sel = row();
    <div class="details-head">
      <h2>{{ sel.name }}</h2>
      <span class="muted">{{ sel.files }} files · {{ sel.state }}</span>
      <nav class="tabs">
        <button class="tab" [class.active]="tab() === 'info'" (click)="show('info')">Info</button>
        <button class="tab" [class.active]="tab() === 'files'" [disabled]="noFolder(sel)" (click)="show('files')">Files</button>
        <button class="tab" [class.active]="tab() === 'conflicts'" [disabled]="!sel.winning && !sel.losing" (click)="show('conflicts')">
          Conflicts <span class="muted">{{ sel.winning + sel.losing }}</span>
        </button>
        <button class="tab" [class.active]="tab() === 'inis'" [disabled]="noFolder(sel)" (click)="show('inis')">INIs</button>
        <button class="tab" [class.active]="tab() === 'images'" [disabled]="noFolder(sel)" (click)="show('images')">Images</button>
        <button class="tab" [class.active]="tab() === 'nexus'" [disabled]="noFolder(sel)" (click)="show('nexus')">Nexus</button>
        <button class="tab" [class.active]="tab() === 'fomod'" [disabled]="!isFomod(sel)" (click)="show('fomod')">FOMOD</button>
      </nav>
      <button
        class="st-button ghost st-ai"
        [title]="'Opens the terminal: ' + ws.agentName() + ' explains what this mod does and how it fits into the list'"
        (click)="ws.runInTerminal({ task: 'explain-mod', args: [sel.name] })"
      >
        Explain with {{ ws.agentName() }}
      </button>
      <span class="st-spacer"></span>
      @if (!large()) {
        <button class="st-button ghost" title="Show the mod information in a large window (Ctrl+I)" (click)="expand.emit()">Window</button>
      }
      <button class="st-button ghost" (click)="closed.emit()">Close</button>
    </div>
    @if (error()) {
      <div class="st-banner error">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (tab() === 'files') {
      <div class="files-bar">
        <input class="st-input" placeholder="Filter path" [value]="modFilter()" (input)="setModFilter($any($event.target).value)" />
        <label class="check">
          <input type="checkbox" [checked]="showHidden()" (change)="setShowHidden($any($event.target).checked)" /> Show hidden files
        </label>
        @if (modFiles(); as f) {
          <span class="muted">{{ f.total }} files{{ f.hidden ? ' · ' + f.hidden + ' hidden' : '' }}</span>
        }
        <span class="st-spacer"></span>
        <button class="st-button" [disabled]="readOnly() || !pickedVisible().length" (click)="hideFiles(true)">Hide</button>
        <button class="st-button" [disabled]="readOnly() || !pickedHidden().length" (click)="hideFiles(false)">Unhide</button>
      </div>
      <div class="split">
        <table class="files">
          <tbody>
            @for (f of modFileRows(); track f.path) {
              <tr [class.picked]="picked().has(f.path)" [class.hidden]="f.hidden" (click)="pickFile(f, $event)">
                <td class="state" [class]="'state ' + f.state" [title]="stateTitle(f)">{{ stateMark(f) }}</td>
                <td class="mono">{{ f.path }}</td>
                <td class="num muted">{{ size(f.size) }}</td>
              </tr>
            }
          </tbody>
        </table>
        @if (filePreview(); as p) {
          <div class="side">
            @defer {
              <st-file-preview [preview]="p" />
            }
          </div>
        }
      </div>
      @if (modFiles(); as f) {
        @if (modFileRows().length < f.total) {
          <button class="st-button" (click)="moreModFiles()">Show more ({{ f.total - modFileRows().length }} left)</button>
        }
      }
    } @else if (tab() === 'inis') {
      <div class="split">
        <ul class="ini-list">
          @for (f of iniFiles(); track f.path) {
            <li>
              <button class="link mono" [class.active]="ini()?.path === f.path" (click)="openIni(f)">{{ f.path }}</button>
            </li>
          } @empty {
            <li class="muted">No INI or text files.</li>
          }
        </ul>
        @if (ini(); as i) {
          <div class="ini-edit">
            <div class="files-bar">
              <strong class="mono">{{ i.path }}</strong>
              @if (i.dirty) {
                <span class="muted">changed</span>
              }
              <span class="st-spacer"></span>
              <button class="st-button" (click)="openIniExternal(i.path)">Open in editor</button>
              <button class="st-button primary" [disabled]="readOnly() || !i.dirty || i.truncated" (click)="saveIni()">Save</button>
            </div>
            @if (i.truncated) {
              <p class="muted small">The file is too large to edit here.</p>
            }
            <textarea class="st-input ini-text" spellcheck="false" [value]="i.text" (input)="editIni($any($event.target).value)"></textarea>
          </div>
        }
      </div>
    } @else if (tab() === 'images') {
      <div class="thumbs">
        @for (t of thumbs(); track t.path) {
          <button class="thumb" [title]="t.path" (click)="openImage(t.path)">
            @if (t.url) {
              <img [src]="t.url" [alt]="t.path" loading="lazy" />
            } @else {
              <span class="muted small">{{ t.path }}</span>
            }
          </button>
        } @empty {
          <p class="muted">No images in this mod.</p>
        }
      </div>
      @if (imageCount() > thumbs().length) {
        <p class="muted small">Showing {{ thumbs().length }} of {{ imageCount() }} images.</p>
      }
      @if (filePreview(); as p) {
        @defer {
          <st-file-preview [preview]="p" />
        }
      }
    } @else if (tab() === 'nexus') {
      @if (details(); as d) {
        <dl class="nexus">
          <dt>Mod id</dt>
          <dd>{{ d.meta.nexusId ?? '—' }}</dd>
          <dt>Installed version</dt>
          <dd>{{ d.meta.version || '—' }}</dd>
          <dt>Newest version</dt>
          <dd>{{ d.meta.newestVersion || '—' }}</dd>
          <dt>Download</dt>
          <dd class="mono">{{ d.meta.installationFile || '—' }}</dd>
          <dt>Source</dt>
          <dd>{{ d.meta.repository || '—' }}</dd>
          <dt>Endorsed</dt>
          <dd>{{ d.meta.endorsed === 1 ? 'yes' : d.meta.endorsed === -1 ? 'no (declined)' : '—' }}</dd>
          <dt>Web page</dt>
          <dd class="mono">{{ d.meta.url || nexusUrl(d) || '—' }}</dd>
        </dl>
        <label class="source-url"
          >Source page (for mods outside Nexus)
          <input
            class="st-input"
            placeholder="https://…"
            [disabled]="readOnly()"
            [value]="d.meta.url.startsWith('https://www.nexusmods.com/') ? '' : d.meta.url"
            (change)="saveSourceUrl(d, $any($event.target).value)"
          />
        </label>
        <p>
          @if (nexusUrl(d); as url) {
            <button class="st-button" (click)="openUrl(url)">Open the Nexus page</button>
          } @else if (d.meta.url) {
            <button class="st-button" (click)="openUrl(d.meta.url)">Open the source page</button>
          }
          @if (d.meta.nexusId) {
            <st-endorse [modId]="d.meta.nexusId" [name]="d.name" />
          }
        </p>
      }
    } @else if (tab() === 'conflicts') {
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
          <h3>
            Summary
            @if (d.summary?.by === 'ai') {
              <span class="st-ai small" title="Written by the AI CLI; edit it to make it yours">AI</span>
            }
          </h3>
          <textarea
            class="st-input notes"
            rows="2"
            maxlength="400"
            placeholder="What is this mod for?"
            [value]="d.summary?.text ?? ''"
            (change)="saveSummary(d, $any($event.target).value)"
          ></textarea>
          @if (d.summary && d.summary.forVersion !== d.meta.version) {
            <p class="muted small">Written for version {{ d.summary.forVersion || 'unknown' }}; the mod has been updated since.</p>
          }
          <h3>Notes</h3>
          <textarea class="st-input notes" rows="4" [value]="d.notes" (change)="saveNotes(d, $any($event.target).value)"></textarea>
          <h3>Tags</h3>
          <input
            class="st-input tags"
            placeholder="comma separated"
            [value]="d.tags.join(', ')"
            (change)="saveTags(d, $any($event.target).value)"
          />
          <h3>Categories</h3>
          <p class="small">
            {{ categoryNames(d) || '—' }}
            <button class="st-button ghost" [disabled]="readOnly()" (click)="editCategories.emit(d.index)">Edit…</button>
          </p>
          @if (d.meta.mo2Notes) {
            <h3>MO2 notes</h3>
            <p class="small mo2-notes">{{ d.meta.mo2Notes }}</p>
          }
          @if (d.meta.installationFile) {
            <p class="muted small">Installed from {{ d.meta.installationFile }}</p>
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
    :host(.large) {
      border-top: none;
      height: 100%;
    }
    :host(.large) .notes {
      min-height: 160px;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .split {
      display: flex;
      gap: var(--st-space-3);
      min-height: 0;
    }
    .split > .files,
    .split > .ini-list {
      flex: 1;
      min-width: 0;
    }
    .side,
    .ini-edit {
      flex: 1;
      min-width: 0;
    }
    .ini-list {
      max-width: 40%;
      overflow: auto;
    }
    .ini-edit {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
    }
    .ini-text {
      min-height: 280px;
      flex: 1;
      font-family: var(--st-font-mono, monospace);
      font-size: var(--st-font-size-small);
      white-space: pre;
    }
    .link {
      all: unset;
      cursor: pointer;
      padding: 1px 4px;
      border-radius: var(--st-radius);
    }
    .link:hover,
    .link.active {
      background: var(--st-color-row-hover);
    }
    tr.picked td {
      background: var(--st-color-selection);
    }
    tr.hidden td {
      color: var(--st-color-fg-disabled);
    }
    .state {
      width: 16px;
      text-align: center;
    }
    .state.win {
      color: var(--st-color-conflict-win);
    }
    .state.lose {
      color: var(--st-color-conflict-lose);
    }
    .num {
      text-align: right;
      white-space: nowrap;
    }
    .thumbs {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
      gap: var(--st-space-2);
      margin-bottom: var(--st-space-2);
    }
    .thumb {
      all: unset;
      display: grid;
      place-items: center;
      height: 120px;
      overflow: hidden;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      cursor: pointer;
      overflow-wrap: anywhere;
    }
    .thumb img {
      max-width: 100%;
      max-height: 100%;
    }
    .mo2-notes {
      white-space: pre-wrap;
    }
    .source-url {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-1);
      margin-top: var(--st-space-2);
    }
    .nexus {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--st-space-3);
    }
    .nexus dt {
      color: var(--st-color-fg-muted);
    }
    .nexus dd {
      margin: 0;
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
  /** Shown in its own dialog (more room, no "Window" button). */
  readonly large = input(false);
  readonly initialTab = input<DetailsTab>('info');
  readonly expand = output<void>();
  readonly editCategories = output<number>();

  private readonly trpc = inject(Trpc).client;
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly size = formatSize;
  readonly error = signal('');
  readonly categories = signal<CategoryRow[]>([]);
  readonly tab = signal<DetailsTab>('info');
  // Files tab.
  readonly modFilter = signal('');
  readonly showHidden = signal(false);
  readonly modFiles = signal<ModFilePage | null>(null);
  readonly modFileRows = signal<ModFile[]>([]);
  readonly picked = signal<ReadonlySet<string>>(new Set());
  readonly filePreview = signal<FilePreview | null>(null);
  readonly pickedVisible = computed(() => this.modFileRows().filter((f) => this.picked().has(f.path) && !f.hidden));
  readonly pickedHidden = computed(() => this.modFileRows().filter((f) => this.picked().has(f.path) && f.hidden));
  // INIs tab.
  readonly iniFiles = signal<ModFile[]>([]);
  readonly ini = signal<{ path: string; text: string; truncated: boolean; dirty: boolean } | null>(null);
  // Images tab.
  readonly thumbs = signal<{ path: string; url: string | null }[]>([]);
  readonly imageCount = signal(0);
  private modFilterTimer?: ReturnType<typeof setTimeout>;
  private previewSeq = 0;
  readonly fomod = signal<FomodRecordInfo | null>(null);
  readonly details = signal<ModDetails | null>(null);
  readonly kind = signal<Kind>('all');
  readonly fileFilter = signal('');
  readonly files = signal<ConflictFilePage | null>(null);
  readonly fileRows = signal<ConflictFilePage['files']>([]);
  private filterTimer?: ReturnType<typeof setTimeout>;

  private lastIndex = -1;

  constructor() {
    effect(() => {
      const t = this.initialTab();
      untracked(() => this.tab.set(t));
    });
    effect(() => {
      const index = this.row().index;
      const handle = this.handle();
      this.version();
      untracked(() => {
        if (index !== this.lastIndex) {
          this.lastIndex = index;
          this.picked.set(new Set());
          this.filePreview.set(null);
          this.ini.set(null);
        }
        void this.loadDetails(handle, index);
        void this.loadTab();
      });
    });
  }

  show(t: DetailsTab) {
    this.tab.set(t);
    this.filePreview.set(null);
    void this.loadTab();
  }

  private async loadTab() {
    const t = this.tab();
    const row = this.row();
    if (t === 'conflicts') void this.loadFiles(true);
    else if (t === 'fomod') {
      if (row.flags & ModFlag.Fomod) void this.loadFomod();
      else this.tab.set('info');
    } else if (this.noFolder(row) && t !== 'info' && t !== 'nexus') this.tab.set('info');
    else if (t === 'files') void this.loadModFiles(true);
    else if (t === 'inis') void this.loadInis();
    else if (t === 'images') void this.loadImages();
  }

  private async loadDetails(handle: number, index: number) {
    const client = await this.backend.ready;
    try {
      const d = await client.modDetails(handle, index);
      if (this.row().index === index) this.details.set(d);
      this.categories.set(await client.categoriesList(handle));
    } catch {
      this.details.set(null);
    }
  }

  categoryNames(d: ModDetails): string {
    const names = new Map(this.categories().map((c) => [c.id, c.name]));
    return d.meta.categories.map((id) => names.get(id) ?? `#${id}`).join(', ');
  }

  // ----- Files tab -----

  setModFilter(text: string) {
    this.modFilter.set(text);
    clearTimeout(this.modFilterTimer);
    this.modFilterTimer = setTimeout(() => void this.loadModFiles(true), 150);
  }

  setShowHidden(v: boolean) {
    this.showHidden.set(v);
    void this.loadModFiles(true);
  }

  moreModFiles() {
    void this.loadModFiles(false);
  }

  private async loadModFiles(fresh: boolean) {
    const index = this.row().index;
    const offset = fresh ? 0 : this.modFileRows().length;
    try {
      const page = await (await this.backend.ready).modFiles(this.handle(), index, this.modFilter(), '', this.showHidden(), offset, PAGE);
      if (this.row().index !== index) return;
      this.modFiles.set(page);
      this.modFileRows.set(fresh ? page.files : [...this.modFileRows(), ...page.files]);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  pickFile(f: ModFile, e: MouseEvent) {
    const next = new Set(e.ctrlKey || e.metaKey ? this.picked() : []);
    if (next.has(f.path) && (e.ctrlKey || e.metaKey)) next.delete(f.path);
    else next.add(f.path);
    this.picked.set(next);
    if (!e.ctrlKey && !e.metaKey) void this.previewFile(f.path, 1024);
  }

  private async previewFile(path: string, maxDim: number) {
    const seq = ++this.previewSeq;
    const index = this.row().index;
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), index, path, maxDim);
      if (seq === this.previewSeq) this.filePreview.set(p);
    } catch (e) {
      if (seq === this.previewSeq) this.filePreview.set(null);
      this.error.set((e as Error).message);
    }
  }

  async hideFiles(hidden: boolean) {
    const files = hidden ? this.pickedVisible() : this.pickedHidden();
    if (!files.length) return;
    const index = this.row().index;
    const r = await this.ws.edit(async () =>
      (await this.backend.ready).setFilesHidden(
        this.handle(),
        index,
        files.map((f) => f.path),
        hidden,
      ),
    );
    if (r) {
      this.picked.set(new Set());
      this.ws.afterEdit(r);
    }
  }

  stateMark(f: ModFile): string {
    return f.hidden ? '·' : f.state === 'win' ? '+' : f.state === 'lose' ? '−' : '';
  }

  stateTitle(f: ModFile): string {
    if (f.hidden) return 'Hidden from the game';
    if (f.state === 'win') return 'Wins against another mod';
    if (f.state === 'lose') return `Loses against ${f.winner ?? 'another mod'}`;
    return '';
  }

  // ----- INIs tab -----

  private async loadInis() {
    const index = this.row().index;
    try {
      const page = await (await this.backend.ready).modFiles(this.handle(), index, '', INI_EXTS, false, 0, 500);
      if (this.row().index === index) this.iniFiles.set(page.files);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async openIni(f: ModFile) {
    if (this.ini()?.dirty && !confirm('Discard the changes of ' + this.ini()?.path + '?')) return;
    const index = this.row().index;
    try {
      const p = await (await this.backend.ready).modFilePreview(this.handle(), index, f.path, 0);
      if (this.row().index === index) this.ini.set({ path: f.path, text: p.text ?? '', truncated: p.truncated, dirty: false });
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  editIni(text: string) {
    const i = this.ini();
    if (i) this.ini.set({ ...i, text, dirty: true });
  }

  async saveIni() {
    const i = this.ini();
    if (!i) return;
    const ok = await this.ws.edit(async () => {
      await (await this.backend.ready).writeModFile(this.handle(), this.row().index, i.path, i.text);
      return true;
    });
    if (ok) this.ini.set({ ...i, dirty: false });
  }

  async openIniExternal(path: string) {
    try {
      const abs = await (await this.backend.ready).modFilePath(this.handle(), this.row().index, path);
      await this.trpc.openTextFile.mutate(abs);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  // ----- Images tab -----

  private async loadImages() {
    const index = this.row().index;
    const b = await this.backend.ready;
    try {
      const page = await b.modFiles(this.handle(), index, '', IMAGE_EXTS, false, 0, THUMBS);
      if (this.row().index !== index) return;
      this.imageCount.set(page.total);
      this.thumbs.set(page.files.map((f) => ({ path: f.path, url: null })));
      // Thumbnails one after the other (DDS decoding is the expensive part).
      for (const f of page.files) {
        if (this.row().index !== index || this.tab() !== 'images') return;
        try {
          const p = await b.modFilePreview(this.handle(), index, f.path, 192);
          this.thumbs.update((list) => list.map((t) => (t.path === f.path ? { ...t, url: p.url ?? null } : t)));
        } catch {
          // Unreadable image: keep the name.
        }
      }
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  openImage(path: string) {
    void this.previewFile(path, 2048);
  }

  // ----- Nexus tab -----

  nexusUrl(d: ModDetails): string {
    if (d.meta.url.startsWith('https://www.nexusmods.com/')) return d.meta.url;
    return d.meta.nexusId ? `https://www.nexusmods.com/skyrimspecialedition/mods/${d.meta.nexusId}` : '';
  }

  openUrl(url: string) {
    void this.trpc.openExternal.mutate(url).catch((e: Error) => this.error.set(e.message));
  }

  /** Separators and game files (Creation Club, DLC) have no mod folder. */
  noFolder(row: ModRow): boolean {
    return row.separator || row.state === 'Unmanaged';
  }

  isFomod(row: ModRow): boolean {
    return (row.flags & ModFlag.Fomod) !== 0;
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

  async saveSourceUrl(d: ModDetails, url: string) {
    await this.ws.edit(async () => {
      await (await this.backend.ready).setModSourceUrl(this.handle(), d.index, url);
      return true;
    });
  }

  async saveNotes(d: ModDetails, notes: string) {
    await (await this.backend.ready).setModNotes(this.handle(), d.index, notes);
    this.annotated.emit(d.index);
  }

  async saveSummary(d: ModDetails, text: string) {
    await (await this.backend.ready).setModSummary(this.handle(), d.index, text, 'user');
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
