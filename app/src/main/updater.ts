// App updates straight from the GitHub releases of scomans/striptease (no update proxy).
// electron-builder writes the feed (`publish` in electron-builder.yml) into app-update.yml of
// packaged builds; electron-updater reads latest.yml / latest-linux.yml of the newest release,
// downloads the installer and checks it against the sha512 listed there.
import { autoUpdater } from 'electron-updater';

import type { UpdateEvent } from '../shared/app-api';

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;
autoUpdater.allowDowngrade = false;

export class Updater {
  /**
   * @param enabled false in development (no app-update.yml) and in the measuring modes; the
   *   updater then never reports an update.
   */
  constructor(private readonly enabled: boolean) {}

  /**
   * Whether this build can update itself. isUpdaterActive is false for builds that cannot
   * (unpacked folder, a Linux build run outside its AppImage or .deb).
   */
  applies(): boolean {
    return this.enabled && autoUpdater.isUpdaterActive();
  }

  /** The newer version on GitHub, or `null` when this one is the latest (or updates do not apply). */
  async check(): Promise<string | null> {
    if (!this.applies()) return null;
    const result = await autoUpdater.checkForUpdates();
    return result?.isUpdateAvailable ? result.updateInfo.version : null;
  }

  /** Downloads the update found by {@link check}; returns the function that stops reporting. */
  download(emit: (event: UpdateEvent) => void): () => void {
    const onProgress = (progress: { percent: number }) => emit({ type: 'progress', percent: progress.percent / 100 });
    autoUpdater.on('download-progress', onProgress);
    autoUpdater
      .downloadUpdate()
      .then(() => emit({ type: 'downloaded' }))
      .catch((error: unknown) => emit({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
    return () => autoUpdater.off('download-progress', onProgress);
  }

  /** Quits, runs the downloaded installer silently and starts the new version. */
  install(): void {
    autoUpdater.quitAndInstall(true, true);
  }
}
