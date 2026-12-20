// Hook for the selftest (`App.runSelftest`): the mod list reports when it has painted its
// first rows, so the shell can measure it without holding the (lazily loaded) page.
import { Injectable } from '@angular/core';

/** What the selftest does with the mod list after the first rows. */
export interface MeasuredList {
  /** Resolves when the rows at the end are loaded. */
  scrollToEndAndWait(): Promise<void>;
}

@Injectable({ providedIn: 'root' })
export class SelftestProbe {
  private resolve?: (list: MeasuredList) => void;

  /** Resolves with the next mod list that paints its first rows. */
  firstRows(): Promise<MeasuredList> {
    return new Promise((resolve) => (this.resolve = resolve));
  }

  /** Called by the mod list once its first rows are in the DOM. */
  firstRowsPainted(list: MeasuredList): void {
    this.resolve?.(list);
    this.resolve = undefined;
  }
}
