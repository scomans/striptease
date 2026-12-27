// Jobs that run one batch after another while new ones can be added at any time.
import { computed, signal } from '@angular/core';

export class JobQueue<J extends { name: string }> {
  readonly waiting = signal<readonly J[]>([]);
  readonly running = signal<readonly J[]>([]);
  readonly busy = computed(() => this.running().length > 0 || this.waiting().length > 0);
  private readonly settled = new Map<string, () => void>();
  private pumping = false;

  /**
   * `next` picks the jobs to run together from the waiting ones (at least one); `work`
   * runs them and reports its own errors.
   */
  constructor(
    private readonly next: (waiting: readonly J[]) => readonly J[],
    private readonly work: (batch: readonly J[]) => Promise<void>,
  ) {}

  /**
   * Adds the jobs whose name is not in the queue yet and returns them, with a promise for
   * when all of them ran or were removed.
   */
  add(jobs: readonly J[]): { added: readonly J[]; done: Promise<unknown> } {
    const added = jobs.filter((j) => !this.state(j.name));
    const done = Promise.all(added.map((j) => new Promise<void>((r) => this.settled.set(j.name, r))));
    this.waiting.update((w) => [...w, ...added]);
    void this.pump();
    return { added, done };
  }

  /** Takes waiting jobs out of the queue (running ones stay) and returns them. */
  remove(names: ReadonlySet<string>): readonly J[] {
    const out = this.waiting().filter((j) => names.has(j.name));
    this.waiting.update((w) => w.filter((j) => !names.has(j.name)));
    this.settle(out);
    return out;
  }

  state(name: string): 'waiting' | 'running' | null {
    if (this.running().some((j) => j.name === name)) return 'running';
    return this.waiting().some((j) => j.name === name) ? 'waiting' : null;
  }

  private settle(jobs: readonly J[]) {
    for (const { name } of jobs) {
      this.settled.get(name)?.();
      this.settled.delete(name);
    }
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    while (this.waiting().length) {
      const batch = this.next(this.waiting());
      this.running.set(batch);
      this.waiting.update((w) => w.filter((j) => !batch.includes(j)));
      // A batch that throws must not stop the ones behind it.
      await this.work(batch).catch((e: unknown) => console.error(e));
      this.running.set([]);
      this.settle(batch);
    }
    this.pumping = false;
  }
}
