/** What exporting or importing her data answered. error: not-a-backup, newer-version, bad-file, empty, too-big or a message */
export type BackupResult =
  | { success: true; path: string; files: number }
  | { success: false; cancelled?: boolean; error?: string }
