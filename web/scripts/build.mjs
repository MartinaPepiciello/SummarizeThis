// Copies the code the web app shares with the extension into public/lib (served to the phone).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const web = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const repo = path.dirname(web);
const out = path.join(web, 'public', 'lib');
fs.mkdirSync(out, { recursive: true });
for (const f of ['gemini.js', 'models.js', 'prompt.js', 'markdown.js', 'tts.js', 'player.js']) {
  fs.copyFileSync(path.join(repo, 'lib', f), path.join(out, f));
}
fs.copyFileSync(path.join(repo, 'sidepanel.css'), path.join(out, 'base.css'));
// Stamp the service worker so phones pick up new versions.
const version = JSON.parse(fs.readFileSync(path.join(repo, 'manifest.json'), 'utf8')).version;
const sw = path.join(web, 'public', 'sw.js');
fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(/const VERSION = '[^']*'/, `const VERSION = '${version}-${Date.now()}'`));
console.log(`Copied shared code into public/lib (extension v${version}).`);
