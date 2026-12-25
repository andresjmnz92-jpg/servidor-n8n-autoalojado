'use strict';

const fs = require('node:fs');
const path = require('node:path');
const HOUR = 3600000;
const filePattern = /^[0-9a-f]{32,64}\.(?:jpe?g|png|gif|webp|avif|bmp|tiff?|mp4)$/;
const directories = [/^\d{4}$/, /^(?:0[1-9]|1[012])$/, /^(?:0[1-9]|[12]\d|3[01])$/];

// Postiz v1.47 stores attachments as JSON text. Keep the entire thread if
// any member is pending, recurring, recently published or uncertain.
const POSTS = `
  WITH protected AS (
    SELECT DISTINCT "group" FROM "Post"
    WHERE state <> 'PUBLISHED' OR "intervalInDays" IS NOT NULL
       OR "publishedAt" IS NULL OR "publishedAt" >= $1 OR "publishDate" >= $1
  )
  SELECT image::jsonb AS attachments, settings::jsonb AS settings, content, title, description
  FROM "Post" JOIN protected USING ("group")`;

const MEDIA = `
  SELECT id, path, thumbnail, name,
         (status <> 'ready' OR "createdAt" >= $1 OR "updatedAt" >= $1) AS busy
  FROM "Media"`;

// Other consumers of the same uploads volume, including avatars.
const OTHER = `
  SELECT "pictureId" AS ref FROM "User"
  UNION ALL SELECT "pictureId" FROM "OAuthApp"
  UNION ALL SELECT "logoId" FROM "SocialMediaAgency"
  UNION ALL SELECT picture FROM "Integration"
  UNION ALL SELECT image FROM "Mentions"
  UNION ALL SELECT concat_ws(' ', url, thumbnail) FROM "Clipping"
  UNION ALL SELECT concat_ws(' ', "mediaId", path, thumbnail) FROM "ClippingClip"
  UNION ALL SELECT data::text FROM "Automation"
  UNION ALL SELECT content FROM "Sets"
  UNION ALL SELECT content FROM "Signatures"
  UNION ALL SELECT content FROM "Comments"
  UNION ALL SELECT content FROM "Messages"
  UNION ALL SELECT content FROM "AutoPost"`;

function protectedNames(posts, media, others) {
  const byId = new Map(media.map(m => [m.id, m]));
  const keep = new Set();
  const refs = JSON.stringify([posts, others]);
  for (const hash of refs.match(/[0-9a-f]{32,64}/gi) || []) keep.add(hash.toLowerCase());
  for (const { attachments } of posts) {
    if (attachments == null) continue;
    if (!Array.isArray(attachments)) throw Error('Unknown attachment list');
    for (const item of attachments) {
      if (!byId.has(item?.id) && !(typeof item?.path === 'string' && item.path.trim())) {
        throw Error('Unresolved attachment');
      }
    }
  }
  // Postiz may resolve by ID to a newly normalized file at publish time.
  // Protect both versions and any thumbnails shared between media records.
  const links = new Map();
  for (const m of media) {
    const names = [m.path, m.thumbnail, m.name].flatMap(s => s?.match(/[a-f0-9]{32,64}/g) || []);
    const referenced = m.busy || refs.includes(m.id);
    for (const name of names) {
      if (!links.has(name)) links.set(name, new Set());
      for (const linked of names) links.get(name).add(linked);
      if (referenced) keep.add(name);
    }
  }
  for (const name of keep) {
    for (const linked of links.get(name) || []) keep.add(linked);
  }
  return keep;
}

function scan(root, cutoff, keep, apply, disk) {
  const counts = { files: 0, recent: 0, protected: 0, candidates: 0, deleted: 0 };
  // Pin each directory on Linux so a symlink swap cannot redirect an unlink.
  function visit(dir, parts) {
    const fd = disk.openSync(dir, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const base = '/proc/self/fd/' + fd;
      for (const entry of disk.readdirSync(base, { withFileTypes: true })) {
        const name = entry.name;
        const file = path.join(base, name);
        if (parts.length < directories.length) {
          if (entry.isDirectory() && directories[parts.length].test(name)) visit(file, [...parts, name]);
          continue;
        }
        if (!entry.isFile() || !filePattern.test(name)) continue;
        const stat = disk.lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1) continue;
        counts.files++;
        if (stat.mtimeMs >= cutoff) { counts.recent++; continue; }
        if (keep.has(name.split('.')[0])) { counts.protected++; continue; }
        counts.candidates++;
        if (!apply) {
          console.log('Would delete', path.join(root, ...parts, name));
          continue;
        }
        const now = disk.lstatSync(file);
        if (now.ino !== stat.ino || now.ctimeMs !== stat.ctimeMs) throw Error('Upload changed');
        disk.unlinkSync(file);
        counts.deleted++;
      }
    } finally {
      disk.closeSync(fd);
    }
  }
  visit(root, []);
  return counts;
}

async function run(client, apply, disk = fs) {
  await client.query(apply ? 'BEGIN' : 'BEGIN READ ONLY');
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    if (apply) {
      // Never race an in-flight edit. Skip this cycle if the tables are busy.
      await client.query('LOCK TABLE "Post", "Media" IN SHARE MODE NOWAIT');
    }
    const cutoff = new Date(Date.now() - 72 * HOUR);
    const posts = await client.query(POSTS, [cutoff]);
    const media = await client.query(MEDIA, [cutoff]);
    const others = await client.query(OTHER);
    const keep = protectedNames(posts.rows, media.rows, others.rows);
    const counts = scan('/uploads', cutoff.getTime(), keep, apply, disk);
    return { mode: apply ? 'apply' : 'dry-run', cutoff, protectedPosts: posts.rowCount, ...counts };
  } finally {
    await client.query('ROLLBACK'); // Release locks. No database rows are modified.
  }
}

async function cycle(apply) {
  const { Client } = require('pg');
  const client = new Client({ connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  try {
    await client.connect();
    console.log(JSON.stringify(await run(client, apply)));
  } finally {
    await client.end();
  }
}

async function main(mode = '--dry-run') {
  if (mode === '--dry-run') return cycle(false);
  if (mode !== '--hourly') throw Error('Unknown mode');
  for (;;) {
    try {
      await cycle(true);
    } catch (err) {
      console.error(new Date().toISOString(), 'Retention interrupted', err.code || err.name);
    }
    await new Promise(resolve => setTimeout(resolve, HOUR));
  }
}

module.exports = { protectedNames, run, POSTS };
if (require.main === module) main(process.argv[2]).catch(err => {
  console.error('Retention failed', err.code || err.name);
  process.exitCode = 1;
});
