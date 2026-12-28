// Build src/client into the single DSH ModuleLoader factory artifact.
//   node scripts/build-client.mjs         写回 lib/client.js
//   node scripts/build-client.mjs --check 只检查产物是否与源码一致
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = path.join(root, 'lib', 'client.js');
const checkOnly = process.argv.includes('--check');

const result = await build({
  absWorkingDir: root,
  entryPoints: ['src/client/index.js'],
  bundle: true,
  minify: true,
  keepNames: true,
  write: false,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
  loader: { '.css': 'text' },
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'warning',
});

const bundle = result.outputFiles[0].text.replace(/\r\n/g, '\n').trimEnd();
// The minifier may emit literal line breaks in template strings. Adding
// indentation to each line would change the client's parsing of multiline text.
const output = [
  '/* Generated from src/client by scripts/build-client.mjs. Do not edit directly. */',
  'window.__ModuleLoader__.load({',
  '  id: "research-dispatch",',
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  bundle,
  '    return module.exports.createFactory(require);',
  '  },',
  '});',
  '',
].join('\n');

const current = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8').replace(/\r\n/g, '\n') : '';
if (checkOnly) {
  if (current !== output) {
    console.error('lib/client.js 与 src/client 不一致；请运行 npm run build:client 后复验。');
    process.exitCode = 1;
  } else {
    console.log('lib/client.js 与 src/client 一致。');
  }
} else {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, output);
  console.log('已生成 lib/client.js（' + Buffer.byteLength(output) + ' bytes）。');
}
