import pool, { uploadBase64ToCloudinary } from './db.js';

async function migrateDesignImages() {
  try {
    const [rows] = await pool.execute(
      `SELECT id, imageUrl FROM designs WHERE imageUrl IS NOT NULL AND TRIM(imageUrl) != '' AND imageUrl NOT LIKE '%res.cloudinary.com%'`
    );

    console.log(`Found ${rows.length} design(s) with non-Cloudinary imageUrl.`);

    let migrated = 0;
    let skipped = 0;

    for (const row of rows) {
      const nextUrl = await uploadBase64ToCloudinary(row.imageUrl, 'accessories/designs');
      if (nextUrl && /^https?:\/\/res\.cloudinary\.com\//i.test(nextUrl)) {
        await pool.execute('UPDATE designs SET imageUrl = ? WHERE id = ?', [nextUrl, row.id]);
        migrated++;
        console.log(`[Migrated] Lot ${row.id} -> ${nextUrl}`);
      } else {
        skipped++;
        console.warn(`[Skipped] Lot ${row.id} (could not upload: ${String(row.imageUrl).slice(0, 80)})`);
      }
    }

    console.log(`Done. Migrated: ${migrated}, Skipped: ${skipped}, Total checked: ${rows.length}`);
  } catch (err) {
    console.error('Migration error:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

migrateDesignImages();
