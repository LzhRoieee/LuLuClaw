/** The complete built-in tool set registered by the CLI and local UI. */

import type { Tool } from '../types.ts';
import { createEchoTool } from './echo.ts';
import { createReadFileTool } from './read_file.ts';
import { createLsTool } from './ls.ts';
import { createGlobTool } from './glob.ts';
import { createGrepTool } from './grep.ts';
import { createWriteTool } from './write.ts';
import { createEditTool } from './edit.ts';
import { createMultieditTool } from './multiedit.ts';
import { createApplyPatchTool } from './apply_patch.ts';
import { createBashTool } from './bash.ts';
import { createWebfetchTool } from './webfetch.ts';
import { createHistoryQueryTool } from '../context/history.ts';
import { createMountDirectoryTool } from './mount_directory.ts';
import { createListMountCandidatesTool } from './list_mount_candidates.ts';
import { loadMountRoots } from '../mounts.ts';

export interface BuiltinToolOptions {
  readonly mountRoots?: readonly string[];
}

export async function createBuiltinTools(options: BuiltinToolOptions = {}): Promise<readonly Tool[]> {
  const mountRoots = options.mountRoots ?? await loadMountRoots();
  return Object.freeze(
    await Promise.all([
      createEchoTool(),
      createReadFileTool(),
      createLsTool(),
      createGlobTool(),
      createGrepTool(),
      createWriteTool(),
      createEditTool(),
      createMultieditTool(),
      createApplyPatchTool(),
      createMountDirectoryTool(mountRoots),
      createListMountCandidatesTool(mountRoots),
      createBashTool(),
      createWebfetchTool(),
      createHistoryQueryTool(),
    ]),
  );
}