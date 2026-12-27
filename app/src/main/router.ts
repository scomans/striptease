// tRPC router for Electron-specific, low-traffic calls (renderer ↔ main): dialogs,
// app settings, instance list and themes. Backend work goes through the MessagePort RPC.
import { initTRPC } from '@trpc/server';
import { observable } from '@trpc/server/observable';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { BrowserWindow, type OpenDialogOptions, app, clipboard, dialog, shell } from 'electron';
import { z } from 'zod';

import type { StartMode, UiPrefs, UpdateEvent } from '../shared/app-api';
import type { Themes } from './protocols';
import type { InstanceStore, SettingsStore } from './store';
import type { TerminalWindow } from './terminal-window';
import type { Updater } from './updater';

const t = initTRPC.create({ isServer: true });

export interface RouterDeps {
  mode: StartMode;
  defaultInstance: string;
  instances: InstanceStore;
  settings: SettingsStore;
  themes: Themes;
  terminalWindow: TerminalWindow;
  updater: Updater;
  focusMainWindow(): void;
  onReport(kind: 'selftest' | 'bench', report: unknown): Promise<void>;
}

export function createRouter(deps: RouterDeps) {
  return t.router({
    ping: t.procedure.query(() => 'pong'),
    appInfo: t.procedure.query(() => ({
      version: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      mode: deps.mode,
      defaultInstance: deps.defaultInstance,
    })),
    pickFolder: t.procedure.input(z.object({ title: z.string().optional() }).optional()).mutation(async ({ input }) => {
      const win = BrowserWindow.getFocusedWindow();
      const opts: OpenDialogOptions = { title: input?.title, properties: ['openDirectory', 'createDirectory'] };
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      return r.canceled ? null : (r.filePaths[0] ?? null);
    }),

    pickFile: t.procedure
      .input(
        z.object({
          title: z.string().optional(),
          filters: z.array(z.object({ name: z.string(), extensions: z.array(z.string()) })).optional(),
        }),
      )
      .mutation(async ({ input }) => {
        const win = BrowserWindow.getFocusedWindow();
        const opts: OpenDialogOptions = { title: input.title, filters: input.filters, properties: ['openFile'] };
        const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
        return r.canceled ? null : (r.filePaths[0] ?? null);
      }),

    /** Opens a documentation link in the system browser (fixed list of hosts). */
    openExternal: t.procedure.input(z.string().url()).mutation(async ({ input }) => {
      const host = new URL(input).hostname;
      const allowed = [
        'docs.anthropic.com',
        'docs.claude.com',
        'code.claude.com',
        'github.com',
        'loot.github.io',
        'opencode.ai',
        'www.nexusmods.com',
        'stepmodifications.org',
      ];
      if (new URL(input).protocol !== 'https:' || !allowed.includes(host)) throw new Error(`not allowed: ${input}`);
      await shell.openExternal(input);
    }),

    /** Shows a folder in the file manager (existing folders only). */
    openFolder: t.procedure.input(z.string()).mutation(async ({ input }) => {
      if (!isAbsolute(input) || !statSync(input, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`not a folder: ${input}`);
      const err = await shell.openPath(input);
      if (err) throw new Error(err);
    }),

    /**
     * Opens a text file (logs, INIs, …) in the user's editor. Only text extensions: the
     * file manager would run anything else (programs, scripts).
     */
    openTextFile: t.procedure.input(z.string()).mutation(async ({ input }) => {
      const ext = input.toLowerCase().split('.').at(-1) ?? '';
      const text = ['log', 'txt', 'ini', 'json', 'xml', 'toml', 'yaml', 'yml', 'md', 'cfg', 'psc', 'csv'];
      if (!isAbsolute(input) || !text.includes(ext) || !statSync(input, { throwIfNoEntry: false })?.isFile())
        throw new Error(`not a text file: ${input}`);
      const err = await shell.openPath(input);
      if (err) throw new Error(err);
    }),

    /** Opens a link the user clicked in the terminal in the system browser. */
    openLink: t.procedure.input(z.string().url()).mutation(async ({ input }) => {
      const protocol = new URL(input).protocol;
      if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`not allowed: ${input}`);
      await shell.openExternal(input);
    }),

    /** Copies text from the terminal (the page's own clipboard access needs a focused window). */
    copyText: t.procedure.input(z.string()).mutation(({ input }) => clipboard.writeText(input)),

    /** Brings the detached terminal to the front. */
    focusTerminalWindow: t.procedure.mutation(() => deps.terminalWindow.focus()),

    /** Brings the main window to the front (the user clicked a notification). */
    focusMainWindow: t.procedure.mutation(() => deps.focusMainWindow()),

    instances: t.router({
      list: t.procedure.query(() => deps.instances.list()),
      add: t.procedure.input(z.string()).mutation(({ input }) => deps.instances.add(input)),
      remove: t.procedure.input(z.string()).mutation(({ input }) => deps.instances.remove(input)),
      opened: t.procedure.input(z.string()).mutation(({ input }) => {
        deps.instances.touch(input);
        deps.settings.update({ lastInstance: input });
      }),
    }),

    settings: t.router({
      get: t.procedure.query(() => deps.settings.get()),
      setTheme: t.procedure.input(z.string()).mutation(({ input }) => deps.settings.update({ theme: input })),
      setAccent: t.procedure
        .input(
          z
            .string()
            .regex(/^#[0-9a-f]{6}$/i)
            .nullable(),
        )
        .mutation(({ input }) => deps.settings.update({ accent: input })),
      setAutoUpdates: t.procedure.input(z.boolean()).mutation(({ input }) => deps.settings.update({ autoUpdates: input })),
      /** Interface preferences; replaced as a whole (the renderer owns the shape). */
      setUi: t.procedure.input(z.record(z.string(), z.unknown())).mutation(({ input }) => deps.settings.update({ ui: input as UiPrefs })),
    }),

    themes: t.router({
      list: t.procedure.query(() => deps.themes.list()),
    }),

    /** App updates from the GitHub releases: check, download (with progress), install and restart. */
    updates: t.router({
      /** Whether this build can update itself (false in development and unpacked builds). */
      applies: t.procedure.query(() => deps.updater.applies()),
      check: t.procedure.mutation(() => deps.updater.check()),
      download: t.procedure.subscription(() =>
        observable<UpdateEvent>((emit) =>
          deps.updater.download((event) => {
            emit.next(event);
            if (event.type !== 'progress') emit.complete();
          }),
        ),
      ),
      install: t.procedure.mutation(() => deps.updater.install()),
    }),

    report: t.procedure
      .input(z.object({ kind: z.enum(['selftest', 'bench']), data: z.unknown() }))
      .mutation(({ input }) => deps.onReport(input.kind, input.data)),
  });
}

export type AppRouter = ReturnType<typeof createRouter>;
