// The sample data is public and is shown in demos, screenshots and videos: it must name nobody's real machines, containers,
// addresses, home directories or projects. A hit here means: use a neutral name (demo-*, example-*, host-a, node-a, small-model).
// This file holds general patterns only. To check for your own names too, keep them in a file OUTSIDE the repo, one per
// line, and run:  NEUTRAL_DENYLIST=/path/to/names node --test tests/neutral-sample-data.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const DEV = new URL('../dev/', import.meta.url);
const PRIVATE = [
  ['a home directory', /\/home\/(?!user\b)\w+|\/Users\/\w+/],
  ['a private address', /\b(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+\b/],
  ['a numbered machine', /\b(spark|gpu-?box|server|workstation|nas)-?\d+\b/i],
  ['an exact graphics card', /\b(RTX|GTX|GeForce|Quadro|Radeon)\b/],
  ['an e-mail address', /[\w.+-]+@(?!example\.)[\w-]+\.(com|net|org|io)\b/],
  ['a GPU id', /\bGPU-[0-9a-f]{8}/],
];

function hits(rules) {
  const out = [];
  for (const f of readdirSync(DEV).filter((n) => n.endsWith('.mjs'))) {
    readFileSync(new URL(f, DEV), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        for (const [what, re] of rules) {
          const m = line.match(re);
          if (m) out.push(`${f}:${i + 1} ${what}: ${m[0]}`);
        }
      });
  }
  return out;
}

test('sample data carries neutral names only', () => {
  assert.deepEqual(hits(PRIVATE), []);
});

test('sample data has none of your own names', { skip: !process.env.NEUTRAL_DENYLIST && 'set NEUTRAL_DENYLIST to a file of names' }, () => {
  const names = readFileSync(process.env.NEUTRAL_DENYLIST, 'utf8')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  assert.ok(names.length > 0, 'the list is empty');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.deepEqual(hits(names.map((n) => ['your name', new RegExp(`(?<![\\w-])${esc(n)}(?![\\w-])`, 'i')])), []);
});
