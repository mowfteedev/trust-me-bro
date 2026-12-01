import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';

/** Verify IPC directory is absolute, symlink-free, and strictly owned/mode-restricted. */
export function safeDirectory(directory: string, writable: boolean): void {
  if (!path.isAbsolute(directory) || fs.realpathSync(directory) !== path.resolve(directory)) {
    throw new Error('Invalid directory');
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o022) !== 0) {
    throw new Error('Unsafe directory');
  }
  if (writable && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())) {
    throw new Error('Unsafe request directory');
  }
  if (!writable && config.NODE_ENV !== 'test' && stat.uid !== 0) {
    throw new Error('Unsafe acknowledgement owner');
  }
}

/** Read a small IPC request/acknowledgement file safely without following symlinks. */
export function readBoundedIpcFile(
  filename: string,
  acknowledgement: boolean,
  maxBytes: number,
  errorLabel: string,
): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o022)
      || (acknowledgement && config.NODE_ENV !== 'test' && stat.uid !== 0)) {
      throw new Error(errorLabel);
    }
    return fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
