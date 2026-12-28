#!/usr/bin/env node
// Settings written before December 2026 still start this file. It says what to do and fails, so the entry gets removed.
import { fileURLToPath } from 'node:url';

const guide = fileURLToPath(new URL('../../install.md', import.meta.url));
process.stderr.write('The graph\'s own agent tools are gone: agents ask through aify-dashboard, and "Remove the old agent tools" '
  + `in ${guide} says how to take this server out of your settings.\n`);
process.exitCode = 1;
