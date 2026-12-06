// tRPC router for Electron-specific, low-traffic calls (renderer ↔ main).
import { initTRPC } from '@trpc/server';
import { app, dialog } from 'electron';
import { z } from 'zod';

const t = initTRPC.create({ isServer: true });

export interface RouterDeps {
  selftest: boolean;
  defaultInstance: string;
  onSelftestReport(report: unknown): Promise<void>;
}

export function createRouter(deps: RouterDeps) {
  return t.router({
    ping: t.procedure.query(() => 'pong'),
    appInfo: t.procedure.query(() => ({
      version: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      selftest: deps.selftest,
      defaultInstance: deps.defaultInstance,
    })),
    pickFolder: t.procedure.mutation(async () => {
      const r = await dialog.showOpenDialog({ properties: ['openDirectory'] });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    }),
    selftestReport: t.procedure.input(z.unknown()).mutation(({ input }) => deps.onSelftestReport(input)),
  });
}

export type AppRouter = ReturnType<typeof createRouter>;
