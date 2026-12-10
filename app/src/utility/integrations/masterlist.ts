// LOOT masterlist and prelude: downloaded on request into the app's config folder.
//
// The branch matches the libloot version in crates/data/striptease-loot (METADATA_BRANCH).
// Nothing is downloaded automatically; the UI offers the download and shows its age.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { MasterlistStatus } from '../../shared/backend-api';
import { configDir, writeAtomic } from '../paths';

const BRANCH = 'v0.29';

function urls(vr: boolean) {
  const repo = vr ? 'skyrimvr' : 'skyrimse';
  return {
    masterlist: `https://raw.githubusercontent.com/loot/${repo}/${BRANCH}/masterlist.yaml`,
    prelude: `https://raw.githubusercontent.com/loot/prelude/${BRANCH}/prelude.yaml`,
  };
}

export function masterlistDir(vr: boolean): string {
  return join(configDir(), 'loot', vr ? 'skyrimvr' : 'skyrimse');
}

export function masterlistFiles(vr: boolean): { masterlist?: string; prelude?: string } {
  const dir = masterlistDir(vr);
  const masterlist = join(dir, 'masterlist.yaml');
  const prelude = join(dir, 'prelude.yaml');
  return {
    masterlist: existsSync(masterlist) ? masterlist : undefined,
    prelude: existsSync(prelude) ? prelude : undefined,
  };
}

export function masterlistStatus(vr: boolean): MasterlistStatus {
  const dir = masterlistDir(vr);
  let updatedAt: number | null = null;
  try {
    updatedAt = (JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as { updatedAt: number }).updatedAt;
  } catch {
    // never downloaded
  }
  return { dir, present: !!masterlistFiles(vr).masterlist, updatedAt, source: urls(vr).masterlist };
}

async function download(url: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

export async function updateMasterlist(vr: boolean): Promise<MasterlistStatus> {
  const u = urls(vr);
  const [masterlist, prelude] = await Promise.all([download(u.masterlist), download(u.prelude)]);
  // Sanity check before replacing a working copy with an error page.
  if (!masterlist.includes('plugins:')) throw new Error('downloaded masterlist looks invalid');
  const dir = masterlistDir(vr);
  writeAtomic(join(dir, 'masterlist.yaml'), masterlist);
  writeAtomic(join(dir, 'prelude.yaml'), prelude);
  writeAtomic(join(dir, 'meta.json'), JSON.stringify({ updatedAt: Date.now(), branch: BRANCH }));
  return masterlistStatus(vr);
}
