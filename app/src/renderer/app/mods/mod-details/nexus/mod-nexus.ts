// Nexus tab: where the mod comes from, its versions and its page.
import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import type { ModDetails } from '../../../../../shared/backend-api';
import { EndorseButton } from '../../../downloads/endorse/endorse';
import { Backend, Trpc } from '../../../shell/services';
import { Workspace } from '../../../shell/workspace';

const NEXUS = 'https://www.nexusmods.com/';

@Component({
  selector: 'st-mod-nexus',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [EndorseButton],
  templateUrl: './mod-nexus.html',
  styleUrls: ['../tab.css', './mod-nexus.css'],
})
export class ModNexus {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  private readonly trpc = inject(Trpc).client;

  readonly handle = input.required<number>();
  readonly details = input.required<ModDetails>();
  readonly updateAvailable = input(false);
  readonly failed = output<string>();

  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly nexusUrl = computed(() => {
    const { url, nexusId } = this.details().meta;
    if (url.startsWith(NEXUS)) return url;
    return nexusId ? `${NEXUS}skyrimspecialedition/mods/${nexusId}` : '';
  });
  /** The page of a mod that is not from Nexus. */
  readonly sourceUrl = computed(() => {
    const { url } = this.details().meta;
    return url.startsWith(NEXUS) ? '' : url;
  });
  readonly facts = computed(() => {
    const { meta } = this.details();
    return [
      { label: 'Mod id', value: meta.nexusId?.toString() },
      { label: 'Source', value: meta.repository },
      { label: 'Installed from', value: meta.installationFile },
      { label: 'Endorsed', value: meta.endorsed === 1 ? 'yes' : meta.endorsed === -1 ? 'no (declined)' : '' },
    ].filter((f) => f.value);
  });

  openUrl(url: string) {
    void this.trpc.openExternal.mutate(url).catch((e: Error) => this.failed.emit(e.message));
  }

  async saveSourceUrl(url: string) {
    await this.ws.edit(async () => {
      await (await this.backend.ready).setModSourceUrl(this.handle(), this.details().index, url);
      return true;
    });
  }

  async saveVersion(input: HTMLInputElement) {
    const d = this.details();
    const version = input.value.trim();
    const ok =
      version &&
      (await this.ws.edit(async () => {
        await (await this.backend.ready).setModVersion(this.handle(), d.index, version);
        return true;
      }));
    if (!ok) input.value = d.meta.version;
  }
}
