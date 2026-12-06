// App configuration on disk: instance list and settings (PLAN 4.4).
//
// Location: %APPDATA%\striptease (Windows) or ~/.config/striptease (Linux), overridable
// with STRIPTEASE_CONFIG_DIR (tests). Files are written atomically.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { app } from 'electron';

import type { AppSettings, InstanceListItem } from '../shared/app-api';

export function configDir(): string {
  return process.env.STRIPTEASE_CONFIG_DIR ?? join(app.getPath('appData'), 'striptease');
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return { ...fallback, ...(JSON.parse(readFileSync(file, 'utf8')) as T) };
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(configDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

interface InstanceEntry {
  path: string;
  addedAt: number;
  lastOpened?: number;
}

interface InstancesFile {
  version: 1;
  instances: InstanceEntry[];
}

const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

/** Known instances. Entries are references only; removing one never touches the folder. */
export class InstanceStore {
  private readonly file = join(configDir(), 'instances.json');
  private data: InstancesFile = readJson<InstancesFile>(this.file, { version: 1, instances: [] });

  list(): InstanceListItem[] {
    return this.data.instances.map((e) => ({ ...e, valid: existsSync(join(e.path, 'ModOrganizer.ini')) }));
  }

  add(path: string): InstanceListItem[] {
    const abs = resolve(path);
    if (!existsSync(join(abs, 'ModOrganizer.ini'))) throw new Error(`No ModOrganizer.ini in ${abs}`);
    if (!this.data.instances.some((e) => samePath(e.path, abs))) {
      this.data.instances.push({ path: abs, addedAt: Date.now() });
      this.save();
    }
    return this.list();
  }

  remove(path: string): InstanceListItem[] {
    this.data.instances = this.data.instances.filter((e) => !samePath(e.path, path));
    this.save();
    return this.list();
  }

  touch(path: string): void {
    const e = this.data.instances.find((i) => samePath(i.path, path));
    if (!e) return;
    e.lastOpened = Date.now();
    this.save();
  }

  private save() {
    writeJson(this.file, this.data);
  }
}

const defaultSettings: AppSettings = { theme: 'dark', accent: null, lastInstance: null };

export class SettingsStore {
  private readonly file = join(configDir(), 'settings.json');
  private data: AppSettings = { ...defaultSettings, ...readJson<Partial<AppSettings>>(this.file, {}) };

  get(): AppSettings {
    return { ...this.data };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    this.data = { ...this.data, ...patch };
    writeJson(this.file, this.data);
    return this.get();
  }
}
