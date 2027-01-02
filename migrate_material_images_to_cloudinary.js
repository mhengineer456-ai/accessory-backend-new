import pool, { uploadBase64ToCloudinary } from './db.js';

async function migrateTableImages(tableName, folder) {
  const [rows] = await pool.execute(
    `SELECT id, imageUrl FROM ${tableName} WHERE imageUrl IS NOT NULL AND TRIM(imageUrl) != '' AND imageUrl NOT LIKE '%res.cloudinary.com%'`
  );

  console.log(`[${tableName}] Found ${rows.length} row(s) with non-Cloudinary imageUrl.`);

  let migrated = 0;
  let skipped = 0;

  for (const row of rows) {
    const nextUrl = await uploadBase64ToCloudinary(row.imageUrl, folder);
    if (nextUrl && /^https?:\/\/res\.cloudinary\.com\//i.test(nextUrl)) {
      await pool.execute(`UPDATE ${tableName} SET imageUrl = ? WHERE id = ?`, [nextUrl, row.id]);
      migrated++;
      console.log(`[${tableName}][Migrated] ID ${row.id} -> ${nextUrl}`);
    } else {
      skipped++;
      console.warn(`[${tableName}][Skipped] ID ${row.id} (${String(row.imageUrl).slice(0, 80)})`);
    }
  }

  console.log(`[${tableName}] Done. Migrated: ${migrated}, Skipped: ${skipped}, Total checked: ${rows.length}`);
}

async function main() {
  try {
    await migrateTableImages('materials', 'accessories/materials');
    await migrateTableImages('weight_capture', 'accessories/weight_capture');
  } catch (err) {
    console.error('Migration error:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
