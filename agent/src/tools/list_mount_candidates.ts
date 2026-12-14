/** Safely list the mount allowlist roots and their first-level directories. */

import type { JsonValue, Tool } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields } from './args.ts';
import { listMountCandidates } from '../mounts.ts';

const SCHEMA = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

function parse(args: JsonValue): void {
  const object = asObject(args, 'list_mount_candidates');
  ensureFields(object, 'list_mount_candidates', [], []);
}

export async function createListMountCandidatesTool(
  roots: readonly string[],
): Promise<Tool> {
  const description = await loadToolDescription(new URL('./list_mount_candidates.txt', import.meta.url));
  return Object.freeze({
    name: 'list_mount_candidates',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue): Promise<string> {
      parse(args);
      const candidates = await listMountCandidates(roots);
      if (candidates.length === 0) return 'No mount roots are configured';
      return candidates.map((candidate) =>
        `${candidate.kind === 'root' ? 'root' : 'dir'} ${candidate.name} — ${candidate.path}`,
      ).join('\n');
    },
  });
}