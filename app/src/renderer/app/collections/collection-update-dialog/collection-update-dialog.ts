// What a new revision of an installed collection changes; the user takes or declines each.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { CollectionAction, CollectionChange, CollectionChanges, CollectionView } from '../../../../shared/collections';
import { formatSize } from '../../shell/format';

export interface UpdateData {
  collection: CollectionView;
  found: CollectionChanges;
}

const GROUPS: { action: CollectionAction; title: string; hint: string }[] = [
  {
    action: 'conflict',
    title: 'Your own or changed by you, and new in the collection',
    hint: 'Ticked: the collection’s version replaces yours. Not ticked: yours stays.',
  },
  { action: 'replace', title: 'New versions', hint: '' },
  { action: 'reinstall', title: 'Installed with other choices', hint: 'The same file, nothing to download.' },
  { action: 'install', title: 'New mods', hint: 'Optional ones are not ticked.' },
  { action: 'remove', title: 'No longer in the collection', hint: 'Not ticked: the mod stays as one of your own.' },
];

/** Closes with the keys of the declined changes. */
@Component({
  selector: 'st-collection-update-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './collection-update-dialog.html',
  styleUrl: './collection-update-dialog.css',
})
export class CollectionUpdateDialog {
  readonly ref = inject<DialogRef<string[]>>(DialogRef);
  readonly data = inject<UpdateData>(DIALOG_DATA);
  readonly size = formatSize;
  private readonly changes = this.data.found.changes.filter((c) => c.action !== 'keep');
  readonly kept = this.data.found.changes.length - this.changes.length;
  readonly groups = GROUPS.map((g) => ({ ...g, changes: this.changes.filter((c) => c.action === g.action) })).filter(
    (g) => g.changes.length,
  );
  readonly declined = signal<ReadonlySet<string>>(
    new Set(this.changes.filter((c) => c.action === 'conflict' || (c.action === 'install' && c.optional)).map((c) => c.key)),
  );
  readonly bytes = computed(() =>
    this.changes
      .filter((c) => c.action !== 'reinstall' && c.action !== 'remove' && !this.declined().has(c.key))
      .reduce((sum, c) => sum + (c.size ?? 0), 0),
  );

  take(c: CollectionChange, on: boolean) {
    const next = new Set(this.declined());
    if (on) next.delete(c.key);
    else next.add(c.key);
    this.declined.set(next);
  }

  versions(c: CollectionChange): string {
    if (c.from && c.to && c.from !== c.to) return `${c.from} → ${c.to}`;
    return c.to || c.from || '';
  }

  ok() {
    this.ref.close([...this.declined()]);
  }
}
