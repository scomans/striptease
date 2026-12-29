// The install dialog (PLAN Phase 5): name, mode, data root, packages and what happens after.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, computed, inject, signal } from '@angular/core';

import type { ArchiveInspection, InstallMode } from '../../../../shared/backend-api';
import { validateModName } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';
import { Workspace } from '../../shell/workspace';

const KIND_LABEL: Record<string, string> = {
  simple: 'Simple',
  game: 'Game folder files',
  reshade: 'ReShade setup',
  fomod: 'FOMOD installer',
  bain: 'BAIN packages',
  unknown: 'No game data found',
  empty: 'Empty',
  broken: 'Unreadable',
};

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
  /** `dataRoot` is laid out like the game folder, not like `Data`. */
  gameFolder?: boolean;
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
  templateUrl: './install-dialog.html',
  styleUrl: './install-dialog.css',
})
export class InstallDialog {
  readonly ref = inject<DialogRef<InstallChoice>>(DialogRef);
  readonly data = inject<InstallDialogData>(DIALOG_DATA);
  readonly info = this.data.info;
  readonly ws = inject(Workspace);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly name = signal(this.data.reinstall ?? this.info.installed?.name ?? this.info.suggested);
  private readonly lower = new Set(this.data.names.map((n) => n.toLowerCase()));
  readonly exists = computed(() => this.lower.has(this.name().trim().toLowerCase()));
  readonly mode = signal<InstallMode>('replace');
  readonly plain = signal(false);
  readonly root = signal(this.info.root ?? '');
  /** The chosen folder is the game folder, not `Data`. */
  readonly gameFolder = signal(this.info.kind === 'game');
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
  readonly effectiveMode = computed<InstallMode>(() => (this.exists() ? this.mode() : 'new'));
  /** The mod is installed under another name than the download suggests (which stays available). */
  readonly otherName = computed(() => {
    const i = this.info.installed;
    return !this.data.reinstall && i && i.name.toLowerCase() !== this.info.suggested.toLowerCase() ? i.name : null;
  });
  readonly wizard = computed(() => this.info.kind === 'fomod' && !this.plain());
  readonly showRoot = computed(
    () => ['simple', 'game', 'unknown'].includes(this.info.kind) || (this.info.kind === 'fomod' && this.plain()),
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
      gameFolder: this.showRoot() ? this.gameFolder() : undefined,
      packages: this.info.kind === 'bain' ? this.info.packages.filter((p) => this.packages().has(p)) : undefined,
      wizard: this.wizard(),
      enable: mode === 'new' && this.enable(),
      plugins: pluginsShown && this.plugins(),
      lootPlace: this.lootPlace(),
      aiPlace: aiShown && this.aiPlace(),
    });
  }
}
