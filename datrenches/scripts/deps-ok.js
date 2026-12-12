// Exits 0 when node_modules has exactly the packages package-lock.json asks for, so START.bat can skip "npm ci".
// Only reads two files. Usage: node scripts/deps-ok.js [bot folder]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const packagesIn = (file) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).packages ?? null;
  } catch {
    return null;
  }
};
const list = (packages) => Object.entries(packages)
  .filter(([name, info]) => name && !info.dev && !info.extraneous)
  .map(([name, info]) => `${name}@${info.version}`)
  .sort()
  .join('\n');

const wanted = packagesIn('package-lock.json');
const installed = packagesIn('node_modules/.package-lock.json'); // npm writes this after every install
process.exit(wanted && installed && list(wanted) === list(installed) ? 0 : 1);
