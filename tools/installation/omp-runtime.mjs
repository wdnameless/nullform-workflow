import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashContent } from './config.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const modules = [
  'changed-scope.mjs', 'workflow/agent-roles.mjs', 'workflow/config.mjs', 'workflow/working-context.mjs', 'workflow/overhead.mjs',
  'workflow/auto-check.mjs', 'workflow/outcome-history.mjs', 'workflow/automatic-checks.mjs',
  'workflow/adaptive-extension.js', 'omp-automatic.mjs',
];

export function prepareOmpRuntime(hostHome, prior = {}) {
  const extensions = join(hostHome, 'extensions');
  const directory = join(extensions, 'nullform-adaptive');
  for (const path of [extensions, directory, join(directory, 'workflow')]) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Unsafe OMP extension directory or link');
  }
  if (lstatSync(join(directory, 'index.ts'), { throwIfNoEntry: false })) throw new Error('OMP extension entry collision');
  return modules.map(name => {
    const path = join(directory, name === 'omp-automatic.mjs' ? 'index.js' : name);
    const content = readFileSync(join(source, name), 'utf8');
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isFile() || existing.nlink > 1) throw new Error('Unsafe OMP extension file or link');
      const current = hashContent(readFileSync(path));
      if (current !== (prior[path] ?? hashContent(content))) throw new Error(`Modified or unowned OMP extension: ${name}`);
    } else if (prior[path]) {
      throw new Error(`Previously owned OMP extension was removed: ${name}; refusing to reactivate`);
    }
    return [path, content];
  });
}
