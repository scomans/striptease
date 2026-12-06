// Loads the Rust addon. Types mirror crates/striptease-napi (generated .d.ts in Phase 1).
import { join } from 'node:path';

import type { SkseReport, TreeStats } from '../shared/backend-api';

export interface Native {
  version(): string;
  instanceSummary(dir: string): unknown;
  treeStats(dir: string, profile?: string | null): TreeStats;
  skseReport(dir: string, profile?: string | null): SkseReport;
  benchSlice(rows: number): Buffer;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const native: Native = require(join(__dirname, '..', 'native', 'striptease.node'));
