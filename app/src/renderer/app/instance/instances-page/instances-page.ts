// Instance selection: known instances, add existing, create a new portable one.
import { Dialog } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, inject, output, signal } from '@angular/core';

import type { InstanceListItem } from '../../../../shared/app-api';
import type { InstanceInfo } from '../../../../shared/backend-api';
import { CreateInstanceDialog } from '../create-instance-dialog/create-instance-dialog';
import { Backend, Trpc } from '../../shell/services';

interface Row extends InstanceListItem {
  info?: InstanceInfo;
  error?: string;
}

@Component({
  selector: 'st-instances-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './instances-page.html',
  styleUrl: './instances-page.css',
})
export class InstancesPage {
  private readonly trpc = inject(Trpc).client;
  private readonly backend = inject(Backend);
  private readonly dialog = inject(Dialog);

  readonly open = output<string>();
  readonly rows = signal<Row[]>([]);
  readonly error = signal('');

  constructor() {
    void this.reload();
  }

  async reload(list?: InstanceListItem[]) {
    const items = list ?? (await this.trpc.instances.list.query());
    this.rows.set(items);
    const backend = await this.backend.ready;
    const rows = await Promise.all(
      items.map(async (i): Promise<Row> => {
        if (!i.valid) return i;
        try {
          return { ...i, info: await backend.instanceInfo(i.path) };
        } catch (e) {
          return { ...i, error: (e as Error).message };
        }
      }),
    );
    this.rows.set(rows);
  }

  title(row: Row): string {
    const parts = row.path.split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? row.path;
  }

  formatDate(ms: number): string {
    return new Date(ms).toLocaleString();
  }

  async addExisting() {
    this.error.set('');
    const dir = await this.trpc.pickFolder.mutate({ title: 'Select an MO2 instance folder' });
    if (!dir) return;
    try {
      await this.reload(await this.trpc.instances.add.mutate(dir));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async remove(row: Row) {
    if (!confirm(`Remove "${this.title(row)}" from the list?\nThe folder itself is not deleted.`)) return;
    await this.reload(await this.trpc.instances.remove.mutate(row.path));
  }

  createNew() {
    const ref = this.dialog.open<string>(CreateInstanceDialog, { hasBackdrop: true, backdropClass: 'cdk-overlay-dark-backdrop' });
    ref.closed.subscribe((dir) => {
      if (dir) void this.reload();
    });
  }
}
