#!/usr/bin/env node
import { DiskGuard } from '../../core/disk-guard/index.js';
import { defaultDataDir } from '../../core/platform/paths.js';

const args = process.argv.slice(2);
const di = args.indexOf('--dir');
const dir = di >= 0 ? args[di + 1] : defaultDataDir();
const dg = new DiskGuard({ rootDir: dir });
const cleaned = dg.cleanupExpired();
console.log(JSON.stringify({ root: dir, cleaned, status: dg.status() }, null, 2));
