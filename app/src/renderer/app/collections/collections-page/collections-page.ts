// Nexus collections: open one by its link, follow its installation, settle what needs the
// user, update and remove.
import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';

import type { CollectionEntry, CollectionView } from '../../../../shared/collections';
import { Nexus } from '../../downloads/nexus-service';
import { Dialogs } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';
import { Pages } from '../../shell/pages';
import { Workspace } from '../../shell/workspace';
import { Collections } from '../collections';

@Component({
  selector: 'st-collections-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './collections-page.html',
  styleUrl: './collections-page.css',
})
export class CollectionsPage {
  readonly collections = inject(Collections);
  readonly nexus = inject(Nexus);
  readonly pages = inject(Pages);
  readonly ws = inject(Workspace);
  private readonly dialogs = inject(Dialogs);
  readonly size = formatSize;
  readonly link = signal('');

  open() {
    const url = this.link().trim();
    if (!url) return;
    this.link.set('');
    void this.collections.open(url);
  }

  openEntries(c: CollectionView): CollectionEntry[] {
    return c.entries.filter((e) => e.progress === 'open');
  }

  /** Installed, but not quite as the curator has it. */
  notes(c: CollectionView): CollectionEntry[] {
    return c.entries.filter((e) => e.progress === 'done' && e.note);
  }

  /** Where the file of an entry comes from ('' = nowhere on the web). */
  page(e: CollectionEntry): string {
    if (e.source === 'nexus') return `https://www.nexusmods.com/${e.game}/mods/${e.modId}?tab=files&file_id=${e.fileId}`;
    return /^https?:\/\//i.test(e.url) ? e.url : '';
  }

  percent(c: CollectionView): number {
    const all = c.pending + c.done + c.open;
    return all ? Math.round((100 * (c.done + c.open)) / all) : 0;
  }

  problems(c: CollectionView): string[] {
    const r = c.report;
    return [
      ...r.droppedRules.map(([a, b]) => `Rule left out because it contradicts others: “${a}” before “${b}”.`),
      ...(r.unresolvedRules ? [`${r.unresolvedRules} order rule(s) are about mods that are not installed here. They have no effect.`] : []),
      ...r.undecided.map(([a, b]) => `“${a}” and “${b}” have the same files, and the collection does not say which one wins.`),
      ...r.loot.map(([plugin, why]) => `LOOT rule of ${plugin} left out: ${why}`),
      ...r.other,
    ];
  }

  openSettings() {
    void import('../../instance/settings-dialog/settings-dialog').then(async (m) => {
      await this.dialogs.open(m.SettingsDialog);
      await this.nexus.refresh();
    });
  }
}
