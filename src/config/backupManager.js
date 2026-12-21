import fs from 'node:fs/promises';
import path from 'node:path';

export function getBackupDir(cwd = process.cwd()) {
  return path.join(cwd, '.quillbot', 'backups');
}

/**
 * Creates a safety backup of a file before editing or modifying it.
 * Preserves historical versions so previous files are never ruined or lost.
 */
export async function createBackup(filePath, cwd = process.cwd()) {
  try {
    // Check if original file exists
    await fs.access(filePath);
  } catch {
    // File doesn't exist yet (e.g. newly created file), no backup needed
    return null;
  }

  try {
    const backupDir = getBackupDir(cwd);
    await fs.mkdir(backupDir, { recursive: true });

    const rel = path.relative(cwd, filePath).replace(/\\/g, '/');
    const safeSlug = (!rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(filePath))
      .replace(/[\/:*?"<>|]+/g, '__')
      .slice(-120);
    const timestamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 17);
    const uniqueSuffix = String(Date.now()).slice(-4) + '_' + Math.floor(Math.random() * 1000).toString().padStart(3, '0');
    const backupFileName = `${safeSlug}.${timestamp}_${uniqueSuffix}.bak`;
    const backupPath = path.join(backupDir, backupFileName);

    await fs.copyFile(filePath, backupPath);

    // Prune older backups for the same file slug (keep latest 25 per slug)
    try {
      const entries = await fs.readdir(backupDir);
      const matching = entries.filter((name) => name.startsWith(`${safeSlug}.`) && name.endsWith('.bak')).sort();
      if (matching.length > 25) {
        const toDelete = matching.slice(0, matching.length - 25);
        await Promise.all(toDelete.map((name) => fs.unlink(path.join(backupDir, name)).catch(() => {})));
      }
    } catch {}

    return backupPath;
  } catch (err) {
    console.error(`[Backup Warning] Could not create backup for ${filePath}: ${err.message}`);
    return null;
  }
}
