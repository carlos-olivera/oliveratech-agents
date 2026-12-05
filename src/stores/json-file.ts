import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Minimal JSON persistence for single-process use (CLI and scheduled jobs). Writes are atomic
 * (temp file + rename) and owner-only (0600): runtime state may contain conversation text.
 */
export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export function safeFileName(id: string): string {
  if (!/^[A-Za-z0-9_.-]{1,120}$/.test(id) || id.startsWith('.')) throw new Error('Invalid id');
  return id;
}
