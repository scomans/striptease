// FOMOD tab: the installer choices recorded for the mod.
import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';

import type { FomodRecordInfo } from '../../../../../shared/backend-api';
import { Backend } from '../../../shell/services';

const SOURCES: Record<string, string> = {
  installer: 'Recorded at installation',
  reconstructed: 'Reconstructed from the download',
  fomodPlus: 'Taken over from FOMOD Plus',
  mo2Improved: 'Taken over from MO2 Improved',
  rememberChoices: 'Taken over from Remember Installation Choices',
  manual: 'Marked as FOMOD install by hand',
  collection: 'Chosen by the author of a collection',
};

@Component({
  selector: 'st-mod-fomod',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './mod-fomod.html',
  styleUrls: ['../tab.css', './mod-fomod.css'],
})
export class ModFomod {
  private readonly backend = inject(Backend);

  readonly handle = input.required<number>();
  readonly index = input.required<number>();
  /** Increases when the list changed (reload the record). */
  readonly version = input(0);
  readonly reinstall = output<void>();
  readonly reconstruct = output<void>();
  readonly failed = output<string>();

  readonly info = signal<FomodRecordInfo | null>(null);

  constructor() {
    effect(() => {
      this.handle();
      this.index();
      this.version();
      untracked(() => void this.load());
    });
  }

  private async load() {
    const index = this.index();
    try {
      const info = await (await this.backend.ready).fomodRecord(this.handle(), index);
      if (this.index() === index) this.info.set(info);
    } catch (e) {
      this.failed.emit((e as Error).message);
    }
  }

  facts(f: FomodRecordInfo): string[] {
    const r = f.record;
    if (!r) return f.fomodPlus ? ['Installed with FOMOD (MO2 FOMOD Plus, no choices kept)'] : ['No choices recorded'];
    return [
      SOURCES[r.source] ?? r.source,
      r.confidence === null ? '' : `${Math.round(r.confidence * 100)} % certain`,
      f.recordedAt ? new Date(f.recordedAt * 1000).toLocaleString() : '',
    ].filter(Boolean);
  }
}
