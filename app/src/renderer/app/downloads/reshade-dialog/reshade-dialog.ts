// Building a ReShade mod from its setup program: which shader packages and presets go in.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { ReShadeOptions, ReShadePackage } from '../../../../shared/backend-api';
import { Backend, Trpc } from '../../shell/services';

export interface ReShadeDialogData {
  /** Name of the setup program. */
  file: string;
}

export interface ReShadeChoice {
  /** Names of the packages. */
  packages: string[];
  /** Preset files; the first one is active. */
  presets: string[];
}

@Component({
  selector: 'st-reshade-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './reshade-dialog.html',
  styleUrl: './reshade-dialog.css',
})
export class ReShadeDialog {
  readonly ref = inject<DialogRef<ReShadeChoice>>(DialogRef);
  readonly data = inject<ReShadeDialogData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;

  readonly options = signal<ReShadeOptions | null>(null);
  readonly loading = signal(false);
  readonly error = signal('');
  private readonly presetFiles = signal<string[]>([]);
  /** Packages the user switched on or off; the others follow the defaults and the presets. */
  private readonly own = signal<ReadonlyMap<string, boolean>>(new Map());
  readonly chosen = computed(() => (this.options()?.packages ?? []).filter((p) => this.isOn(p)));
  /** Switched off although a preset uses it. */
  readonly lacking = computed(() => (this.options()?.packages ?? []).filter((p) => p.needed && !this.isOn(p)).map((p) => p.name));

  constructor() {
    void this.load([]);
  }

  isOn(p: ReShadePackage): boolean {
    return p.required || (this.own().get(p.name) ?? (p.needed || p.preselected));
  }

  toggle(p: ReShadePackage) {
    this.own.update((m) => new Map(m).set(p.name, !this.isOn(p)));
  }

  /** Reads the packages for these preset files; an unreadable file changes nothing. */
  async load(files: string[]) {
    this.loading.set(true);
    this.error.set('');
    try {
      this.options.set(await (await this.backend.ready).reshadeOptions(this.data.file, files));
      this.presetFiles.set(files);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  retry() {
    void this.load(this.presetFiles());
  }

  async addPresets() {
    const file = await this.trpc.pickFile.mutate({
      title: 'ReShade preset',
      filters: [{ name: 'Presets and archives with presets', extensions: ['ini', 'zip', '7z', 'rar'] }],
    });
    if (file && !this.presetFiles().includes(file)) await this.load([...this.presetFiles(), file]);
  }

  clearPresets() {
    void this.load([]);
  }

  ok() {
    if (!this.options() || this.loading()) return;
    this.ref.close({ packages: this.chosen().map((p) => p.name), presets: this.presetFiles() });
  }
}
