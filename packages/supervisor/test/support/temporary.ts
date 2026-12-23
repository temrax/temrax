import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * The temporary folder by its real name. macOS names it through the link `/var`, and Temrax refuses
 * or resolves a folder that is reached through a link.
 */
export const temporary = (): string => realpathSync.native(tmpdir());
