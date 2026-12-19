#!/usr/bin/env node
import path from 'node:path';
import { packDirectory, inspectPackage } from '../../core/loader/package.js';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('-'));
const oi = args.indexOf('-o');
const sub = args.indexOf('--out');
const out = oi >= 0 ? args[oi + 1] : sub >= 0 ? args[sub + 1] : null;
if (!dir || !out) {
  console.error('Usage: node tools/mod-packager/pack.js <mod-dir> -o <out.vckpkg>');
  process.exit(2);
}
try {
  const packed = packDirectory(dir, { outputPath: path.resolve(out) });
  const summary = inspectPackage(packed.buffer).summary;
  console.log(JSON.stringify({ ok: true, output: path.resolve(out), size: packed.size, ...summary }, null, 2));
} catch (err) {
  console.error(`${err.code ?? 'ERROR'}: ${err.message}`);
  process.exit(1);
}
