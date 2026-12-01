#!/usr/bin/env node
import { run } from './cli.ts';
import { processHost } from './host.ts';

export const CLI_NAME = 'temrax';

if (import.meta.main) process.exitCode = await run(process.argv.slice(2), processHost());
