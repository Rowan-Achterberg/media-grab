import { build } from 'esbuild';
import { mkdirSync, copyFileSync } from 'fs';

mkdirSync('dist', { recursive: true });
await build({
  entryPoints: ['src/renderer/app.jsx'],
  bundle: true,
  minify: true,
  outfile: 'dist/app.js',
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
});
copyFileSync('src/renderer/index.html', 'dist/index.html');
copyFileSync('src/renderer/styles.css', 'dist/styles.css');
