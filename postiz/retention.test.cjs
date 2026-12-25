'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { basename } = require('node:path');
const { protectedNames, run, POSTS } = require('./retention.cjs');

const hash = n => n.toString(16).padStart(32, '0');
const file = n => hash(n) + '.jpg';

test('old URL, normalized media by ID, thumbnail, shared copy, settings and avatar', () => {
  const posts = [{ attachments: [{ id: 'video', path: file(1) }], settings: { cover: file(5) } }];
  const media = [
    { id: 'copy', path: file(4), thumbnail: file(3) },
    { id: 'video', path: file(2), thumbnail: file(3) },
    { id: 'avatar', path: file(6) },
    { id: 'processing', path: file(7), busy: true },
    { id: 'old', path: file(8) },
  ];
  assert.deepEqual(protectedNames(posts, media, [{ ref: 'avatar' }]),
    new Set([1, 2, 3, 4, 5, 6, 7].map(hash)));
  assert.throws(() => protectedNames([{ attachments: [{ id: 'missing' }] }], [], []));
  assert.throws(() => protectedNames([{ attachments: {} }], [], []));
});

function fixture() {
  const removed = [];
  const queries = [];
  const client = {
    async query(sql) {
      queries.push(sql);
      return sql === POSTS ? { rows: [{ attachments: [{ path: file(1) }] }], rowCount: 1 } : { rows: [] };
    },
  };
  let depth = 0;
  const disk = {
    openSync: () => depth++,
    closeSync: () => depth--,
    readdirSync() {
      if (depth < 4) return [{ name: ['2026', '12', '01'][depth - 1], isDirectory: () => true }];
      return [file(1), file(2), file(3), file(4), 'ignore.jpg', hash(9) + '.html']
        .map(name => ({ name, isFile: () => name !== file(4) }));
    },
    lstatSync: p => ({ isFile: () => true, nlink: 1, mtimeMs: basename(p) === file(2) ? Date.now() : 1 }),
    unlinkSync: p => removed.push(basename(p)),
  };
  return { client, disk, removed, queries };
}

test('dry run lists only expired, unprotected media and never unlinks', async () => {
  const { client, disk, removed, queries } = fixture();
  const result = await run(client, false, disk);
  assert.equal(queries[0], 'BEGIN READ ONLY');
  assert.equal(result.candidates, 1);
  assert.equal(result.protected, 1);
  assert.equal(result.recent, 1);
  assert.deepEqual(removed, []);
});

test('apply locks first, skips symlinks, then releases the locks', async () => {
  const { client, disk, removed, queries } = fixture();
  await run(client, true, disk);
  assert.match(queries[queries.indexOf(POSTS) - 1], /LOCK TABLE .* SHARE MODE NOWAIT/);
  assert.deepEqual(removed, [file(3)]);
  assert.equal(queries.at(-1), 'ROLLBACK');
});

test('a failed database query stops cleanup', async () => {
  const { client, disk, removed } = fixture();
  client.query = async sql => { if (sql === POSTS) throw Error('offline'); };
  await assert.rejects(run(client, true, disk), /offline/);
  assert.deepEqual(removed, []);
});
