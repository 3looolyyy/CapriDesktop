/** What exporting or importing her data answered. error: not-a-backup, newer-version, bad-file, empty, too-big or a message */
/** What the Minecraft mod button answered */
export type ModInstallResult =
  | { ok: true; profile: string; gameDir: string; loader: string; files: string[] }
  | { ok: false; reason: 'no-launcher' | 'network' | 'write'; detail?: string }

export type BackupResult =
  | { success: true; path: string; files: number }
  | { success: false; cancelled?: boolean; error?: string }
