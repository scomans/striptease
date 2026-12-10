// Timeline of a profile (PLAN Phase 9, Modlist History): change sets (proposed, decided)
// and tools started from the app, newest first. Pure merge, no view code.
import type { ChangeSet, ToolRun } from '../../../shared/backend-api';

export interface TimelineEntry {
  /** Unix ms. */
  at: number;
  kind: 'change' | 'tool';
  title: string;
  /** Short status line: who and what happened. */
  detail: string;
  /** Needs attention: failed or rejected. */
  bad: boolean;
}

/** Entries of one profile (runs and change sets of other profiles are left out). */
export function buildTimeline(sets: ChangeSet[], runs: ToolRun[], profile: string): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  for (const c of sets) {
    if (c.profile !== profile) continue;
    out.push({ at: c.createdAt, kind: 'change', title: c.title, detail: `proposed by ${c.actor}`, bad: false });
    if (c.decidedAt != null && c.status !== 'pending' && c.status !== 'queued') {
      out.push({
        at: c.decidedAt,
        kind: 'change',
        title: c.title,
        detail: `${c.status}${c.decidedBy ? ` by ${c.decidedBy}` : ''}`,
        bad: c.status === 'failed' || c.status === 'rejected',
      });
    }
  }
  for (const r of runs) {
    if (r.profile !== profile) continue;
    out.push({ at: r.startedAt, kind: 'tool', title: r.title, detail: `started by ${r.by}`, bad: false });
    if (r.status === 'failed') {
      out.push({ at: r.finishedAt ?? r.startedAt, kind: 'tool', title: r.title, detail: r.error ?? 'failed', bad: true });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}
