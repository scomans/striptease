// Installing mods (PLAN Phase 5): the install dialog, the FOMOD wizard with recorded
// choices (green: chosen last time, yellow: differs from last time), the list of
// installer options to review, and the service that runs installs one after another.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injectable,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import type {
  AddPluginsResult,
  FomodSuggestion,
  ArchiveInspection,
  BackendApi,
  FomodEvaluation,
  FomodImportOffer,
  FomodPluginType,
  FomodView,
  GroupChoice,
  InstallMode,
  InstallResult,
  ModRow,
  ReconstructResult,
  ReviewEntry,
  ReviewKind,
} from '../../../shared/backend-api';
import type { Client } from '../../../shared/rpc';
import { Dialogs, validateModName } from '../shell/dialogs';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

const KIND_LABEL: Record<string, string> = {
  simple: 'Simple',
  fomod: 'FOMOD installer',
  bain: 'BAIN packages',
  unknown: 'No game data found',
  empty: 'Empty',
  broken: 'Unreadable',
};

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

// ----- install dialog ------------------------------------------------------------------

export interface InstallDialogData {
  info: ArchiveInspection;
  /** Names of the profile's mods (existence check while typing). */
  names: string[];
  /** Reinstall: the mod's name, fixed mode `replace`. */
  reinstall?: string;
  /** The user chose the list position (dropped at a spot): AI sorting starts off. */
  placed?: boolean;
}

export interface InstallChoice {
  name: string;
  mode: InstallMode;
  dataRoot?: string;
  packages?: string[];
  /** Run the FOMOD wizard (FOMOD archives unless installed as plain files). */
  wizard: boolean;
  enable: boolean;
  /** Activate the mod's plugins (when the mod is enabled). */
  plugins: boolean;
  /** Move the activated plugins where LOOT sorts them. */
  lootPlace: boolean;
  /** After installing, let the AI CLI sort the new mod into the list (task place-new-mods). */
  aiPlace: boolean;
}

const ENABLE_KEY = 'striptease.install.enable';
const PLUGINS_KEY = 'striptease.install.plugins';
const LOOT_PLACE_KEY = 'striptease.install.lootPlace';
// The key keeps its old name, so the stored choice survives.
const AI_PLACE_KEY = 'striptease.install.claudePlace';

@Component({
  selector: 'st-install-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form class="st-dialog" role="dialog" aria-label="Install mod" (submit)="$event.preventDefault(); ok()">
      <h1>{{ data.reinstall ? 'Reinstall ' + data.reinstall : 'Install mod' }}</h1>
      <div class="facts">
        <span class="file" [title]="info.path">{{ info.file }}</span>
        <span class="st-badge" [class.fomod]="info.kind === 'fomod'" [class.warn]="info.kind === 'unknown' || info.kind === 'empty'">{{
          kindLabel(info.kind)
        }}</span>
        <span class="muted">{{ info.files }} files · {{ size(info.size) }}</span>
        @if (info.meta?.version) {
          <span class="muted">version {{ info.meta?.version }}</span>
        }
      </div>
      @if (info.fomodName) {
        <div class="muted small">Installer: {{ info.fomodName }} {{ info.fomodVersion }}</div>
      }

      <label class="field">
        <span class="muted">Mod name</span>
        <input
          class="st-input"
          list="st-install-names"
          [value]="name()"
          [readOnly]="!!data.reinstall"
          (input)="name.set($any($event.target).value)"
        />
        <datalist id="st-install-names">
          @for (c of info.candidates; track c) {
            <option [value]="c"></option>
          }
        </datalist>
      </label>
      @if (nameError(); as e) {
        <div class="st-banner">{{ e }}</div>
      }
      @if (exists() && !data.reinstall) {
        <fieldset class="modes">
          <legend class="muted">A mod with this name exists</legend>
          <label
            ><input type="radio" name="mode" [checked]="effectiveMode() === 'replace'" (change)="mode.set('replace')" /> Replace it (old
            folder to the trash, position kept)</label
          >
          <label
            ><input type="radio" name="mode" [checked]="effectiveMode() === 'merge'" (change)="mode.set('merge')" /> Merge into it (keep its
            other files)</label
          >
        </fieldset>
      }
      @if (info.fromFile && !exists() && !data.reinstall) {
        <div class="muted small">Already installed from this file as „{{ info.fromFile.name }}“.</div>
      }

      @if (info.kind === 'fomod') {
        <label class="check">
          <input type="checkbox" [checked]="plain()" (change)="plain.set($any($event.target).checked)" />
          Install the files without the installer
        </label>
      }
      @if (info.kind === 'bain') {
        <fieldset class="packages">
          <legend class="muted">Packages (installed in this order, later ones win)</legend>
          @for (p of info.packages; track p) {
            <label><input type="checkbox" [checked]="packages().has(p)" (change)="togglePackage(p)" /> {{ p }}</label>
          }
        </fieldset>
      }
      @if (showRoot()) {
        <div class="field">
          <span class="muted" id="root-label">Mod folder inside the archive</span>
          <div class="folders" role="listbox" aria-labelledby="root-label">
            <button
              type="button"
              role="option"
              class="folder"
              [class.on]="root() === ''"
              [attr.aria-selected]="root() === ''"
              (click)="root.set('')"
            >
              (archive root)
            </button>
            @for (f of folders; track f.path) {
              <button
                type="button"
                role="option"
                class="folder"
                [class.on]="root() === f.path"
                [attr.aria-selected]="root() === f.path"
                [style.padding-left.px]="8 + f.depth * 14"
                [title]="f.path"
                (click)="root.set(f.path)"
              >
                {{ f.name }}
              </button>
            }
          </div>
        </div>
        @if (info.kind === 'unknown') {
          <div class="muted small">
            No plugins or game folders at the top: choose the folder that holds the mod's files (it becomes Data).
          </div>
        }
      }
      @if (effectiveMode() === 'new') {
        <label class="check">
          <input type="checkbox" [checked]="enable()" (change)="enable.set($any($event.target).checked)" />
          Enable after installing
        </label>
      }
      @if (effectiveMode() !== 'new' || enable()) {
        <label class="check" title="Plugins (.esp/.esm/.esl) the mod brings along; already active ones stay as they are">
          <input type="checkbox" [checked]="plugins()" (change)="plugins.set($any($event.target).checked)" />
          Activate its plugins
        </label>
        <label class="check sub" title="Only the newly activated plugins move; the rest of the load order stays as it is">
          <input type="checkbox" [disabled]="!plugins()" [checked]="lootPlace()" (change)="lootPlace.set($any($event.target).checked)" />
          Put them where LOOT sorts them
        </label>
      }
      @if (effectiveMode() === 'new' && agentFound()) {
        <label
          class="check"
          [title]="
            'After installing, ' +
            ws.agentName() +
            ' opens in the terminal, proposes where the mod belongs (separator and priority by its file conflicts) and checks its Nexus page and conflicts for installed mods it replaces or is incompatible with. Moves and disabling come as one change set you approve on the Changes page.'
          "
        >
          <input type="checkbox" [checked]="aiPlace()" (change)="aiPlace.set($any($event.target).checked)" />
          <span
            >Let <span class="st-ai">{{ ws.agentName() }}</span> sort it in and check for clashes</span
          >
        </label>
      }
      <div class="buttons">
        <button type="button" class="st-button ghost" (click)="ref.close()">Cancel</button>
        <button type="submit" class="st-button primary" [disabled]="!!nameError() || (info.kind === 'bain' && !packages().size)">
          {{ wizard() ? 'Continue to the installer…' : data.reinstall ? 'Reinstall' : 'Install' }}
        </button>
      </div>
    </form>
  `,
  styles: `
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .facts {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      flex-wrap: wrap;
    }
    .file {
      font-weight: 600;
      overflow-wrap: anywhere;
    }
    .st-badge.fomod {
      color: var(--st-color-info);
    }
    .st-badge.warn {
      color: var(--st-color-warning);
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .folders {
      display: flex;
      flex-direction: column;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      padding: 2px;
      max-height: 180px;
      overflow: auto;
    }
    .folder {
      all: unset;
      flex: none;
      padding: 3px 8px;
      border-radius: var(--st-radius);
      cursor: pointer;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .folder:hover {
      background: var(--st-color-row-hover);
    }
    .folder:focus-visible {
      outline: 1px solid var(--st-color-accent);
    }
    .folder.on {
      background: var(--st-color-selection);
    }
    .modes,
    .packages {
      display: flex;
      flex-direction: column;
      gap: 4px;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      padding: var(--st-space-2) var(--st-space-3);
      margin: 0;
      max-height: 220px;
      overflow: auto;
    }
    .check {
      display: flex;
      gap: var(--st-space-2);
      align-items: center;
    }
    .check.sub {
      margin-left: var(--st-space-4);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class InstallDialog {
  readonly ref = inject<DialogRef<InstallChoice>>(DialogRef);
  readonly data = inject<InstallDialogData>(DIALOG_DATA);
  readonly info = this.data.info;
  readonly ws = inject(Workspace);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly name = signal(this.data.reinstall ?? this.info.suggested);
  private readonly lower = new Set(this.data.names.map((n) => n.toLowerCase()));
  readonly exists = computed(() => this.lower.has(this.name().trim().toLowerCase()));
  readonly mode = signal<InstallMode>(this.data.reinstall || this.info.sameName ? 'replace' : 'new');
  readonly plain = signal(false);
  readonly root = signal(this.info.root ?? '');
  /** The archive's folders as a tree: each row shows only its own name, indented by depth. */
  readonly folders = (this.info.folders ?? [])
    .map((path) => ({ path, parts: path.split('/') }))
    .sort((a, b) => {
      // Segment by segment, so a folder's children always follow it directly.
      for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
        const c = (a.parts[i] ?? '').localeCompare(b.parts[i] ?? '', undefined, { sensitivity: 'base' });
        if (c) return c;
      }
      return a.parts.length - b.parts.length;
    })
    .map(({ path, parts }) => ({ path, name: parts[parts.length - 1], depth: parts.length - 1 }));
  private readonly revealRoot = afterNextRender(() =>
    this.host.nativeElement.querySelector('.folder.on')?.scrollIntoView({ block: 'nearest' }),
  );
  readonly packages = signal(new Set(this.defaultPackages()));
  readonly enable = signal(localStorage.getItem(ENABLE_KEY) === '1');
  readonly plugins = signal(localStorage.getItem(PLUGINS_KEY) === '1');
  readonly lootPlace = signal(localStorage.getItem(LOOT_PLACE_KEY) !== '0');
  readonly aiPlace = signal(!this.data.placed && localStorage.getItem(AI_PLACE_KEY) === '1');
  /** The AI CLI is installed (not known yet counts as installed; the terminal says otherwise). */
  readonly agentFound = computed(() => this.ws.agent()?.found !== false);
  /** New unless the name exists; then replace or merge. */
  readonly effectiveMode = computed<InstallMode>(() => (this.exists() ? (this.mode() === 'new' ? 'replace' : this.mode()) : 'new'));
  readonly wizard = computed(() => this.info.kind === 'fomod' && !this.plain());
  readonly showRoot = computed(
    () => this.info.kind === 'simple' || this.info.kind === 'unknown' || (this.info.kind === 'fomod' && this.plain()),
  );
  readonly nameError = computed(() => {
    const n = this.name().trim();
    if (!n) return 'Enter a name';
    if (n.toLowerCase().endsWith('_separator')) return 'Mod names must not end in _separator';
    return validateModName(n);
  });

  kindLabel(k: string): string {
    return KIND_LABEL[k] ?? k;
  }

  size(n: number): string {
    return formatSize(n);
  }

  private defaultPackages(): string[] {
    const core = this.info.packages.filter((p) => /^0+\D/.test(p) || /^0+$/.test(p.split(/\s/)[0] ?? ''));
    return core.length ? core : this.info.packages.slice(0, 1);
  }

  togglePackage(p: string) {
    const next = new Set(this.packages());
    if (next.has(p)) next.delete(p);
    else next.add(p);
    this.packages.set(next);
  }

  ok() {
    if (this.nameError()) return;
    const mode = this.effectiveMode();
    const aiShown = mode === 'new' && this.agentFound();
    if (mode === 'new') localStorage.setItem(ENABLE_KEY, this.enable() ? '1' : '0');
    // A placed install's choice is not the default for unplaced ones.
    if (aiShown && !this.data.placed) localStorage.setItem(AI_PLACE_KEY, this.aiPlace() ? '1' : '0');
    const pluginsShown = mode !== 'new' || this.enable();
    if (pluginsShown) {
      localStorage.setItem(PLUGINS_KEY, this.plugins() ? '1' : '0');
      localStorage.setItem(LOOT_PLACE_KEY, this.lootPlace() ? '1' : '0');
    }
    this.ref.close({
      name: this.name().trim(),
      mode,
      dataRoot: this.showRoot() ? this.root() : undefined,
      packages: this.info.kind === 'bain' ? this.info.packages.filter((p) => this.packages().has(p)) : undefined,
      wizard: this.wizard(),
      enable: mode === 'new' && this.enable(),
      plugins: pluginsShown && this.plugins(),
      lootPlace: this.lootPlace(),
      aiPlace: aiShown && this.aiPlace(),
    });
  }
}

// ----- FOMOD wizard --------------------------------------------------------------------

export interface WizardData {
  view: FomodView;
  /** Reinstall of an existing mod: allow storing the choices without installing. */
  canSaveOnly: boolean;
  /** Choices the AI CLI suggested for this archive: preselected, with a reason per option. */
  suggestion?: FomodSuggestion | null;
  /** Instance, mod name and archive the AI CLI can be asked to pick the options for. */
  ai?: { dir: string; mod: string; file: string };
}

export interface WizardResult {
  choices: GroupChoice[];
  saveOnly: boolean;
}

const TYPE_HINT: Partial<Record<FomodPluginType, string>> = {
  Required: 'required',
  Recommended: 'recommended',
  NotUsable: 'not usable',
  CouldBeUsable: 'could be usable',
};

@Component({
  selector: 'st-fomod-wizard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog wizard" role="dialog" [attr.aria-label]="'Installer: ' + view.module">
      <header>
        <div>
          <h1>{{ view.module }}</h1>
          <span class="muted">{{ view.version }}{{ view.author ? ' · ' + view.author : '' }}</span>
        </div>
        <span class="st-spacer"></span>
        @if (view.previous; as prev) {
          @if (prev.hasChoices) {
            <span class="legend"><span class="mark prev"></span>chosen last time</span>
            <span class="legend"><span class="mark changed"></span>differs from last time</span>
            <button class="st-button" type="button" [title]="previousTitle()" (click)="usePrevious()">Use previous choices</button>
          }
        }
        @if (!suggestion() && data.ai) {
          <button
            class="st-button st-ai"
            type="button"
            [disabled]="asking()"
            [title]="
              asking()
                ? ws.agentName() + ' works in the terminal below; its choices appear here when it is done'
                : 'Opens the terminal: ' +
                  ws.agentName() +
                  ' reads this installer and picks the options that fit your setup (it installs nothing). Its choices are preselected here.'
            "
            (click)="askAgent()"
          >
            {{ asking() ? ws.agentName() + ' is picking…' : 'Let ' + ws.agentName() + ' pick the options' }}
          </button>
        }
      </header>
      @if (suggestion(); as sg) {
        <div class="ai">
          <strong class="st-ai">{{ ws.agentName() }}'s choices are preselected.</strong>
          <span>{{ sg.summary }}</span>
          <span class="st-spacer"></span>
          <button class="st-button ghost" type="button" (click)="useSuggestion()">Use {{ ws.agentName() }}'s choices again</button>
        </div>
      }
      @if (view.previous && !view.previous.sameInstaller && view.previous.hasChoices) {
        <div class="note muted">
          The previous choices come from {{ sourceLabel(view.previous.source)
          }}{{ view.previous.confidence !== null ? ' (' + pct(view.previous.confidence) + ' certain)' : '' }}
          and are matched by name; the installer may have changed since.
        </div>
      }
      @if (evaluation(); as ev) {
        @if (!ev.dependenciesMet) {
          <div class="st-banner">The installer's requirements are not met by this profile (missing or disabled files).</div>
        }
      }
      <nav class="steps" aria-label="Steps">
        @for (s of visibleSteps(); track s; let k = $index) {
          <button type="button" class="step" [class.on]="k === pos()" (click)="pos.set(k)">
            {{ view.steps[s]?.name || 'Step ' + (k + 1) }}
          </button>
        }
      </nav>
      <div class="body">
        <div class="groups">
          @if (current(); as si) {
            @for (g of view.steps[si.step]?.groups ?? []; track gi; let gi = $index) {
              @let ge = evaluation()?.steps?.[si.step]?.groups?.[gi];
              <fieldset class="group">
                <legend>
                  {{ g.name }} <span class="muted small">{{ kindHint(g.kind) }}</span>
                </legend>
                @for (p of g.plugins; track pi; let pi = $index) {
                  @let type = ge?.types?.[pi] ?? 'Optional';
                  @let on = !!ge?.selected?.includes(pi);
                  @let prev = mark(si.step, gi, pi);
                  <label
                    class="option"
                    [class.on]="on"
                    [class.prev]="prev === 1"
                    [class.changed]="prev !== -1 && (prev === 1) !== on"
                    [class.unusable]="type === 'NotUsable'"
                    (mouseenter)="hover.set({ step: si.step, group: gi, plugin: pi })"
                    (focusin)="hover.set({ step: si.step, group: gi, plugin: pi })"
                  >
                    <input
                      [type]="single(g.kind) ? 'radio' : 'checkbox'"
                      [name]="'g' + si.step + '-' + gi"
                      [checked]="on"
                      [attr.data-on]="on ? 1 : 0"
                      [disabled]="type === 'NotUsable' || type === 'Required' || g.kind === 'SelectAll'"
                      (click)="pick(si.step, gi, pi)"
                    />
                    <span class="mark" [class.prev]="prev === 1" [class.changed]="prev !== -1 && (prev === 1) !== on"></span>
                    <span class="pname">{{ p.name }}</span>
                    @if (note(si.step, gi, pi)) {
                      <span class="type ai-tag st-ai" [title]="note(si.step, gi, pi)">{{ ws.agentName() }}</span>
                    }
                    @if (typeHint(type); as t) {
                      <span class="type" [class]="'type ' + type">{{ t }}</span>
                    }
                  </label>
                }
              </fieldset>
            }
          }
        </div>
        <aside class="info">
          @if (shown(); as p) {
            @if (p.image && images()[p.image]) {
              <img [src]="images()[p.image]" alt="" />
            }
            <h2>{{ p.name }}</h2>
            @if (hoverNote(); as n) {
              <p class="ai-note">
                <strong class="st-ai">{{ ws.agentName() }}:</strong> {{ n }}
              </p>
            }
            <p class="desc">{{ p.description }}</p>
          } @else {
            @if (view.image && images()[view.image]) {
              <img [src]="images()[view.image]" alt="" />
            }
            <p class="desc">{{ view.description }}</p>
          }
        </aside>
      </div>
      <footer>
        @if (evaluation(); as ev) {
          <span class="muted">{{ ev.files }} files</span>
          @if (ev.missing.length) {
            <span class="warn" [title]="ev.missing.join('\\n')">{{ ev.missing.length }} source(s) missing from the archive</span>
          }
        }
        <span class="st-spacer"></span>
        <button type="button" class="st-button ghost" (click)="ref.close()">Cancel</button>
        @if (data.canSaveOnly) {
          <button
            type="button"
            class="st-button"
            title="Store these choices for the mod without installing anything"
            (click)="finish(true)"
          >
            Save choices only
          </button>
        }
        <button type="button" class="st-button" [disabled]="pos() === 0" (click)="pos.set(pos() - 1)">Back</button>
        @if (pos() < visibleSteps().length - 1) {
          <button type="button" class="st-button primary" (click)="pos.set(pos() + 1)">Next</button>
        } @else {
          <button type="button" class="st-button primary" [disabled]="!evaluation()" (click)="finish(false)">Install</button>
        }
      </footer>
    </div>
  `,
  styles: `
    .wizard {
      width: min(1100px, 94vw);
      height: min(760px, calc((100vh - var(--st-terminal-h, 0px)) * 0.92));
      max-height: none;
      overflow: hidden;
    }
    header {
      display: flex;
      align-items: center;
      gap: var(--st-space-3);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    h2 {
      margin: var(--st-space-2) 0;
      font-size: var(--st-font-size-base, 1rem);
    }
    .note {
      font-size: var(--st-font-size-small);
    }
    .ai {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-2) var(--st-space-3);
      border-radius: 6px;
      background: color-mix(in srgb, var(--st-color-accent) 14%, transparent);
      font-size: var(--st-font-size-small);
    }
    .type.ai-tag {
      color: var(--st-color-accent);
    }
    .ai-note {
      padding: var(--st-space-2);
      border-left: 3px solid var(--st-color-accent);
      background: color-mix(in srgb, var(--st-color-accent) 10%, transparent);
    }
    .legend {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
    }
    .steps {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .step {
      all: unset;
      cursor: pointer;
      padding: 2px var(--st-space-2);
      border-radius: var(--st-radius);
      color: var(--st-color-fg-muted);
    }
    .step.on {
      background: var(--st-color-selection);
      color: var(--st-color-fg);
    }
    .body {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(320px, 1fr) minmax(280px, 1fr);
      gap: var(--st-space-3);
    }
    .groups {
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .group {
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      margin: 0;
      padding: var(--st-space-1) var(--st-space-2);
    }
    .option {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 2px 4px;
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .option:hover {
      background: var(--st-color-row-hover);
    }
    .option.changed {
      background: color-mix(in srgb, var(--st-color-warning) 14%, transparent);
    }
    .option.unusable {
      color: var(--st-color-fg-disabled);
    }
    .mark {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex: none;
    }
    .mark.prev {
      background: var(--st-color-success);
    }
    .mark.changed {
      background: var(--st-color-warning);
    }
    .mark.prev.changed {
      background: linear-gradient(90deg, var(--st-color-success) 50%, var(--st-color-warning) 50%);
    }
    .pname {
      flex: 1;
    }
    .type {
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
    }
    .type.Recommended {
      color: var(--st-color-info);
    }
    .type.Required {
      color: var(--st-color-success);
    }
    .type.NotUsable {
      color: var(--st-color-danger);
    }
    .info {
      overflow: auto;
      border-left: 1px solid var(--st-color-border);
      padding-left: var(--st-space-3);
    }
    .info img {
      max-width: 100%;
      max-height: 320px;
      object-fit: contain;
      border-radius: var(--st-radius);
    }
    .desc {
      white-space: pre-wrap;
      color: var(--st-color-fg-muted);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    footer {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .warn {
      color: var(--st-color-warning);
    }
  `,
})
export class FomodWizardDialog {
  readonly ref = inject<DialogRef<WizardResult>>(DialogRef);
  readonly data = inject<WizardData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  readonly view = this.data.view;
  /** The AI CLI's choices for this archive (preselected), also when they arrive while open. */
  readonly suggestion = signal(this.data.suggestion ?? null);
  /** The AI CLI was asked in the terminal and its choices have not arrived yet. */
  readonly asking = signal(false);
  /** Explicit choices by `step:group` (groups without one get the installer's defaults). */
  private readonly explicit = signal(new Map<string, number[]>());
  readonly evaluation = signal<FomodEvaluation | null>(null);
  readonly pos = signal(0);
  readonly hover = signal<{ step: number; group: number; plugin: number } | null>(null);
  readonly images = signal<Record<string, string | null>>({});
  private readonly marks = new Map<string, number>();
  private evalSeq = 0;

  readonly visibleSteps = computed(() => {
    const ev = this.evaluation();
    return this.view.steps.map((_, i) => i).filter((i) => ev?.steps[i]?.visible ?? i === 0);
  });
  readonly current = computed(() => {
    const steps = this.visibleSteps();
    const step = steps[Math.min(this.pos(), steps.length - 1)];
    return step === undefined ? null : { step };
  });
  readonly shown = computed(() => {
    const h = this.hover();
    const cur = this.current();
    if (h && cur && h.step === cur.step) return this.view.steps[h.step]?.groups[h.group]?.plugins[h.plugin] ?? null;
    if (!cur) return null;
    // First selected option of the step.
    const ev = this.evaluation()?.steps[cur.step];
    for (const [gi, g] of (this.view.steps[cur.step]?.groups ?? []).entries()) {
      const sel = ev?.groups[gi]?.selected[0];
      if (sel !== undefined) return g.plugins[sel] ?? null;
    }
    return null;
  });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    // The boxes always show the evaluated selection. The browser toggles a box on click;
    // a `[checked]` binding only writes when its value changes, so whenever the result
    // differs from what the click did (rules of the group, required options), the boxes
    // are set here after rendering. (Preventing the click instead let the browser undo
    // the box afterwards, and an option could look unselected while it was selected.)
    afterRenderEffect(() => {
      this.evaluation();
      this.current();
      for (const box of this.host.nativeElement.querySelectorAll<HTMLInputElement>('input[data-on]')) {
        const on = box.dataset['on'] === '1';
        if (box.checked !== on) box.checked = on;
      }
    });
    // Stored suggestions announce themselves through the AI state's change counter.
    effect(() => {
      const c = this.data.ai;
      if (!this.asking() || !c) return;
      this.ws.ai();
      void untracked(async () => {
        const sg = (await (await this.backend.ready).fomodSuggestions(c.dir))[c.mod];
        if (sg?.file !== c.file || !this.asking()) return;
        this.asking.set(false);
        this.suggestion.set(sg);
        this.useSuggestion();
      });
    });
    // Images of the step being shown: also when moving to another step (Next, Back, the
    // step list), not only after the selection was evaluated.
    effect(() => {
      this.current();
      untracked(() => void this.loadImages());
    });
    for (const [s, g, p, on] of this.view.previous?.marks ?? []) this.marks.set(`${s}:${g}:${p}`, on);
    if (this.suggestion()) this.useSuggestion();
    else void this.evaluate();
  }

  /** The AI CLI's reason for an option it chose (empty: none). */
  note(s: number, g: number, p: number): string {
    return this.suggestion()?.notes[`${s}:${g}:${p}`] ?? '';
  }

  /** The AI CLI's reason for the option under the mouse. */
  readonly hoverNote = computed(() => {
    const h = this.hover();
    return h ? this.note(h.step, h.group, h.plugin) : '';
  });

  /** Has the AI CLI pick the options in the terminal; they are preselected when stored. */
  askAgent() {
    const c = this.data.ai;
    if (!c) return;
    this.asking.set(true);
    void this.ws.runInTerminal({ task: 'pick-installer-options', args: [`${c.mod} (archive: ${c.file})`] });
  }

  useSuggestion() {
    const m = new Map<string, number[]>();
    for (const c of this.suggestion()?.choices ?? []) m.set(`${c.step}:${c.group}`, c.plugins);
    this.explicit.set(m);
    void this.evaluate();
  }

  sourceLabel(s: string): string {
    return (
      {
        installer: 'an earlier installation',
        reconstructed: 'a reconstruction',
        fomodPlus: 'FOMOD Plus',
        mo2Improved: 'MO2 Improved',
        rememberChoices: 'Remember Installation Choices',
        manual: 'a manual mark',
      }[s] ?? s
    );
  }

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }

  previousTitle(): string {
    const p = this.view.previous;
    if (!p) return '';
    return `Choices from ${this.sourceLabel(p.source)}${p.confidence !== null ? `, ${this.pct(p.confidence)} certain` : ''}`;
  }

  /** 1 = chosen last time, 0 = not chosen, -1 = unknown group. */
  mark(s: number, g: number, p: number): number {
    return this.marks.get(`${s}:${g}:${p}`) ?? -1;
  }

  single(kind: string): boolean {
    return kind === 'SelectExactlyOne' || kind === 'SelectAtMostOne';
  }

  kindHint(kind: string): string {
    return (
      {
        SelectExactlyOne: 'choose one',
        SelectAtMostOne: 'choose one or none',
        SelectAtLeastOne: 'choose at least one',
        SelectAll: 'all',
        SelectAny: 'any',
      }[kind] ?? ''
    );
  }

  typeHint(t: FomodPluginType): string {
    return TYPE_HINT[t] ?? '';
  }

  pick(step: number, group: number, plugin: number) {
    const g = this.view.steps[step]?.groups[group];
    const ge = this.evaluation()?.steps[step]?.groups[group];
    if (!g || !ge) return this.resync();
    const type = ge.types[plugin];
    if (type === 'NotUsable' || type === 'Required' || g.kind === 'SelectAll') return this.resync();
    const cur = ge.selected;
    // Already selected in a choose-one group: the click checked the box again; done.
    if (this.single(g.kind) && g.kind !== 'SelectAtMostOne' && cur.includes(plugin)) return;
    let next: number[];
    if (this.single(g.kind)) next = g.kind === 'SelectAtMostOne' && cur.includes(plugin) ? [] : [plugin];
    else next = cur.includes(plugin) ? cur.filter((x) => x !== plugin) : [...cur, plugin].sort((a, b) => a - b);
    const m = new Map(this.explicit());
    m.set(`${step}:${group}`, next);
    this.explicit.set(m);
    void this.evaluate();
  }

  /** Puts the boxes back to the evaluated selection after a click that changed nothing. */
  private resync() {
    setTimeout(() => this.evaluation.update((e) => e && { ...e }));
  }

  usePrevious() {
    const m = new Map<string, number[]>();
    for (const c of this.view.previous?.choices ?? []) m.set(`${c.step}:${c.group}`, c.plugins);
    this.explicit.set(m);
    void this.evaluate();
  }

  private choices(): GroupChoice[] {
    return [...this.explicit()].map(([k, plugins]) => {
      const [step, group] = k.split(':').map(Number);
      return { step: step ?? 0, group: group ?? 0, plugins };
    });
  }

  private async evaluate() {
    const seq = ++this.evalSeq;
    const api = await this.backend.ready;
    const ev = await api.fomodEvaluate(this.view.id, this.choices());
    if (seq !== this.evalSeq) return;
    this.evaluation.set(ev);
    if (this.pos() >= this.visibleSteps().length) this.pos.set(Math.max(0, this.visibleSteps().length - 1));
    void this.loadImages();
  }

  /** Images of the current step (and the module image), in one archive pass. */
  private async loadImages() {
    const cur = this.current();
    const want = new Set<string>();
    if (this.view.image) want.add(this.view.image);
    if (cur) for (const g of this.view.steps[cur.step]?.groups ?? []) for (const p of g.plugins) if (p.image) want.add(p.image);
    const have = this.images();
    const missing = [...want].filter((p) => !(p in have));
    if (!missing.length) return;
    // Mark as requested so a second evaluation does not ask again.
    this.images.set({ ...have, ...Object.fromEntries(missing.map((p) => [p, null])) });
    const got = await (await this.backend.ready).fomodImages(this.view.id, missing);
    this.images.update((m) => ({ ...m, ...got }));
  }

  /** The current (normalized) selection of every visible group. */
  finish(saveOnly: boolean) {
    const ev = this.evaluation();
    if (!ev) return;
    const out: GroupChoice[] = [];
    ev.steps.forEach((s, si) => {
      if (!s.visible) return;
      s.groups.forEach((g, gi) => out.push({ step: si, group: gi, plugins: g.selected }));
    });
    this.ref.close({ choices: out, saveOnly });
  }
}

// ----- review list ---------------------------------------------------------------------

const REVIEW_LABEL: Record<ReviewKind, string> = {
  recommended: 'now recommended',
  required: 'now required',
  notUsable: 'chosen, now not usable',
  newStep: 'new step',
};

@Component({
  selector: 'st-fomod-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog review" role="dialog" aria-label="Review installation options">
      <h1>Review installation options</h1>
      <p class="muted">
        These installers would offer something else with the current mod list (other mods were installed or removed since). Reinstall to
        change the choices, or dismiss what does not matter.
      </p>
      <div class="list">
        @for (e of entries(); track e.mod) {
          <section>
            <div class="head">
              <strong>{{ e.mod }}</strong>
              <span class="st-spacer"></span>
              <button class="st-button" (click)="ref.close(e)">Reinstall…</button>
              <button class="st-button ghost" (click)="dismiss(e)">Dismiss</button>
            </div>
            <ul>
              @for (it of e.items; track it.key) {
                <li>
                  <span [class]="'kind ' + it.kind">{{ label(it.kind) }}</span>
                  {{ it.step }} › {{ it.group }}{{ it.option ? ' › ' + it.option : '' }}
                  @if (it.description) {
                    <div class="muted small desc">{{ it.description }}</div>
                  }
                </li>
              }
            </ul>
          </section>
        } @empty {
          <p class="muted">Nothing to review.</p>
        }
      </div>
      <div class="buttons">
        @if (entries().length) {
          <button
            class="st-button st-ai"
            [title]="'Opens the terminal: ' + ws.agentName() + ' goes through these options and recommends what to do'"
            (click)="askAgent()"
          >
            Ask {{ ws.agentName() }}
          </button>
        }
        <button class="st-button primary" (click)="ref.close()">Close</button>
      </div>
    </div>
  `,
  styles: `
    .review {
      width: min(760px, 92vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
      overflow: auto;
    }
    .head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    ul {
      margin: var(--st-space-1) 0 0;
      padding-left: var(--st-space-4);
    }
    .kind {
      font-size: var(--st-font-size-small);
      padding: 0 6px;
      border-radius: 9px;
      background: var(--st-color-surface-2);
    }
    .kind.recommended,
    .kind.newStep {
      color: var(--st-color-info);
    }
    .kind.required {
      color: var(--st-color-success);
    }
    .kind.notUsable {
      color: var(--st-color-danger);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .desc {
      white-space: pre-wrap;
      max-height: 4.5em;
      overflow: hidden;
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class FomodReviewDialog {
  readonly ref = inject<DialogRef<ReviewEntry>>(DialogRef);
  readonly data = inject<{ entries: ReviewEntry[]; dismiss: (e: ReviewEntry) => Promise<void> }>(DIALOG_DATA);
  readonly entries = signal(this.data.entries);
  readonly ws = inject(Workspace);

  askAgent() {
    this.ref.close();
    void this.ws.runInTerminal({ task: 'review-install-options' });
  }

  label(k: ReviewKind): string {
    return REVIEW_LABEL[k];
  }

  async dismiss(e: ReviewEntry) {
    await this.data.dismiss(e);
    this.entries.update((l) => l.filter((x) => x !== e));
  }
}

// ----- reconstruction results ----------------------------------------------------------

export interface PluginPlacementData {
  mod: string;
  result: AddPluginsResult;
}

/** Where the plugins of an installed mod went; closes with `'show'` to open the Plugins page. */
@Component({
  selector: 'st-plugin-placement',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog" role="dialog" aria-label="Plugins activated">
      <h1>Plugins of {{ data.mod }}</h1>
      <p class="muted">
        @if (data.result.placed) {
          Activated and put where LOOT sorts them; all other plugins kept their place.
        } @else {
          Activated at the end of the load order.
        }
      </p>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Plugin</th>
            <th>After</th>
            <th>Before</th>
          </tr>
        </thead>
        <tbody>
          @for (p of data.result.plugins; track p.name) {
            <tr>
              <td class="num">{{ p.index }}</td>
              <td>
                <strong>{{ p.name }}</strong>
              </td>
              <td class="muted">{{ p.after ?? '—' }}</td>
              <td class="muted">{{ p.before ?? '(end)' }}</td>
            </tr>
          }
        </tbody>
      </table>
      <p class="muted small">{{ data.result.total }} plugins in the load order.</p>
      <div class="buttons">
        <button class="st-button ghost" (click)="ref.close('show')">Show in the plugin list</button>
        <button class="st-button primary" (click)="ref.close()">OK</button>
      </div>
    </div>
  `,
  styles: `
    .st-dialog {
      width: min(880px, 92vw);
    }
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    p {
      margin: 0;
    }
    table {
      border-collapse: collapse;
      width: 100%;
      table-layout: fixed;
    }
    th:first-child {
      width: 56px;
    }
    th,
    td {
      text-align: left;
      padding: 2px var(--st-space-2);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    th {
      font-weight: 600;
      color: var(--st-color-fg-muted);
      border-bottom: 1px solid var(--st-color-border);
    }
    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--st-space-2);
    }
  `,
})
export class PluginPlacementDialog {
  readonly ref = inject<DialogRef<'show'>>(DialogRef);
  readonly data = inject<PluginPlacementData>(DIALOG_DATA);
}

@Component({
  selector: 'st-reconstruct-result',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-dialog" role="dialog" aria-label="Reconstructed FOMOD choices">
      <h1>Reconstructed FOMOD choices</h1>
      <ul>
        @for (r of data; track r.mod) {
          <li>
            <strong>{{ r.mod }}</strong>:
            @switch (r.status) {
              @case ('saved') {
                {{ pct(r.confidence ?? 0) }} match{{ r.uncertain?.length ? ', undecided: ' + r.uncertain?.join('; ') : '' }}
              }
              @case ('noArchive') {
                <span class="muted">download {{ r.archive || '' }} not found</span>
              }
              @case ('notFomod') {
                <span class="muted">the download has no FOMOD installer</span>
              }
              @case ('kept') {
                <span class="muted">kept the recorded choices</span>
              }
              @default {
                <span class="bad">{{ r.error }}</span>
              }
            }
          </li>
        }
      </ul>
      <p class="muted small">
        A match below 100 % means the installed files differ from what any choice would install (files changed by hand, another version).
      </p>
      <div class="buttons"><button class="st-button primary" (click)="ref.close()">OK</button></div>
    </div>
  `,
  styles: `
    h1 {
      margin: 0;
      font-size: var(--st-font-size-large);
    }
    ul {
      margin: 0;
      padding-left: var(--st-space-4);
      overflow: auto;
    }
    .bad {
      color: var(--st-color-danger);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .buttons {
      display: flex;
      justify-content: flex-end;
    }
  `,
})
export class ReconstructResultDialog {
  readonly ref = inject(DialogRef);
  readonly data = inject<ReconstructResult[]>(DIALOG_DATA);

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }
}

// ----- service -------------------------------------------------------------------------

export interface Placement {
  target?: number;
  into?: number;
}

/** Runs installs (one after another) and keeps review and import state. */
@Injectable({ providedIn: 'root' })
export class Installer {
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  private readonly dialogs = inject(Dialogs);

  /** Installer options to review (re-evaluation after installs and removals). */
  readonly review = signal<ReviewEntry[]>([]);
  readonly importOffer = signal<FomodImportOffer | null>(null);
  /** Status line while working ("Installing x (2/3)…"). */
  readonly busy = signal('');
  /** Increases when downloads change (installed markers). */
  readonly downloadsSeq = signal(0);
  /** Mods installed in the current run that the AI CLI should sort into the list. */
  private toPlace: string[] = [];

  private async api(): Promise<Client<BackendApi>> {
    return this.backend.ready;
  }

  private handle(): number | undefined {
    return this.ws.session()?.handle;
  }

  async refreshReview(): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    try {
      this.review.set(await (await this.api()).fomodReview(h));
    } catch {
      this.review.set([]);
    }
  }

  async loadImportOffer(): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    try {
      this.importOffer.set(await (await this.api()).fomodImportOffer(h));
    } catch {
      this.importOffer.set(null);
    }
  }

  async answerImport(accept: boolean): Promise<number> {
    const h = this.handle();
    this.importOffer.set(null);
    if (h === undefined) return 0;
    const n = (await this.ws.edit(async () => (await this.api()).fomodImport(h, accept))) ?? 0;
    if (accept) void this.refreshReview();
    return n;
  }

  /**
   * Installs archives one after another at a list position: each one lands behind the
   * previous one. Returns the last result (undefined if nothing was installed).
   */
  async install(files: string[], place: Placement = {}): Promise<InstallResult | undefined> {
    let last: InstallResult | undefined;
    let next: Placement = place;
    this.toPlace = [];
    try {
      for (const [k, file] of files.entries()) {
        const label = file.split(/[\\/]/).pop() ?? file;
        this.busy.set(files.length > 1 ? `Installing ${label} (${k + 1}/${files.length})…` : `Installing ${label}…`);
        const r = await this.installOne(file, next);
        if (r) {
          last = r;
          if (r.index !== null && r.index !== undefined) next = { target: r.index + 1 };
        }
      }
    } finally {
      this.busy.set('');
    }
    if (last) void this.refreshReview();
    // One AI CLI run for all mods of this run that should be sorted in.
    const placeNames = this.toPlace;
    this.toPlace = [];
    if (placeNames.length) void this.ws.runInTerminal({ task: 'place-new-mods', args: placeNames });
    return last;
  }

  /** Reinstalls a mod from its download (FOMOD: with its recorded choices). */
  async reinstall(row: Pick<ModRow, 'index' | 'name'>): Promise<InstallResult | undefined> {
    const h = this.handle();
    if (h === undefined) return undefined;
    const api = await this.api();
    const rec = await api.fomodRecord(h, row.index);
    if (!rec.archive || !rec.archiveExists) {
      this.ws.editError.set(
        rec.archive
          ? `The download ${rec.archive} is not in the downloads folder.`
          : `${row.name} has no known download to reinstall from.`,
      );
      return undefined;
    }
    try {
      this.busy.set(`Reinstalling ${row.name}…`);
      const r = await this.installOne(rec.archive, {}, row.name);
      if (r) void this.refreshReview();
      return r;
    } finally {
      this.busy.set('');
    }
  }

  /** Installs a downloaded update over a mod by hand (installer choices needed). */
  async installUpdate(file: string, modName: string): Promise<InstallResult | undefined> {
    // `installOne` shows the busy text while it installs (not while the dialogs are open).
    const r = await this.installOne(file, {}, modName);
    if (r) void this.refreshReview();
    return r;
  }

  /** Activates the plugins of an installed mod (if it is enabled) and places them. */
  private async activatePlugins(mod: string, names: string[], place: boolean): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    const api = await this.api();
    const before = this.busy();
    this.busy.set(place ? 'Activating the plugins and sorting them in with LOOT…' : 'Activating the plugins…');
    const res = await this.ws.edit(() => api.addPlugins(h, names, place));
    this.busy.set(before);
    if (res?.error) this.ws.editError.set(`The plugins are active, but LOOT could not place them: ${res.error}`);
    this.ws.afterEdit(undefined, 0);
    if (res?.plugins?.length) {
      const show = await this.dialogs.open<'show', PluginPlacementData>(PluginPlacementDialog, { mod, result: res });
      if (show) {
        this.ws.pluginFocus.set({ names: res.plugins.map((p) => p.name) });
        this.ws.page.set('plugins');
      }
    }
  }

  private async installOne(file: string, place: Placement, reinstall?: string): Promise<InstallResult | undefined> {
    const h = this.handle();
    if (h === undefined) return undefined;
    const api = await this.api();
    const info = await this.ws.edit(() => api.inspectArchive(h, file));
    if (!info) return undefined;
    if (info.kind === 'broken' || info.kind === 'empty') {
      this.ws.editError.set(`${info.file}: ${info.kind === 'empty' ? 'the archive is empty' : 'the archive cannot be read'}.`);
      return undefined;
    }
    const names = await api.modNames(h);
    const choice = await this.dialogs.open<InstallChoice, InstallDialogData>(InstallDialog, {
      info,
      names,
      reinstall,
      placed: place.target !== undefined || place.into !== undefined,
    });
    if (!choice) return undefined;
    // Download tags linked to a separator place new mods there (and may enable them).
    let tagEnable = false;
    if (!reinstall && choice.mode === 'new' && place.target === undefined && place.into === undefined && !/[\\/]/.test(file)) {
      const t = await api.downloadInstallTarget(h, file);
      place = { target: t.target, into: t.into };
      tagEnable = t.enable;
    }
    let wizard: number | undefined;
    let choices: GroupChoice[] | undefined;
    let saveOnly = false;
    if (choice.wizard) {
      const view = await this.ws.edit(() => api.fomodOpen(h, file, choice.mode === 'new' ? undefined : choice.name));
      if (!view) return undefined;
      const dir = this.ws.session()?.instanceDir;
      const suggestion = dir ? ((await api.fomodSuggestions(dir))[choice.name] ?? null) : null;
      const res = await this.dialogs.open<WizardResult, WizardData>(FomodWizardDialog, {
        view,
        canSaveOnly: choice.mode !== 'new',
        suggestion: suggestion?.file === file ? suggestion : null,
        ai: dir && !/[\\/]/.test(file) ? { dir, mod: choice.name, file } : undefined,
      });
      if (!res) {
        api.fomodClose(view.id);
        return undefined;
      }
      wizard = view.id;
      choices = res.choices;
      saveOnly = res.saveOnly;
    }
    const before = this.busy();
    this.busy.set(`${choice.mode === 'new' ? 'Installing' : 'Updating'} ${choice.name}…`);
    const r = await this.ws.edit(() =>
      api.installArchive(h, {
        file,
        name: choice.name,
        mode: choice.mode,
        dataRoot: choice.dataRoot,
        packages: choice.packages,
        wizard,
        choices,
        saveOnly,
        target: place.target,
        into: place.into,
        enable: choice.enable || tagEnable,
      }),
    );
    this.busy.set(before);
    if (wizard !== undefined && !r) api.fomodClose(wizard);
    if (!r) return undefined;
    this.ws.afterEdit(r.edit);
    this.downloadsSeq.update((n) => n + 1);
    if (choice.plugins && r.plugins.length) await this.activatePlugins(r.name, r.plugins, choice.lootPlace);
    if (choice.aiPlace && !reinstall && !saveOnly) this.toPlace.push(r.name);
    return r;
  }
}
