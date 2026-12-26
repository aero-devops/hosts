import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * The hub's data file: registered hosts, the digests of their credentials,
 * and what each one last reported. Writes go to a temporary file that then
 * replaces the old one, so a crash never leaves half a file. Writes are
 * serialized, and a file of a newer format is refused instead of rewritten.
 */
export function createFileStore(filePath) {
  let queue = Promise.resolve();
  return {
    filePath,
    async load() {
      let text;
      try { text = await readFile(filePath, 'utf8'); }
      catch (error) {
        if (error.code === 'ENOENT') return { version: 1, hosts: [] };
        throw new Error(`Could not read ${filePath}: ${error.message}`);
      }
      let document;
      try { document = JSON.parse(text); }
      catch (error) { throw new Error(`${filePath} is not valid JSON: ${error.message}`); }
      if (!document || document.version !== 1 || !Array.isArray(document.hosts)) throw new Error(`${filePath} is not an Aero Hosts data file of version 1`);
      return document;
    },
    save(document) {
      const body = `${JSON.stringify(document, null, 2)}\n`;
      queue = queue.catch(() => {}).then(async () => {
        await mkdir(dirname(filePath), { recursive: true });
        const temporary = `${filePath}.${process.pid}.tmp`;
        await writeFile(temporary, body, { mode: 0o600 });
        await rename(temporary, filePath);
      });
      return queue;
    },
  };
}

/** A store that keeps everything in memory, for tests and the demo. */
export function createMemoryStore(initial = { version: 1, hosts: [] }) {
  let document = structuredClone(initial);
  return {
    filePath: null,
    async load() { return structuredClone(document); },
    async save(next) { document = structuredClone(next); },
    read: () => structuredClone(document),
  };
}
