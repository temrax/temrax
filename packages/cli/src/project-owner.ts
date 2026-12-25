import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { administratorsOwnProject, processElevation } from '@temrax/supervisor/host';

export function projectOwnerAdvice(platform: NodeJS.Platform, root: string): string | null {
  if (
    platform !== 'win32' ||
    !existsSync(join(root, '.git')) ||
    !administratorsOwnProject(root) ||
    processElevation() !== 'not_elevated'
  )
    return null;
  return 'This project belongs to the group Administrators. Clone it again in a normal terminal and keep this folder until your work is moved.';
}
