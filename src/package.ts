import { existsSync, readFileSync } from 'node:fs';

/** Name and version from the package.json above a module. */
export function readPackage(module: string): { name: string; version: string } {
  for (let folder = new URL('.', module); ; folder = new URL('..', folder)) {
    const file = new URL('package.json', folder);
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, 'utf8')) as { name: string; version: string };
    }
    if (new URL('..', folder).href === folder.href) {
      throw new Error(`No package.json above ${module}`);
    }
  }
}
