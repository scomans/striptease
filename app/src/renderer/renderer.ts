// M0 renderer: minimal page to exercise both IPC paths. Angular arrives in Phase 1.
import { createTRPCClient } from '@trpc/client';
import { ipcLink } from 'electron-trpc/renderer';

import type { AppRouter } from '../main/router';
import type { BackendApi } from '../shared/backend-api';
import { createClient, type Client } from '../shared/rpc';

const trpc = createTRPCClient<AppRouter>({ links: [ipcLink()] });

function backendPort(): Promise<MessagePort> {
  return new Promise((resolve) => {
    window.addEventListener('message', function handler(e) {
      if (e.data !== 'striptease:backend-port' || !e.ports[0]) return;
      window.removeEventListener('message', handler);
      resolve(e.ports[0]);
    });
  });
}

async function connectBackend(): Promise<Client<BackendApi>> {
  const port = await backendPort();
  port.start();
  return createClient<BackendApi>({
    post: (m) => port.postMessage(m),
    onMessage: (h) => port.addEventListener('message', (e) => h(e.data)),
  });
}

async function timeIt<T>(n: number, fn: () => Promise<T>) {
  await fn(); // warm-up
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await fn();
  return (performance.now() - t0) / n;
}

async function runBenchmarks(backend: Client<BackendApi>, instance: string) {
  const results: Record<string, unknown> = { instance };
  results.addonVersion = await backend.version();
  results.trpcRoundtripMs = await timeIt(300, () => trpc.ping.query());
  results.portRoundtripMs = await timeIt(300, () => backend.version());

  const slices: Record<string, { bytes: number; ms: number; mbPerS: number }> = {};
  for (const [rows, n] of [[100, 300], [10_000, 50], [300_000, 5]] as const) {
    const ms = await timeIt(n, () => backend.benchSlice(rows));
    const bytes = rows * 64;
    slices[`${rows} rows`] = { bytes, ms, mbPerS: bytes / 1e6 / (ms / 1000) };
  }
  results.sliceTransfer = slices;

  // Cancellation: abort a request before its response arrives.
  const ac = new AbortController();
  const aborted = backend.benchSlice(300_000, { signal: ac.signal }).then(
    () => 'resolved',
    (e: Error) => e.name,
  );
  ac.abort();
  results.cancellation = await aborted;

  if (instance) {
    let t0 = performance.now();
    results.treeStats = await backend.treeStats(instance);
    results.treeStatsRoundtripMs = performance.now() - t0;
    t0 = performance.now();
    const skse = await backend.skseReport(instance);
    results.skseRoundtripMs = performance.now() - t0;
    results.skse = { ...skse, plugins: skse.plugins.length };
  }
  results.mcpInfo = await backend.mcpInfo();
  return results;
}

async function main() {
  const out = document.getElementById('out')!;
  const input = document.getElementById('instance') as HTMLInputElement;
  const info = await trpc.appInfo.query();
  input.value = info.defaultInstance;
  const backend = await connectBackend();

  const run = async () => {
    out.textContent = 'running…';
    const results = await runBenchmarks(backend, input.value);
    out.textContent = JSON.stringify(results, null, 2);
    return results;
  };
  document.getElementById('run')!.addEventListener('click', () => void run());
  document.getElementById('pick')!.addEventListener('click', async () => {
    const dir = await trpc.pickFolder.mutate();
    if (dir) input.value = dir;
  });

  if (info.selftest) {
    const results = await run().catch((e: Error) => ({ error: e.message }));
    await trpc.selftestReport.mutate({ ...results, electron: info.electron, platform: info.platform });
  }
}

void main();
