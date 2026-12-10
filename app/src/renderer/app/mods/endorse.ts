// Endorsing Nexus mods: the user's endorsements are fetched once per instance, and one
// button (`st-endorse`) serves mod details, downloads and tools. Only on the user's click.
import { ChangeDetectionStrategy, Component, Injectable, computed, effect, inject, input, signal, untracked } from '@angular/core';

import { Nexus } from '../downloads/nexus-service';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

@Injectable({ providedIn: 'root' })
export class Endorsements {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  private readonly nexus = inject(Nexus);
  /** Nexus mod id → `Endorsed` / `Abstained` (missing: undecided). */
  readonly state = signal<Record<number, string>>({});
  readonly busy = signal<ReadonlySet<number>>(new Set());
  readonly error = signal('');
  /** A Nexus API key is set up (otherwise the button is hidden). */
  readonly available = computed(() => !!this.nexus.status()?.hasKey);
  private loadedFor: number | undefined;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      const ok = this.available();
      if (s && ok && s.handle !== this.loadedFor) {
        this.loadedFor = s.handle;
        untracked(() => void this.load());
      }
    });
  }

  async load(): Promise<void> {
    const h = this.ws.session()?.handle;
    if (h === undefined) return;
    try {
      this.state.set(await (await this.backend.ready).nexusEndorsements(h));
    } catch {
      // No key or Nexus not reachable: every button starts as "Endorse".
    }
  }

  endorsed(modId: number): boolean {
    return this.state()[modId] === 'Endorsed';
  }

  async toggle(modId: number, name: string): Promise<void> {
    const h = this.ws.session()?.handle;
    if (h === undefined) return;
    const endorse = !this.endorsed(modId);
    if (!endorse && !confirm(`Withdraw your endorsement of ${name}?`)) return;
    this.error.set('');
    this.busy.update((b) => new Set(b).add(modId));
    try {
      const status = await (await this.backend.ready).nexusEndorseId(h, modId, endorse);
      const s = status.toLowerCase();
      const now = s.includes('abstain') ? 'Abstained' : s.includes('endorse') ? 'Endorsed' : endorse ? 'Endorsed' : 'Abstained';
      this.state.update((m) => ({ ...m, [modId]: now }));
    } catch (e) {
      const msg = (e as Error).message;
      this.error.set(msg);
      alert(`Nexus did not accept this: ${msg}`);
    } finally {
      this.busy.update((b) => {
        const n = new Set(b);
        n.delete(modId);
        return n;
      });
    }
  }
}

/** Endorse button for a Nexus mod (hidden without a Nexus account). */
@Component({
  selector: 'st-endorse',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (e.available() && modId()) {
      <button
        type="button"
        class="st-button endorse"
        [class.ghost]="!e.endorsed(modId()!)"
        [class.on]="e.endorsed(modId()!)"
        [class.pop]="pop()"
        [attr.aria-label]="e.endorsed(modId()!) ? 'Endorsed' : 'Endorse'"
        [disabled]="e.busy().has(modId()!)"
        [title]="e.endorsed(modId()!) ? 'You endorsed this on Nexus; click to withdraw' : 'Endorse ' + name() + ' on Nexus Mods'"
        (click)="$event.stopPropagation(); toggle()"
      >
        <svg class="thumb" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
          <path
            fill="currentColor"
            d="M2 21h4V9H2v12zm20-11a2 2 0 0 0-2-2h-6.3l1-4.6v-.3c0-.4-.2-.8-.4-1.1L13.2 1 6.6 7.6C6.2 7.9 6 8.4 6 9v10a2 2 0 0 0 2 2h9c.8 0 1.5-.5 1.8-1.2l3-7.1c.1-.2.2-.5.2-.7v-2z"
          />
        </svg>
        <span class="text">Endorse</span>
      </button>
    }
  `,
  styles: `
    .endorse {
      white-space: nowrap;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .thumb {
      flex: none;
    }
    .endorse.on:not(.pop) {
      color: var(--st-color-success);
      gap: 0;
    }
    /* Endorsed: only the thumb stays. */
    .text {
      display: inline-block;
      max-width: 8em;
      overflow: hidden;
      transition:
        max-width 0.3s ease,
        opacity 0.2s ease;
    }
    .on:not(.pop) .text {
      max-width: 0;
      opacity: 0;
    }
    /* Played once after a successful endorsement. */
    .pop .thumb {
      animation: thumb-pop 0.6s ease-out;
    }
    .pop::after {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      box-shadow: 0 0 0 0 var(--st-color-success);
      animation: ring 0.6s ease-out;
      pointer-events: none;
    }
    .endorse {
      position: relative;
    }
    @keyframes thumb-pop {
      0% {
        transform: scale(1) rotate(0);
      }
      30% {
        transform: scale(1.6) rotate(-18deg);
      }
      60% {
        transform: scale(0.9) rotate(6deg);
      }
      100% {
        transform: scale(1) rotate(0);
      }
    }
    @keyframes ring {
      from {
        box-shadow: 0 0 0 0 color-mix(in srgb, var(--st-color-success) 60%, transparent);
      }
      to {
        box-shadow: 0 0 0 8px transparent;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .pop .thumb,
      .pop::after,
      .text {
        animation: none;
        transition: none;
      }
    }
  `,
})
export class EndorseButton {
  readonly e = inject(Endorsements);
  readonly modId = input<number | null | undefined>(null);
  readonly name = input('this mod');
  /** The endorsement just went through: play the animation once. */
  readonly pop = signal(false);

  async toggle(): Promise<void> {
    const id = this.modId();
    if (!id) return;
    const was = this.e.endorsed(id);
    await this.e.toggle(id, this.name());
    if (!was && this.e.endorsed(id)) {
      this.pop.set(true);
      setTimeout(() => this.pop.set(false), 700);
    }
  }
}
