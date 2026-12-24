import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import adaptive from './workflow/adaptive-extension.js';

export default function automatic(pi) {
  if (process.env.NULLFORM_RUNTIME) return;
  const data = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'nullform');
  adaptive(pi, { profile: 'guided', nativeTools: true, domains: [], data });
}
