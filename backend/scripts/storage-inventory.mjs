/**
 * Storage inventory — Phase 0.3 of the Cloudflare migration.
 *
 * Counts and cross-references every stored object across the three places this
 * portal has ever kept a file, and reports what is referenced, what is
 * orphaned, and what is missing.
 *
 * READ-ONLY. This script never writes, deletes or modifies anything. It exists
 * because the migration plan forbids touching storage before the inventory is
 * known, and because the audit could not determine from the repository whether
 * Cloudinary is even configured in production — `render.yaml` declares no
 * CLOUDINARY_* variables, so `POST /api/uploads/signature` may have been
 * returning 503 the whole time. That question has to be answered with data
 * before anything is copied.
 *
 * WHAT IT LOOKS AT
 * ------------------------------------------------------------
 *   Cloudinary          the current write path. Listed via the Admin API,
 *                       scoped to this deployment's folder prefix.
 *   Supabase Storage    the legacy write path, bucket `ticket-attachments`.
 *                       Read from storage.objects over the same database
 *                       connection Prisma uses, so no extra credential.
 *   Database            ticket_attachments.storage_path and .thumb_path, and
 *                       portal_feedback.screenshot_path.
 *
 * WHY BOTH DIRECTIONS MATTER
 * ------------------------------------------------------------
 * Two different problems hide in the gap between storage and the database, and
 * they need opposite responses:
 *
 *   a reference with no object   a broken image on a student's report. The row
 *                               is the record; the file is gone. Migration
 *                               cannot fix this and must not hide it.
 *
 *   an object with no reference  an orphan. Costs money and migrates nothing of
 *                               value — but it may also be a file uploaded
 *                               seconds ago whose ticket has not been submitted
 *                               yet, which is why nothing here deletes.
 *
 * USAGE
 * ------------------------------------------------------------
 *   node scripts/storage-inventory.mjs
 *   node scripts/storage-inventory.mjs --json > ../artifacts/storage-inventory.json
 *
 * Cloudinary listing requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and
 * CLOUDINARY_API_SECRET. Without them the Cloudinary section reports
 * "not configured" and the rest still runs — which is itself the answer to the
 * question above.
 *
 * No credential value is ever printed.
 */

import { prisma } from '../src/lib/prisma.js';
import { env, isCloudinaryConfigured } from '../src/config/env.js';

const asJson = process.argv.includes('--json');

/** Console output is suppressed in --json mode so stdout stays parseable. */
const say = (...args) => {
  if (!asJson) console.log(...args);
};

const bytes = (n) => {
  if (n === null || n === undefined) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Number(n);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
};

/**
 * Classifies a stored path by which system wrote it.
 *
 * The two are distinguishable without a database lookup, and the read path in
 * frontend/src/lib/uploads.js:203 already relies on that: a Supabase Storage
 * path ends in a file extension because the object key is a filename, whereas a
 * Cloudinary public_id has the extension stripped. Anything else is unexpected
 * and is reported rather than guessed at.
 */
const classifyPath = (path) => {
  if (typeof path !== 'string' || !path) return 'empty';
  if (/\.(jpe?g|png|webp|heic|heif|gif)$/i.test(path)) return 'supabase-storage';
  if (env.cloudinary.folder && path.startsWith(`${env.cloudinary.folder}/`)) return 'cloudinary';
  return 'unrecognised';
};

/* ------------------------------------------------------------------ */
/* Database references                                                */
/* ------------------------------------------------------------------ */

const readDatabaseReferences = async () => {
  const [attachments, feedback] = await Promise.all([
    prisma.$queryRaw`
      select
        a.id,
        a.storage_path,
        a.thumb_path,
        a.size_bytes,
        a.mime_type,
        a.created_at,
        a.ticket_id,
        t.is_anonymous,
        t.is_public
      from public.ticket_attachments a
      join public.tickets t on t.id = a.ticket_id
      order by a.created_at
    `,
    prisma.$queryRaw`
      select
        f.id,
        f.screenshot_path,
        f.created_at
      from public.portal_feedback f
      where f.screenshot_path is not null
      order by f.created_at
    `,
  ]);

  const refs = [];

  for (const row of attachments) {
    refs.push({
      table: 'ticket_attachments',
      column: 'storage_path',
      rowId: row.id,
      path: row.storage_path,
      sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
      mimeType: row.mime_type,
      createdAt: row.created_at,
      /*
       * Recorded because it changes what the object is allowed to be after the
       * migration. An attachment on an anonymous or non-public ticket must not
       * be publicly readable from R2 — see section 11 of the audit. It is not a
       * count, it is a requirement carried forward.
       */
      anonymousTicket: row.is_anonymous === true,
      publicTicket: row.is_public === true,
      system: classifyPath(row.storage_path),
    });

    if (row.thumb_path) {
      refs.push({
        table: 'ticket_attachments',
        column: 'thumb_path',
        rowId: row.id,
        path: row.thumb_path,
        sizeBytes: null,
        mimeType: row.mime_type,
        createdAt: row.created_at,
        anonymousTicket: row.is_anonymous === true,
        publicTicket: row.is_public === true,
        system: classifyPath(row.thumb_path),
      });
    }
  }

  for (const row of feedback) {
    refs.push({
      table: 'portal_feedback',
      column: 'screenshot_path',
      rowId: row.id,
      path: row.screenshot_path,
      sizeBytes: null,
      mimeType: null,
      createdAt: row.created_at,
      // Feedback screenshots are staff-only in every case.
      anonymousTicket: false,
      publicTicket: false,
      system: classifyPath(row.screenshot_path),
    });
  }

  return refs;
};

/* ------------------------------------------------------------------ */
/* Supabase Storage                                                   */
/* ------------------------------------------------------------------ */

/**
 * Reads storage.objects directly.
 *
 * The Storage REST API would need the service-role key and a second network
 * hop; storage.objects is a table in the same database Prisma is already
 * connected to. `metadata->>'size'` is where Storage records the object size.
 *
 * Fails soft: on a database where the storage schema is not reachable by this
 * role, the section reports itself unavailable rather than aborting the whole
 * inventory.
 */
const readSupabaseStorage = async () => {
  try {
    const rows = await prisma.$queryRaw`
      select
        o.name,
        o.bucket_id,
        o.created_at,
        (o.metadata ->> 'size')::bigint as size_bytes,
        o.metadata ->> 'mimetype'      as mime_type
      from storage.objects o
      order by o.created_at
    `;

    const buckets = await prisma.$queryRaw`
      select b.id, b.public, b.file_size_limit, b.allowed_mime_types
      from storage.buckets b
      order by b.id
    `;

    return {
      available: true,
      buckets: buckets.map((b) => ({
        id: b.id,
        public: b.public === true,
        fileSizeLimit: b.file_size_limit === null ? null : Number(b.file_size_limit),
        allowedMimeTypes: b.allowed_mime_types ?? null,
      })),
      objects: rows.map((r) => ({
        key: r.name,
        bucket: r.bucket_id,
        sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
        mimeType: r.mime_type,
        createdAt: r.created_at,
      })),
    };
  } catch (err) {
    return { available: false, reason: err.message, buckets: [], objects: [] };
  }
};

/* ------------------------------------------------------------------ */
/* Cloudinary                                                         */
/* ------------------------------------------------------------------ */

/**
 * Lists every resource under this deployment's folder prefix.
 *
 * Uses the Admin API's `resources/by_asset_folder`-style prefix listing with
 * cursor pagination. 500 is the API's maximum page size; the loop is bounded so
 * a misconfiguration cannot turn this into an unbounded request storm against
 * someone else's account.
 *
 * Basic auth with key:secret is the Admin API's own scheme. The Authorization
 * header is constructed and never logged.
 */
const readCloudinary = async () => {
  if (!isCloudinaryConfigured()) {
    return {
      available: false,
      reason:
        'CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET are not all set in this environment. ' +
        'If this is production, POST /api/uploads/signature has been returning 503 and no ' +
        'Cloudinary objects exist to migrate.',
      objects: [],
    };
  }

  const { cloudName, apiKey, apiSecret, folder } = env.cloudinary;
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');

  const objects = [];
  let cursor = null;
  let pages = 0;
  const MAX_PAGES = 200; // 100,000 objects — far beyond any plausible volume here

  do {
    const url = new URL(`https://api.cloudinary.com/v1_1/${cloudName}/resources/image`);
    url.searchParams.set('type', 'upload');
    url.searchParams.set('prefix', `${folder}/`);
    url.searchParams.set('max_results', '500');
    if (cursor) url.searchParams.set('next_cursor', cursor);

    const response = await fetch(url, {
      headers: { Authorization: `Basic ${auth}` },
    });

    if (!response.ok) {
      // Status only. The body of a Cloudinary auth failure can echo the key.
      return {
        available: false,
        reason: `Cloudinary Admin API returned ${response.status}. Check the credentials and the account plan.`,
        objects,
      };
    }

    const body = await response.json();

    for (const r of body.resources ?? []) {
      objects.push({
        publicId: r.public_id,
        sizeBytes: r.bytes ?? null,
        format: r.format ?? null,
        createdAt: r.created_at ?? null,
        // Derived rather than requested: the folder scheme encodes it, and it
        // decides whether the R2 object may ever be publicly readable.
        anonymous: typeof r.public_id === 'string' && r.public_id.includes('/anon/'),
      });
    }

    cursor = body.next_cursor ?? null;
    pages += 1;
  } while (cursor && pages < MAX_PAGES);

  return { available: true, objects, truncated: Boolean(cursor) };
};

/* ------------------------------------------------------------------ */
/* Report                                                             */
/* ------------------------------------------------------------------ */

const sum = (items, key) => items.reduce((total, item) => total + (Number(item[key]) || 0), 0);

async function main() {
  say('\nSTORAGE INVENTORY');
  say('='.repeat(78));
  say('Read-only. Nothing is created, modified or deleted.\n');

  const [refs, supabase, cloudinary] = await Promise.all([
    readDatabaseReferences(),
    readSupabaseStorage(),
    readCloudinary(),
  ]);

  /*
   * Cross-reference.
   *
   * Cloudinary is keyed by public_id and Supabase by object name, and the
   * database stores whichever of the two wrote the row — so the comparison is
   * done per system rather than against one merged key space, which would
   * produce false orphans in both directions.
   */
  const cloudinaryKeys = new Set(cloudinary.objects.map((o) => o.publicId));
  const supabaseKeys = new Set(supabase.objects.map((o) => o.key));

  const referencedCloudinary = new Set();
  const referencedSupabase = new Set();
  const brokenRefs = [];
  const unrecognisedRefs = [];

  for (const ref of refs) {
    if (ref.system === 'cloudinary') {
      if (cloudinaryKeys.has(ref.path)) referencedCloudinary.add(ref.path);
      else if (cloudinary.available) brokenRefs.push(ref);
    } else if (ref.system === 'supabase-storage') {
      if (supabaseKeys.has(ref.path)) referencedSupabase.add(ref.path);
      else if (supabase.available) brokenRefs.push(ref);
    } else {
      unrecognisedRefs.push(ref);
    }
  }

  const orphanCloudinary = cloudinary.objects.filter((o) => !referencedCloudinary.has(o.publicId));
  const orphanSupabase = supabase.objects.filter((o) => !referencedSupabase.has(o.key));

  const providers = [
    {
      provider: 'Cloudinary',
      available: cloudinary.available,
      reason: cloudinary.reason ?? null,
      objectCount: cloudinary.objects.length,
      estimatedBytes: sum(cloudinary.objects, 'sizeBytes'),
      referencedObjects: referencedCloudinary.size,
      orphanedObjects: orphanCloudinary.length,
      // Delivery is unauthenticated for every object today: buildDeliveryUrl
      // produces a plain res.cloudinary.com URL with no signature.
      publicObjects: cloudinary.objects.length,
      privateObjects: 0,
      anonymousTicketObjects: cloudinary.objects.filter((o) => o.anonymous).length,
      migrationPriority: cloudinary.objects.length > 0 ? 'HIGH — active write path' : 'n/a',
    },
    {
      provider: 'Supabase Storage',
      available: supabase.available,
      reason: supabase.reason ?? null,
      objectCount: supabase.objects.length,
      estimatedBytes: sum(supabase.objects, 'sizeBytes'),
      referencedObjects: referencedSupabase.size,
      orphanedObjects: orphanSupabase.length,
      publicObjects: supabase.buckets.some((b) => b.public) ? supabase.objects.length : 0,
      privateObjects: supabase.buckets.some((b) => b.public) ? 0 : supabase.objects.length,
      anonymousTicketObjects: supabase.objects.filter((o) => o.key?.includes('anon/')).length,
      migrationPriority:
        supabase.objects.length > 0 ? 'MEDIUM — legacy read path, still served' : 'n/a',
    },
  ];

  for (const p of providers) {
    say(`${p.provider}`);
    say('-'.repeat(78));
    if (!p.available) {
      say(`  NOT AVAILABLE: ${p.reason}\n`);
      continue;
    }
    say(`  Object count            ${p.objectCount}`);
    say(`  Estimated size          ${bytes(p.estimatedBytes)}`);
    say(`  Referenced objects      ${p.referencedObjects}`);
    say(`  Orphaned objects        ${p.orphanedObjects}`);
    say(`  Public objects          ${p.publicObjects}`);
    say(`  Private objects         ${p.privateObjects}`);
    say(`  On anonymous tickets    ${p.anonymousTicketObjects}   <- must NOT become public in R2`);
    say(`  Migration priority      ${p.migrationPriority}`);
    say('');
  }

  const bySystem = (system) => refs.filter((r) => r.system === system).length;

  say('Database references');
  say('-'.repeat(78));
  say(`  ticket_attachments.storage_path   ${refs.filter((r) => r.column === 'storage_path').length}`);
  say(`  ticket_attachments.thumb_path     ${refs.filter((r) => r.column === 'thumb_path').length}`);
  say(`  portal_feedback.screenshot_path   ${refs.filter((r) => r.column === 'screenshot_path').length}`);
  say(`  ---`);
  say(`  pointing at Cloudinary            ${bySystem('cloudinary')}`);
  say(`  pointing at Supabase Storage      ${bySystem('supabase-storage')}`);
  say(`  unrecognised shape                ${bySystem('unrecognised')}`);
  say(`  total                             ${refs.length}`);
  say('');

  if (brokenRefs.length > 0) {
    say('BROKEN REFERENCES — a row points at an object that does not exist');
    say('-'.repeat(78));
    say('  These are already broken images in production. Migration cannot repair');
    say('  them and must not silently drop them. Investigate before Phase 1.\n');
    for (const ref of brokenRefs.slice(0, 25)) {
      say(`  ${ref.table}.${ref.column}  row=${ref.rowId}  path=${ref.path}`);
    }
    if (brokenRefs.length > 25) say(`  ... and ${brokenRefs.length - 25} more`);
    say('');
  }

  if (unrecognisedRefs.length > 0) {
    say('UNRECOGNISED PATHS — neither a Cloudinary public_id nor a Storage key');
    say('-'.repeat(78));
    for (const ref of unrecognisedRefs.slice(0, 25)) {
      say(`  ${ref.table}.${ref.column}  row=${ref.rowId}  path=${ref.path}`);
    }
    if (unrecognisedRefs.length > 25) say(`  ... and ${unrecognisedRefs.length - 25} more`);
    say('');
  }

  const totalObjects = providers.filter((p) => p.available).reduce((n, p) => n + p.objectCount, 0);

  say('Summary');
  say('-'.repeat(78));
  say(`  Objects to migrate      ${totalObjects}`);
  say(
    `  Bytes to migrate        ${bytes(providers.filter((p) => p.available).reduce((n, p) => n + p.estimatedBytes, 0))}`
  );
  say(`  Broken references       ${brokenRefs.length}`);
  say(`  Orphaned objects        ${orphanCloudinary.length + orphanSupabase.length}`);
  say('');
  say('  NOTHING WAS DELETED. Orphan cleanup is a separate, approved step.');
  say('');

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          takenAt: new Date().toISOString(),
          providers,
          databaseReferences: {
            total: refs.length,
            byColumn: {
              'ticket_attachments.storage_path': refs.filter((r) => r.column === 'storage_path')
                .length,
              'ticket_attachments.thumb_path': refs.filter((r) => r.column === 'thumb_path').length,
              'portal_feedback.screenshot_path': refs.filter((r) => r.column === 'screenshot_path')
                .length,
            },
            bySystem: {
              cloudinary: bySystem('cloudinary'),
              'supabase-storage': bySystem('supabase-storage'),
              unrecognised: bySystem('unrecognised'),
            },
          },
          supabaseBuckets: supabase.buckets,
          brokenReferences: brokenRefs,
          unrecognisedReferences: unrecognisedRefs,
          orphans: {
            cloudinary: orphanCloudinary,
            supabaseStorage: orphanSupabase,
          },
        },
        null,
        2
      )
    );
  }
}

main()
  .catch((err) => {
    console.error('\nStorage inventory failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
