// Builds app.js (used by the website) and the www/ folder (used by the Android app).
import { build } from 'esbuild';
import { mkdirSync, copyFileSync } from 'node:fs';

await build({
  entryPoints: ['src/main.js'],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2020'],
  outfile: 'app.js',
  legalComments: 'none'
});

mkdirSync('www', { recursive: true });
for (const f of ['index.html', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png']) copyFileSync(f, `www/${f}`);
console.log('Built app.js and www/');
