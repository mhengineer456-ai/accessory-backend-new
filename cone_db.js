import pool from './db.js';

/**
 * Initialize all Cone Material Management Tables safely
 * STRICT: NO demo data, NO default materials, NO fake records are inserted.
 */
export const initConeTables = async () => {
  const CONE_SCHEMA_VERSION = '2026-12-02-v2';
  try {
    try {
      const [[vRow]] = await pool.execute(
        "SELECT setting_value FROM settings WHERE setting_key = 'cone_schema_init_version' LIMIT 1"
      );
      if (vRow && vRow.setting_value === CONE_SCHEMA_VERSION) {
        console.log(`[CONE MODULE] Schema already initialized (${CONE_SCHEMA_VERSION}). Fast startup enabled.`);
        return;
      }
    } catch (_) { }

    // 0. Dedicated atomic sequence tracking table
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS cone_sequences (
        name VARCHAR(50) PRIMARY KEY,
        current_val INT NOT NULL DEFAULT 0
      )
    `);

    // Ensure sequence row for cone_item_code exists safely
    const [seqRows] = await pool.execute("SELECT current_val FROM cone_sequences WHERE name = 'cone_item_code'");
    if (!seqRows || seqRows.length === 0) {
      let maxNum = 0;
      try {
        const [matRows] = await pool.execute(`
          SELECT cone_item_code FROM cone_materials 
          WHERE cone_item_code REGEXP '^CN[0-9]+$' 
          ORDER BY CAST(SUBSTRING(cone_item_code, 3) AS UNSIGNED) DESC LIMIT 1
        `);
        if (matRows && matRows.length > 0) {
          const m = matRows[0].cone_item_code.match(/^CN(\d+)$/i);
          if (m) maxNum = parseInt(m[1], 10);
        }
      } catch (_) { }
      await pool.execute(
        "INSERT INTO cone_sequences (name, current_val) VALUES ('cone_item_code', ?) ON DUPLICATE KEY UPDATE current_val = current_val",
        [maxNum]
      );
    }

    // Ensure sequence rows for issue_no and return_no
    await pool.execute(
      "INSERT INTO cone_sequences (name, current_val) VALUES ('cone_issue_no', 0) ON DUPLICATE KEY UPDATE current_val = current_val"
    );
    await pool.execute(
      "INSERT INTO cone_sequences (name, current_val) VALUES ('cone_return_no', 0) ON DUPLICATE KEY UPDATE current_val = current_val"
    );

    // Table 1: cone_materials
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS cone_materials (
        id                 INT AUTO_INCREMENT PRIMARY KEY,
        cone_item_code     VARCHAR(100) UNIQUE NOT NULL,
        cone_material_name VARCHAR(255) NOT NULL,
        unit               VARCHAR(50) DEFAULT 'CONE',
        description        TEXT,
        created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_cm_code (cone_item_code),
        INDEX idx_cm_name (cone_material_name)
      )
    `);

    // Normalize legacy warehouse names so Yarn Store and Main Store never mix
    try {
      await pool.execute("UPDATE warehouse_locations SET warehouse = 'Yarn Store' WHERE UPPER(warehouse) IN ('YARN', 'YARN STORE')");
      await pool.execute("UPDATE warehouse_locations SET code = CONCAT('Yarn Store - ', SUBSTRING(code, 8)) WHERE code LIKE 'YARN - %'");
      await pool.execute("UPDATE cone_materials SET location = REPLACE(REPLACE(location, 'YARN - ', 'Yarn Store - '), 'Main Store - ', 'Yarn Store - ') WHERE location LIKE 'YARN - %' OR location LIKE 'Main Store - %'");
      await pool.execute("UPDATE cone_item_codes SET location = REPLACE(REPLACE(location, 'YARN - ', 'Yarn Store - '), 'Main Store - ', 'Yarn Store - ') WHERE location LIKE 'YARN - %' OR location LIKE 'Main Store - %'");
      await pool.execute("UPDATE cone_add SET location = REPLACE(REPLACE(location, 'YARN - ', 'Yarn Store - '), 'Main Store - ', 'Yarn Store - ') WHERE location LIKE 'YARN - %' OR location LIKE 'Main Store - %'");
      await pool.execute("UPDATE cone_return SET return_location = REPLACE(REPLACE(return_location, 'YARN - ', 'Yarn Store - '), 'Main Store - ', 'Yarn Store - ') WHERE return_location LIKE 'YARN - %' OR return_location LIKE 'Main Store - %'");

      // Auto-sync referenced yarn locations into warehouse_locations table so database and frontend match 100%
      await pool.execute(`
        INSERT INTO warehouse_locations (code, warehouse, capacity)
        SELECT DISTINCT 
          IF(location LIKE 'Yarn Store - %', location, CONCAT('Yarn Store - ', location)) AS code,
          'Yarn Store' AS warehouse,
          54 AS capacity
        FROM cone_materials 
        WHERE location IS NOT NULL AND location != '' AND location != 'N/A'
        ON DUPLICATE KEY UPDATE warehouse = 'Yarn Store'
      `);
      await pool.execute(`
        INSERT INTO warehouse_locations (code, warehouse, capacity)
        SELECT DISTINCT 
          IF(return_location LIKE 'Yarn Store - %', return_location, CONCAT('Yarn Store - ', return_location)) AS code,
          'Yarn Store' AS warehouse,
          54 AS capacity
        FROM cone_return 
        WHERE return_location IS NOT NULL AND return_location != '' AND return_location != 'N/A'
        ON DUPLICATE KEY UPDATE warehouse = 'Yarn Store'
      `);
    } catch (_) { }

    // Table 2: cone_add (Stock Entry / Purchases)
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS cone_add (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        cone_item_code  VARCHAR(100) NOT NULL,
        supplier_name   VARCHAR(255) NOT NULL,
        bill_no         VARCHAR(100) DEFAULT '',
        location        VARCHAR(255) DEFAULT '',
        purchase_date   DATE NOT NULL,
        price           DOUBLE DEFAULT 0,
        cone_pcs        DOUBLE NOT NULL,
        total_amount    DOUBLE DEFAULT 0,
        meter           VARCHAR(50) DEFAULT '',
        remarks         TEXT,
        created_by      VARCHAR(255) DEFAULT '',
        created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ca_code (cone_item_code),
        INDEX idx_ca_date (purchase_date),
        INDEX idx_ca_supplier (supplier_name)
      )
    `);
    try {
      await pool.execute(`ALTER TABLE cone_add ADD COLUMN meter VARCHAR(50) DEFAULT ''`);
    } catch (_) { }

    // Table 3: issue_cone
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS issue_cone (
        id                   INT AUTO_INCREMENT PRIMARY KEY,
        issue_no             VARCHAR(100) UNIQUE NOT NULL,
        issue_date           DATETIME NOT NULL,
        cone_item_code       VARCHAR(100) NOT NULL,
        issue_cone_pcs       DOUBLE NOT NULL,
        receiver_name        VARCHAR(255) NOT NULL,
        issue_name           VARCHAR(255) NOT NULL,
        department_location  VARCHAR(255) DEFAULT '',
        material_cone_detail TEXT,
        remarks              TEXT,
        created_by           VARCHAR(255) DEFAULT '',
        created_at           TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ic_no (issue_no),
        INDEX idx_ic_code (cone_item_code),
        INDEX idx_ic_receiver (receiver_name),
        INDEX idx_ic_date (issue_date)
      )
    `);
    try {
      await pool.execute(`ALTER TABLE issue_cone ADD COLUMN meter VARCHAR(50) DEFAULT ''`);
    } catch (_) { }
    try {
      await pool.execute(`ALTER TABLE issue_cone ADD COLUMN person_id VARCHAR(50) DEFAULT ''`);
    } catch (_) { }

    // Table 3b: cone_employees (Unique automatic Person/Employee ID per receiver_name)
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS cone_employees (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        person_id   VARCHAR(50) UNIQUE NOT NULL,
        person_name VARCHAR(255) NOT NULL,
        person_key  VARCHAR(255) UNIQUE NOT NULL,
        created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ce_pid (person_id),
        INDEX idx_ce_key (person_key)
      )
    `);

    // Table 4: material_detail_cone (Live Aggregated Stock Ledger)
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS material_detail_cone (
        id                  INT AUTO_INCREMENT PRIMARY KEY,
        cone_item_code      VARCHAR(100) UNIQUE NOT NULL,
        total_purchased_pcs DOUBLE DEFAULT 0,
        total_issued_pcs    DOUBLE DEFAULT 0,
        total_returned_pcs  DOUBLE DEFAULT 0,
        available_cone_pcs  DOUBLE DEFAULT 0,
        updated_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_mdc_code (cone_item_code)
      )
    `);

    // Table 5: cone_return
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS cone_return (
        id                  INT AUTO_INCREMENT PRIMARY KEY,
        return_no           VARCHAR(100) UNIQUE NOT NULL,
        issue_no            VARCHAR(100) NOT NULL,
        cone_item_code      VARCHAR(100) NOT NULL,
        receiver_name       VARCHAR(255) DEFAULT '',
        returned_by         VARCHAR(255) DEFAULT '',
        original_issue_pcs  DOUBLE NOT NULL,
        return_cone_pcs     DOUBLE NOT NULL,
        empty_cone_pcs      DOUBLE DEFAULT 0,
        partial_cone_pcs    DOUBLE DEFAULT 0,
        return_type         VARCHAR(50) DEFAULT 'MIXED',
        received_by         VARCHAR(255) NOT NULL,
        return_date         DATETIME NOT NULL,
        return_location     VARCHAR(255) DEFAULT '',
        material_condition  VARCHAR(100) DEFAULT 'Good',
        remarks             TEXT,
        created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_cr_no (return_no),
        INDEX idx_cr_issue (issue_no),
        INDEX idx_cr_code (cone_item_code),
        INDEX idx_cr_date (return_date)
      )
    `);

    // Safely ensure new columns exist for existing databases
    try {
      await pool.execute("ALTER TABLE cone_return ADD COLUMN returned_by VARCHAR(255) DEFAULT ''");
    } catch (_) { }
    try {
      await pool.execute("ALTER TABLE cone_return ADD COLUMN empty_cone_pcs DOUBLE DEFAULT 0");
    } catch (_) { }
    try {
      await pool.execute("ALTER TABLE cone_return ADD COLUMN partial_cone_pcs DOUBLE DEFAULT 0");
    } catch (_) { }
    try {
      await pool.execute("ALTER TABLE cone_return ADD COLUMN return_type VARCHAR(50) DEFAULT 'MIXED'");
    } catch (_) { }
    try {
      await pool.execute("ALTER TABLE cone_materials ADD COLUMN location VARCHAR(255) DEFAULT ''");
    } catch (_) { }
    try {
      await pool.execute("ALTER TABLE cone_item_codes ADD COLUMN location VARCHAR(255) DEFAULT ''");
    } catch (_) { }

    // Ensure default YARN warehouse location exists
    try {
      await pool.execute(`
        INSERT INTO warehouse_locations (code, warehouse, capacity)
        VALUES ('YARN - RACK 1', 'YARN', 54)
        ON DUPLICATE KEY UPDATE capacity = 54
      `);
    } catch (_) { }

    try {
      await pool.execute(
        "INSERT INTO settings (setting_key, setting_value) VALUES ('cone_schema_init_version', ?) ON DUPLICATE KEY UPDATE setting_value = ?",
        [CONE_SCHEMA_VERSION, CONE_SCHEMA_VERSION]
      );
    } catch (_) { }

    console.log('[CONE MODULE] 5 independent cone tables and sequence registry initialized.');
  } catch (err) {
    console.error('[CONE MODULE - initConeTables Error]:', err.message);
  }
};

/**
 * Atomically allocates next sequential number for sequenceName using connection.
 * Guarantees NO duplicate codes even during concurrent requests.
 * Sequence values never reset or decrement, ensuring deleted codes are never reused.
 */
export const getNextConeSequence = async (connection, sequenceName) => {
  await connection.execute(
    'UPDATE cone_sequences SET current_val = current_val + 1 WHERE name = ?',
    [sequenceName]
  );
  const [rows] = await connection.execute(
    'SELECT current_val FROM cone_sequences WHERE name = ?',
    [sequenceName]
  );
  if (!rows || rows.length === 0) {
    throw new Error(`Sequence '${sequenceName}' not initialized`);
  }
  return rows[0].current_val;
};

/**
 * Ensure a warehouse location code exists in warehouse_locations table.
 * Defaults to 'YARN' warehouse and capacity 54 for yarn racks.
 */
export const ensureWarehouseLocation = async (rawLoc, defaultWh = 'Yarn Store', defaultCap = 54) => {
  if (!rawLoc || !String(rawLoc).trim()) return;
  const str = String(rawLoc).trim().replace(/\(\d+\s*pkts?\)/gi, '').trim();
  if (!str || str.toLowerCase() === 'n/a' || str.toLowerCase() === 'null') return;

  const warehouse = 'Yarn Store';
  let rackPart = str.replace(/^(?:(?:main\s*store|yarn(?:\s*store)?|warehouse\s*\d+|hall\s*\d+)\s*[-–—:]\s*)+/gi, '').trim();
  if (!rackPart) rackPart = 'RACK 1';
  if (!rackPart.toUpperCase().startsWith('RACK') && !rackPart.toUpperCase().startsWith('SHELF') && !rackPart.toUpperCase().startsWith('FLOOR')) {
    rackPart = `RACK ${rackPart.toUpperCase()}`;
  } else {
    rackPart = rackPart.toUpperCase();
  }

  const code = `Yarn Store - ${rackPart}`;

  try {
    await pool.execute(`
      INSERT INTO warehouse_locations (code, warehouse, capacity)
      VALUES (?, 'Yarn Store', ?)
      ON DUPLICATE KEY UPDATE
        warehouse = 'Yarn Store',
        capacity = IF(capacity IS NULL OR capacity = 0, VALUES(capacity), capacity)
    `, [code, defaultCap]);
  } catch (err) {
    console.warn('[CONE] Could not auto-insert warehouse_location:', err.message);
  }
};

/**
 * Fetch all registered cone materials with their current live stock from material_detail_cone
 */
export const getConeMaterialsSql = async () => {
  // Sync any items from cone_item_codes into cone_materials & material_detail_cone
  try {
    await pool.execute(`
      INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
      SELECT 
        cic.cone_item_code,
        CONCAT(cic.item_name, IF(cic.cone_no IS NOT NULL AND cic.cone_no != '', CONCAT(' — ', cic.cone_no), ''), IF(cic.shade IS NOT NULL AND cic.shade != '', CONCAT(' (Shade: ', cic.shade, ')'), '')) AS cone_material_name,
        'CONE',
        cic.remarks
      FROM cone_item_codes cic
      ON DUPLICATE KEY UPDATE
        cone_material_name = VALUES(cone_material_name)
    `);

    await pool.execute(`
      INSERT IGNORE INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
      SELECT cone_item_code, 0, 0, 0, 0 FROM cone_item_codes
    `);
  } catch (errSync) {
    console.warn('[Sync cone_item_codes to cone_materials warn]:', errSync.message);
  }

  const [rows] = await pool.execute(`
    SELECT 
      m.id,
      m.cone_item_code,
      m.cone_material_name,
      m.unit,
      m.description,
      m.created_at,
      m.updated_at,
      COALESCE(
        NULLIF(m.location, ''),
        NULLIF(cic.location, ''),
        (SELECT ca.location FROM cone_add ca WHERE ca.cone_item_code = m.cone_item_code AND ca.location != '' ORDER BY ca.id DESC LIMIT 1),
        (SELECT cr.return_location FROM cone_return cr WHERE cr.cone_item_code = m.cone_item_code AND cr.return_location != '' ORDER BY cr.id DESC LIMIT 1),
        'Yarn Store - RACK 1'
      ) AS location,
      COALESCE(cic.item_name, m.cone_material_name) as item_name,
      COALESCE(cic.cone_no, '') as cone_no,
      COALESCE(cic.shade, '') as shade,
      COALESCE(cic.brand, '') as supplier_name,
      COALESCE(s.total_purchased_pcs, 0) as total_purchased_pcs,
      COALESCE(s.total_issued_pcs, 0) as total_issued_pcs,
      COALESCE(s.total_returned_pcs, 0) as total_returned_pcs,
      COALESCE(s.available_cone_pcs, 0) as available_cone_pcs,
      COALESCE((SELECT SUM(cr.partial_cone_pcs) FROM cone_return cr WHERE cr.cone_item_code = m.cone_item_code), 0) as total_partial_cones
    FROM cone_materials m
    LEFT JOIN cone_item_codes cic ON m.cone_item_code = cic.cone_item_code
    LEFT JOIN material_detail_cone s ON m.cone_item_code = s.cone_item_code
    ORDER BY m.id DESC
  `);
  return rows || [];
};

/**
 * Register a new Cone Material
 * Generates CN00001 format automatically on backend.
 */
export const createConeMaterialSql = async ({ cone_material_name, description = '' }) => {
  if (!cone_material_name || !String(cone_material_name).trim()) {
    throw new Error('Cone Material Name is required');
  }

  const cleanName = String(cone_material_name).trim();
  const cleanDesc = String(description || '').trim();

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const seqVal = await getNextConeSequence(connection, 'cone_item_code');
    const coneItemCode = `CN${String(seqVal).padStart(5, '0')}`;

    // Insert into cone_materials
    const [res] = await connection.execute(
      `INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
       VALUES (?, ?, 'CONE', ?)`,
      [coneItemCode, cleanName, cleanDesc]
    );

    // Initialize stock ledger in material_detail_cone with 0s
    await connection.execute(
      `INSERT INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
       VALUES (?, 0, 0, 0, 0)`,
      [coneItemCode]
    );

    await connection.commit();

    return {
      id: res.insertId,
      cone_item_code: coneItemCode,
      cone_material_name: cleanName,
      unit: 'CONE',
      description: cleanDesc,
      available_cone_pcs: 0
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

/**
 * Add Cone Stock Entry (Purchase Inward)
 * Handles both new cone material creation AND existing cone material purchase.
 * Safely increases available stock in material_detail_cone.
 */
export const addConeStockSql = async ({
  is_new_material = false,
  cone_material_name = '',
  description = '',
  cone_item_code = '',
  supplier_name,
  bill_no = '',
  location = '',
  purchase_date,
  price = 0,
  cone_pcs,
  total_amount = 0,
  meter = '',
  remarks = '',
  created_by = ''
}) => {
  const qty = parseFloat(cone_pcs);
  if (isNaN(qty) || qty <= 0) {
    throw new Error('Cone PCS must be a positive number greater than 0');
  }
  if (!supplier_name || !String(supplier_name).trim()) {
    throw new Error('Supplier Name is required');
  }
  if (!purchase_date) {
    throw new Error('Purchase Date is required');
  }

  const numPrice = parseFloat(price) || 0;
  const numTotalAmount = total_amount ? parseFloat(total_amount) : Math.round((qty * numPrice) * 100) / 100;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    let targetCode = cone_item_code ? String(cone_item_code).trim().toUpperCase() : '';
    let targetName = '';

    if (is_new_material || !targetCode) {
      if (!cone_material_name || !String(cone_material_name).trim()) {
        throw new Error('Cone Material Name is required for new cone materials');
      }
      targetName = String(cone_material_name).trim();

      // Atomically allocate next code
      const seqVal = await getNextConeSequence(connection, 'cone_item_code');
      targetCode = `CN${String(seqVal).padStart(5, '0')}`;

      // Insert into cone_materials
      await connection.execute(
        `INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
         VALUES (?, ?, 'CONE', ?)`,
        [targetCode, targetName, String(description || '').trim()]
      );

      // Initialize row in material_detail_cone
      await connection.execute(
        `INSERT INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
         VALUES (?, 0, 0, 0, 0)`,
        [targetCode]
      );
    } else {
      // Validate existing material in cone_materials or cone_item_codes
      const [matRows] = await connection.execute(
        'SELECT cone_item_code, cone_material_name FROM cone_materials WHERE cone_item_code = ? LIMIT 1',
        [targetCode]
      );
      if (matRows && matRows.length > 0) {
        targetName = matRows[0].cone_material_name;
      } else {
        const [cicRows] = await connection.execute(
          'SELECT cone_item_code, item_name, cone_no, shade FROM cone_item_codes WHERE cone_item_code = ? LIMIT 1',
          [targetCode]
        );
        if (cicRows && cicRows.length > 0) {
          const cic = cicRows[0];
          targetName = `${cic.item_name}${cic.cone_no ? ' — ' + cic.cone_no : ''}${cic.shade ? ' (Shade: ' + cic.shade + ')' : ''}`;
          await connection.execute(
            `INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
             VALUES (?, ?, 'CONE', 'Imported from Yarn Item Code Master')
             ON DUPLICATE KEY UPDATE cone_material_name = VALUES(cone_material_name)`,
            [targetCode, targetName]
          );
        } else {
          throw new Error(`Yarn Item Code "${targetCode}" not found. Please create it in Yarn Item Code Master first.`);
        }
      }

      // Ensure row in material_detail_cone
      await connection.execute(
        `INSERT IGNORE INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
         VALUES (?, 0, 0, 0, 0)`,
        [targetCode]
      );
    }

    // 1. Record purchase entry in cone_add
    const [addRes] = await connection.execute(
      `INSERT INTO cone_add 
       (cone_item_code, supplier_name, bill_no, location, purchase_date, price, cone_pcs, total_amount, meter, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        targetCode,
        String(supplier_name).trim(),
        String(bill_no || '').trim(),
        String(location || '').trim(),
        purchase_date,
        numPrice,
        qty,
        numTotalAmount,
        String(meter || '').trim(),
        String(remarks || '').trim(),
        String(created_by || '').trim()
      ]
    );

    // 2. Lock & update stock in material_detail_cone
    const [stockRows] = await connection.execute(
      'SELECT id, total_purchased_pcs, available_cone_pcs FROM material_detail_cone WHERE cone_item_code = ? FOR UPDATE',
      [targetCode]
    );

    if (stockRows && stockRows.length > 0) {
      await connection.execute(
        `UPDATE material_detail_cone
         SET total_purchased_pcs = total_purchased_pcs + ?,
             available_cone_pcs = available_cone_pcs + ?
         WHERE cone_item_code = ?`,
        [qty, qty, targetCode]
      );
    } else {
      await connection.execute(
        `INSERT INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
         VALUES (?, ?, 0, 0, ?)`,
        [targetCode, qty, qty]
      );
    }

    // Update location in cone_materials and cone_item_codes so it is permanently remembered
    if (location && String(location).trim()) {
      const cleanLoc = String(location).trim();
      try {
        await connection.execute(
          'UPDATE cone_materials SET location = ? WHERE cone_item_code = ?',
          [cleanLoc, targetCode]
        );
      } catch (_) { }
      try {
        await connection.execute(
          'UPDATE cone_item_codes SET location = ? WHERE cone_item_code = ?',
          [cleanLoc, targetCode]
        );
      } catch (_) { }
    }

    await connection.commit();

    if (location && String(location).trim()) {
      await ensureWarehouseLocation(String(location).trim(), 'YARN', 54);
    }

    return {
      id: addRes.insertId,
      cone_item_code: targetCode,
      cone_material_name: targetName,
      cone_pcs: qty,
      price: numPrice,
      total_amount: numTotalAmount,
      supplier_name,
      bill_no,
      location,
      purchase_date,
      meter
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

/**
 * Fetch all purchase history entries with joined material name
 */
export const getConeAddHistorySql = async ({ search = '', supplier = '', location = '' } = {}) => {
  let query = `
    SELECT 
      a.id,
      a.cone_item_code,
      m.cone_material_name,
      m.unit,
      COALESCE(cic.shade, '') as shade,
      COALESCE(cic.cone_no, '') as cone_no,
      COALESCE(cic.item_name, '') as item_name,
      a.supplier_name,
      a.bill_no,
      a.location,
      a.purchase_date,
      a.price,
      a.cone_pcs,
      a.total_amount,
      a.meter,
      a.remarks,
      a.created_by,
      a.created_at
    FROM cone_add a
    LEFT JOIN cone_materials m ON a.cone_item_code = m.cone_item_code
    LEFT JOIN cone_item_codes cic ON a.cone_item_code = cic.cone_item_code
    WHERE 1=1
  `;
  const params = [];

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    query += ` AND (a.cone_item_code LIKE ? OR m.cone_material_name LIKE ? OR cic.item_name LIKE ? OR cic.shade LIKE ? OR a.supplier_name LIKE ? OR a.bill_no LIKE ?)`;
    params.push(s, s, s, s, s, s);
  }
  if (supplier && supplier.trim()) {
    query += ` AND a.supplier_name = ?`;
    params.push(supplier.trim());
  }
  if (location && location.trim()) {
    query += ` AND a.location = ?`;
    params.push(location.trim());
  }

  query += ` ORDER BY a.purchase_date DESC, a.id DESC`;

  const [rows] = await pool.execute(query, params);
  return rows || [];
};

let coneEmployeesReady = false;
export const ensureConeEmployeesTable = async () => {
  if (coneEmployeesReady) return;
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS cone_employees (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      person_id   VARCHAR(50) UNIQUE NOT NULL,
      person_name VARCHAR(255) NOT NULL,
      person_key  VARCHAR(255) UNIQUE NOT NULL,
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ce_pid (person_id),
      INDEX idx_ce_key (person_key)
    )
  `);
  try {
    await pool.execute(`ALTER TABLE issue_cone ADD COLUMN person_id VARCHAR(50) DEFAULT ''`);
  } catch (_) { }
  await pool.execute(
    "INSERT INTO cone_sequences (name, current_val) VALUES ('cone_person_id', 0) ON DUPLICATE KEY UPDATE current_val = current_val"
  );
  coneEmployeesReady = true;
};

/**
 * Get or atomically create a unique Employee/Person ID (e.g. EMP-0001) for a receiver name
 */
export const getOrCreateConePersonId = async (connOrPool, personName) => {
  await ensureConeEmployeesTable();
  const cleanName = String(personName || '').trim();
  if (!cleanName) return '';
  const personKey = cleanName.toUpperCase();

  const [empRows] = await connOrPool.execute(
    'SELECT person_id FROM cone_employees WHERE person_key = ? LIMIT 1',
    [personKey]
  );
  if (empRows && empRows.length > 0 && empRows[0].person_id) {
    return empRows[0].person_id;
  }

  try {
    const [legacyRows] = await connOrPool.execute(
      "SELECT person_id FROM issue_cone WHERE UPPER(TRIM(receiver_name)) = ? AND person_id IS NOT NULL AND person_id != '' LIMIT 1",
      [personKey]
    );
    if (legacyRows && legacyRows.length > 0 && legacyRows[0].person_id) {
      const existingPid = legacyRows[0].person_id;
      await connOrPool.execute(
        'INSERT IGNORE INTO cone_employees (person_id, person_name, person_key) VALUES (?, ?, ?)',
        [existingPid, cleanName, personKey]
      );
      return existingPid;
    }
  } catch (_) { }

  const seq = await getNextConeSequence(connOrPool, 'cone_person_id');
  const newPid = `EMP-${String(seq).padStart(4, '0')}`;
  await connOrPool.execute(
    'INSERT IGNORE INTO cone_employees (person_id, person_name, person_key) VALUES (?, ?, ?)',
    [newPid, cleanName, personKey]
  );
  const [finalRows] = await connOrPool.execute(
    'SELECT person_id FROM cone_employees WHERE person_key = ? LIMIT 1',
    [personKey]
  );
  return finalRows?.[0]?.person_id || newPid;
};

/**
 * Issue Cone Material
 * Validates available stock using row locking (FOR UPDATE).
 * Automatically reduces available stock and increments total_issued_pcs.
 */
export const issueConeMaterialSql = async ({
  cone_item_code,
  issue_cone_pcs,
  receiver_name,
  issue_name,
  department_location = '',
  supervisor_name = '',
  material_cone_detail = '',
  meter = '',
  remarks = '',
  created_by = ''
}) => {
  if (!cone_item_code || !String(cone_item_code).trim()) {
    throw new Error('Cone Item Code is required');
  }
  const qty = parseFloat(issue_cone_pcs);
  if (isNaN(qty) || qty <= 0) {
    throw new Error('Issue Cone PCS must be a positive number greater than 0');
  }
  if (!receiver_name || !String(receiver_name).trim()) {
    throw new Error('Receiver Name is required');
  }
  if (!issue_name || !String(issue_name).trim()) {
    throw new Error('Issue Name (Person Issuing) is required');
  }

  const targetCode = String(cone_item_code).trim().toUpperCase();
  const finalSupervisor = String(supervisor_name || material_cone_detail || '').trim();

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 1. Fetch and lock stock record
    let [stockRows] = await connection.execute(
      'SELECT available_cone_pcs, total_issued_pcs FROM material_detail_cone WHERE cone_item_code = ? FOR UPDATE',
      [targetCode]
    );

    if (!stockRows || stockRows.length === 0) {
      // Auto-initialize row in material_detail_cone with 0 if not present yet
      await connection.execute(
        'INSERT INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs) VALUES (?, 0, 0, 0, 0)',
        [targetCode]
      );
      stockRows = [{ available_cone_pcs: 0, total_issued_pcs: 0 }];
    }

    const available = parseFloat(stockRows[0].available_cone_pcs) || 0;
    // NOTE: In Yarn module only, negative stock is explicitly permitted (e.g. issuing when stock is 0 leads to negative stock)

    // 2. Generate unique Issue Number atomically (e.g. ISCN00001) & unique Person ID (e.g. EMP-0001)
    const seqVal = await getNextConeSequence(connection, 'cone_issue_no');
    const issueNo = `ISCN${String(seqVal).padStart(5, '0')}`;
    const personId = await getOrCreateConePersonId(connection, receiver_name);
    const issueDate = new Date();

    // 3. Insert into issue_cone
    const [res] = await connection.execute(
      `INSERT INTO issue_cone
       (issue_no, issue_date, cone_item_code, issue_cone_pcs, meter, receiver_name, person_id, issue_name, department_location, material_cone_detail, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        issueNo,
        issueDate,
        targetCode,
        qty,
        String(meter || '').trim(),
        String(receiver_name).trim(),
        personId,
        String(issue_name).trim(),
        String(department_location || '').trim(),
        finalSupervisor,
        String(remarks || '').trim(),
        String(created_by || '').trim()
      ]
    );

    // 4. Update stock in material_detail_cone
    await connection.execute(
      `UPDATE material_detail_cone
       SET total_issued_pcs = total_issued_pcs + ?,
           available_cone_pcs = available_cone_pcs - ?
       WHERE cone_item_code = ?`,
      [qty, qty, targetCode]
    );

    await connection.commit();

    return {
      id: res.insertId,
      issue_no: issueNo,
      issue_date: issueDate,
      cone_item_code: targetCode,
      issue_cone_pcs: qty,
      meter: String(meter || '').trim(),
      receiver_name: String(receiver_name).trim(),
      person_id: personId,
      issue_name: String(issue_name).trim(),
      supervisor_name: finalSupervisor,
      material_cone_detail: finalSupervisor,
      remaining_stock: available - qty
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

/**
 * Fetch all issue records with joined material name and calculated return status
 */
export const getConeIssuesSql = async ({ search = '', receiver = '', date = '' } = {}) => {
  await ensureConeEmployeesTable();
  let query = `
    SELECT 
      i.id,
      i.issue_no,
      i.issue_date,
      i.cone_item_code,
      m.cone_material_name,
      m.unit,
      COALESCE(cic.shade, '') as shade,
      COALESCE(cic.cone_no, '') as cone_no,
      i.issue_cone_pcs,
      i.meter,
      i.receiver_name,
      COALESCE(NULLIF(i.person_id, ''), MAX(ce.person_id), '') as person_id,
      i.issue_name,
      i.department_location,
      i.material_cone_detail,
      i.material_cone_detail as supervisor_name,
      i.remarks,
      i.created_by,
      i.created_at,
      COALESCE(SUM(r.return_cone_pcs), 0) as already_returned_pcs,
      (i.issue_cone_pcs - COALESCE(SUM(r.return_cone_pcs), 0)) as remaining_returnable_pcs
    FROM issue_cone i
    LEFT JOIN cone_materials m ON i.cone_item_code = m.cone_item_code
    LEFT JOIN cone_item_codes cic ON i.cone_item_code = cic.cone_item_code
    LEFT JOIN cone_employees ce ON UPPER(TRIM(i.receiver_name)) = ce.person_key
    LEFT JOIN cone_return r ON i.issue_no = r.issue_no
    WHERE 1=1
  `;
  const params = [];

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    query += ` AND (i.issue_no LIKE ? OR i.cone_item_code LIKE ? OR m.cone_material_name LIKE ? OR i.receiver_name LIKE ? OR i.person_id LIKE ? OR i.issue_name LIKE ? OR i.material_cone_detail LIKE ?)`;
    params.push(s, s, s, s, s, s, s);
  }
  if (receiver && receiver.trim()) {
    query += ` AND i.receiver_name = ?`;
    params.push(receiver.trim());
  }

  query += ` GROUP BY i.id ORDER BY i.issue_date DESC, i.id DESC`;

  const [rows] = await pool.execute(query, params);
  const resultRows = rows || [];

  // Lazily assign & persist unique person_id for any legacy issue_cone rows missing one
  const missingNames = new Set();
  resultRows.forEach(r => {
    if (!r.person_id && r.receiver_name && String(r.receiver_name).trim()) {
      missingNames.add(String(r.receiver_name).trim());
    }
  });
  if (missingNames.size > 0) {
    const assignedMap = new Map();
    for (const name of missingNames) {
      try {
        const pid = await getOrCreateConePersonId(pool, name);
        if (pid) {
          assignedMap.set(name.toUpperCase(), pid);
          await pool.execute(
            "UPDATE issue_cone SET person_id = ? WHERE UPPER(TRIM(receiver_name)) = ? AND (person_id IS NULL OR person_id = '')",
            [pid, name.toUpperCase()]
          ).catch(() => { });
        }
      } catch (_) { }
    }
    resultRows.forEach(r => {
      if (!r.person_id && r.receiver_name) {
        r.person_id = assignedMap.get(String(r.receiver_name).trim().toUpperCase()) || '';
      }
    });
  }

  return resultRows;
};

/**
 * Return Cone Material against an actual Issue
 * Validates remaining returnable quantity: Cannot return more than (original - already returned).
 * Increases available stock and increments total_returned_pcs.
 */
export const returnConeMaterialSql = async ({
  issue_no,
  cone_item_code = '',
  return_cone_pcs,
  empty_cone_pcs = 0,
  partial_cone_pcs = 0,
  return_type = 'MIXED',
  returned_by = '',
  return_by_name = '',
  received_by,
  return_date,
  return_location = '',
  material_condition = 'Good',
  remarks = '',
  created_by = ''
}) => {
  if ((!issue_no || !String(issue_no).trim()) && (!cone_item_code || !String(cone_item_code).trim())) {
    throw new Error('Either Issue Number or Yarn Item Code is required');
  }

  const numEmpty = Math.max(0, parseFloat(empty_cone_pcs) || 0);
  const numPartial = Math.max(0, parseFloat(partial_cone_pcs) || 0);
  let qty = parseFloat(return_cone_pcs);

  // If return_cone_pcs was not explicitly sent or 0, sum empty + partial
  if (isNaN(qty) || qty <= 0) {
    qty = numEmpty + numPartial;
  }

  if (qty <= 0) {
    throw new Error('Return Cone PCS must be greater than 0. Enter Empty Cones and/or Partial Cones quantity.');
  }

  // Determine return_type label
  let finalReturnType = return_type;
  if (!finalReturnType || finalReturnType === 'MIXED') {
    if (numEmpty > 0 && numPartial === 0) finalReturnType = 'EMPTY_ONLY';
    else if (numPartial > 0 && numEmpty === 0) finalReturnType = 'PARTIAL_ONLY';
    else if (numEmpty > 0 && numPartial > 0) finalReturnType = 'MIXED';
    else finalReturnType = 'STANDARD';
  }

  if (!received_by || !String(received_by).trim()) {
    throw new Error('Received By (Store Person Name) is required');
  }

  let cleanIssueNo = issue_no ? String(issue_no).trim().toUpperCase() : '';
  let targetCode = cone_item_code ? String(cone_item_code).trim().toUpperCase() : '';

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    let originalIssued = 0;
    let alreadyReturned = 0;
    let remainingReturnable = 0;
    let finalReturnedBy = String(returned_by || return_by_name || '').trim();

    if (cleanIssueNo && cleanIssueNo !== 'AUTO' && cleanIssueNo !== 'DIRECT') {
      // 1. Fetch original issue record with row locking
      const [issueRows] = await connection.execute(
        'SELECT cone_item_code, issue_cone_pcs, receiver_name FROM issue_cone WHERE issue_no = ? FOR UPDATE',
        [cleanIssueNo]
      );

      if (!issueRows || issueRows.length === 0) {
        throw new Error(`Issue record with Issue Number "${cleanIssueNo}" not found`);
      }

      const issue = issueRows[0];
      originalIssued = parseFloat(issue.issue_cone_pcs) || 0;
      targetCode = issue.cone_item_code;
      if (!finalReturnedBy) {
        finalReturnedBy = String(issue.receiver_name || '').trim();
      }

      // 2. Calculate already returned PCS for this issue
      const [retRows] = await connection.execute(
        'SELECT COALESCE(SUM(return_cone_pcs), 0) as total_ret FROM cone_return WHERE issue_no = ?',
        [cleanIssueNo]
      );
      alreadyReturned = parseFloat(retRows[0]?.total_ret) || 0;
      remainingReturnable = Math.max(0, originalIssued - alreadyReturned);

      if (qty > remainingReturnable) {
        throw new Error(
          `Cannot return ${qty} CONE. Remaining returnable quantity for ${cleanIssueNo} is ${remainingReturnable} CONE (Originally issued: ${originalIssued}, already returned: ${alreadyReturned}).`
        );
      }
    } else if (targetCode) {
      // Return Item Code Wise: find open issues for this Item Code (FIFO)
      const [openIssues] = await connection.execute(`
        SELECT i.issue_no, i.cone_item_code, i.issue_cone_pcs, i.receiver_name,
               COALESCE(SUM(r.return_cone_pcs), 0) as already_returned
        FROM issue_cone i
        LEFT JOIN cone_return r ON i.issue_no = r.issue_no
        WHERE i.cone_item_code = ?
        GROUP BY i.id
        HAVING (i.issue_cone_pcs - already_returned) > 0
        ORDER BY i.issue_date ASC, i.id ASC
      `, [targetCode]);

      if (openIssues && openIssues.length > 0) {
        const issue = openIssues[0];
        cleanIssueNo = issue.issue_no;
        originalIssued = parseFloat(issue.issue_cone_pcs) || 0;
        alreadyReturned = parseFloat(issue.already_returned) || 0;
        remainingReturnable = Math.max(0, originalIssued - alreadyReturned);
        if (!finalReturnedBy) {
          finalReturnedBy = String(issue.receiver_name || '').trim();
        }
      } else {
        // Direct Item Code Return
        cleanIssueNo = `RT-${targetCode}`;
        originalIssued = qty;
        alreadyReturned = 0;
        remainingReturnable = qty;
        if (!finalReturnedBy) finalReturnedBy = 'Store Floor';
      }
    }

    if (!finalReturnedBy) finalReturnedBy = 'Floor Staff';

    // 3. Atomically allocate next Return Number (e.g. RTCN00001)
    const seqVal = await getNextConeSequence(connection, 'cone_return_no');
    const returnNo = `RTCN${String(seqVal).padStart(5, '0')}`;
    const retDate = return_date ? new Date(return_date) : new Date();

    // 4. Insert into cone_return
    const [res] = await connection.execute(
      `INSERT INTO cone_return
       (return_no, issue_no, cone_item_code, receiver_name, returned_by, original_issue_pcs, return_cone_pcs, empty_cone_pcs, partial_cone_pcs, return_type, received_by, return_date, return_location, material_condition, remarks)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        returnNo,
        cleanIssueNo,
        targetCode,
        finalReturnedBy,
        finalReturnedBy,
        originalIssued,
        qty,
        numEmpty,
        numPartial,
        finalReturnType,
        String(received_by).trim(),
        retDate,
        String(return_location || '').trim(),
        String(material_condition || 'Good').trim(),
        String(remarks || '').trim()
      ]
    );

    // 5. Update stock in material_detail_cone
    await connection.execute(
      `UPDATE material_detail_cone
       SET total_returned_pcs = total_returned_pcs + ?,
           available_cone_pcs = available_cone_pcs + ?
       WHERE cone_item_code = ?`,
      [qty, qty, targetCode]
    );

    // Update location in cone_materials and cone_item_codes so warehouse rack is remembered
    if (return_location && String(return_location).trim()) {
      const cleanLoc = String(return_location).trim();
      try {
        await connection.execute(
          'UPDATE cone_materials SET location = COALESCE(NULLIF(location, ""), ?) WHERE cone_item_code = ?',
          [cleanLoc, targetCode]
        );
      } catch (_) { }
      try {
        await connection.execute(
          'UPDATE cone_item_codes SET location = COALESCE(NULLIF(location, ""), ?) WHERE cone_item_code = ?',
          [cleanLoc, targetCode]
        );
      } catch (_) { }
    }

    await connection.commit();

    if (return_location && String(return_location).trim()) {
      await ensureWarehouseLocation(String(return_location).trim(), 'YARN', 54);
    }

    return {
      id: res.insertId,
      return_no: returnNo,
      issue_no: cleanIssueNo,
      cone_item_code: targetCode,
      return_cone_pcs: qty,
      empty_cone_pcs: numEmpty,
      partial_cone_pcs: numPartial,
      return_type: finalReturnType,
      receiver_name: finalReturnedBy,
      returned_by: finalReturnedBy,
      received_by: String(received_by).trim(),
      return_location: String(return_location || '').trim(),
      return_date: retDate,
      remarks: String(remarks || '').trim(),
      remaining_returnable: remainingReturnable - qty
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};

/**
 * Fetch all return records joined with material and issue details
 */
export const getConeReturnsSql = async ({ search = '', returnLocation = '' } = {}) => {
  let query = `
    SELECT 
      r.id,
      r.return_no,
      r.issue_no,
      r.cone_item_code,
      m.cone_material_name,
      m.unit,
      COALESCE(NULLIF(r.returned_by, ''), r.receiver_name) as receiver_name,
      COALESCE(NULLIF(r.returned_by, ''), r.receiver_name) as returned_by,
      r.original_issue_pcs,
      r.return_cone_pcs,
      COALESCE(r.empty_cone_pcs, 0) as empty_cone_pcs,
      COALESCE(r.partial_cone_pcs, 0) as partial_cone_pcs,
      COALESCE(r.return_type, 'MIXED') as return_type,
      r.received_by,
      r.return_date,
      r.return_location,
      r.material_condition,
      r.remarks,
      r.created_at
    FROM cone_return r
    LEFT JOIN cone_materials m ON r.cone_item_code = m.cone_item_code
    WHERE 1=1
  `;
  const params = [];

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    query += ` AND (r.return_no LIKE ? OR r.issue_no LIKE ? OR r.cone_item_code LIKE ? OR m.cone_material_name LIKE ? OR r.receiver_name LIKE ? OR r.received_by LIKE ?)`;
    params.push(s, s, s, s, s, s);
  }
  if (returnLocation && returnLocation.trim()) {
    query += ` AND r.return_location = ?`;
    params.push(returnLocation.trim());
  }

  query += ` ORDER BY r.return_date DESC, r.id DESC`;

  const [rows] = await pool.execute(query, params);
  return rows || [];
};

/**
 * Fetch Overall Stock Summary Statistics
 */
export const getConeStockSummarySql = async () => {
  const [rows] = await pool.execute(`
    SELECT 
      COUNT(m.id) as total_cone_materials,
      COALESCE(SUM(s.total_purchased_pcs), 0) as total_purchased_pcs,
      COALESCE(SUM(s.total_issued_pcs), 0) as total_issued_pcs,
      COALESCE(SUM(s.total_returned_pcs), 0) as total_returned_pcs,
      COALESCE(SUM(s.available_cone_pcs), 0) as available_cone_pcs
    FROM cone_materials m
    LEFT JOIN material_detail_cone s ON m.cone_item_code = s.cone_item_code
  `);

  const summary = rows[0] || {};
  return {
    total_cone_materials: parseInt(summary.total_cone_materials, 10) || 0,
    total_purchased_pcs: parseFloat(summary.total_purchased_pcs) || 0,
    total_issued_pcs: parseFloat(summary.total_issued_pcs) || 0,
    total_returned_pcs: parseFloat(summary.total_returned_pcs) || 0,
    available_cone_pcs: parseFloat(summary.available_cone_pcs) || 0
  };
};

/**
 * Fetch detailed material rows with latest purchase information for Material Detail Cone view
 */
export const getConeMaterialDetailsSql = async ({ search = '', supplier = '', location = '' } = {}) => {
  let query = `
    SELECT 
      m.id,
      m.cone_item_code,
      m.cone_material_name,
      m.unit,
      m.description,
      m.created_at,
      cic.item_name,
      cic.shade,
      cic.cone_no,
      cic.brand,
      COALESCE(s.total_purchased_pcs, 0) as total_purchased_pcs,
      COALESCE(s.total_issued_pcs, 0) as total_issued_pcs,
      COALESCE(s.total_returned_pcs, 0) as total_returned_pcs,
      COALESCE(s.available_cone_pcs, 0) as available_cone_pcs,
      latest.supplier_name,
      latest.bill_no,
      latest.location,
      latest.price as purchase_price,
      latest.purchase_date as last_purchase_date
    FROM cone_materials m
    LEFT JOIN cone_item_codes cic ON m.cone_item_code = cic.cone_item_code
    LEFT JOIN material_detail_cone s ON m.cone_item_code = s.cone_item_code
    LEFT JOIN (
      SELECT 
        a1.cone_item_code,
        a1.supplier_name,
        a1.bill_no,
        a1.location,
        a1.price,
        a1.purchase_date
      FROM cone_add a1
      INNER JOIN (
        SELECT cone_item_code, MAX(id) as max_id
        FROM cone_add
        GROUP BY cone_item_code
      ) a2 ON a1.id = a2.max_id
    ) latest ON m.cone_item_code = latest.cone_item_code
    WHERE 1=1
  `;
  const params = [];

  if (search && search.trim()) {
    const s = `%${search.trim()}%`;
    query += ` AND (m.cone_item_code LIKE ? OR m.cone_material_name LIKE ? OR cic.item_name LIKE ? OR cic.shade LIKE ? OR latest.supplier_name LIKE ? OR latest.bill_no LIKE ?)`;
    params.push(s, s, s, s, s, s);
  }
  if (supplier && supplier.trim()) {
    query += ` AND latest.supplier_name = ?`;
    params.push(supplier.trim());
  }
  if (location && location.trim()) {
    query += ` AND latest.location = ?`;
    params.push(location.trim());
  }

  query += ` ORDER BY m.id DESC`;

  const [rows] = await pool.execute(query, params);
  return rows || [];
};

/**
 * Fetch full 360-degree lifecycle history for a specific Cone Item Code
 */
export const getConeMaterialFullHistorySql = async (itemCode) => {
  const cleanCode = String(itemCode).trim().toUpperCase();

  // 1. Material & Stock + Latest supplier / price
  const [matRows] = await pool.execute(`
    SELECT 
      m.id,
      m.cone_item_code,
      m.cone_material_name,
      m.unit,
      m.description,
      m.created_at,
      cic.item_name,
      cic.shade,
      cic.cone_no,
      cic.brand,
      COALESCE(s.total_purchased_pcs, 0) as total_purchased_pcs,
      COALESCE(s.total_issued_pcs, 0) as total_issued_pcs,
      COALESCE(s.total_returned_pcs, 0) as total_returned_pcs,
      COALESCE(s.available_cone_pcs, 0) as available_cone_pcs,
      latest.supplier_name,
      latest.bill_no,
      latest.location,
      latest.price as purchase_price,
      latest.purchase_date as last_purchase_date
    FROM cone_materials m
    LEFT JOIN cone_item_codes cic ON m.cone_item_code = cic.cone_item_code
    LEFT JOIN material_detail_cone s ON m.cone_item_code = s.cone_item_code
    LEFT JOIN (
      SELECT 
        a1.cone_item_code,
        a1.supplier_name,
        a1.bill_no,
        a1.location,
        a1.price,
        a1.purchase_date
      FROM cone_add a1
      INNER JOIN (
        SELECT cone_item_code, MAX(id) as max_id
        FROM cone_add
        WHERE cone_item_code = ?
        GROUP BY cone_item_code
      ) a2 ON a1.id = a2.max_id
    ) latest ON m.cone_item_code = latest.cone_item_code
    WHERE m.cone_item_code = ?
    LIMIT 1
  `, [cleanCode, cleanCode]);

  if (!matRows || matRows.length === 0) {
    throw new Error(`Cone material "${cleanCode}" not found`);
  }

  // 2. Purchases
  const [purchases] = await pool.execute(
    'SELECT * FROM cone_add WHERE cone_item_code = ? ORDER BY purchase_date DESC, id DESC',
    [cleanCode]
  );

  // 3. Issues
  const [issues] = await pool.execute(
    'SELECT * FROM issue_cone WHERE cone_item_code = ? ORDER BY issue_date DESC, id DESC',
    [cleanCode]
  );

  // 4. Returns
  const [returns] = await pool.execute(
    'SELECT * FROM cone_return WHERE cone_item_code = ? ORDER BY return_date DESC, id DESC',
    [cleanCode]
  );

  return {
    material: matRows[0],
    purchases: purchases || [],
    issues: issues || [],
    returns: returns || []
  };
};

/**
 * Fetch distinct staff names (receivers, supervisors, issuers) for Yarn auto-suggestions
 */
export const getConeStaffSuggestionsSql = async () => {
  try {
    const [receivers] = await pool.execute(`
      SELECT TRIM(receiver_name) as name
      FROM issue_cone 
      WHERE receiver_name IS NOT NULL AND TRIM(receiver_name) != ''
      GROUP BY TRIM(receiver_name)
      ORDER BY MAX(id) DESC LIMIT 50
    `);

    const [supervisors] = await pool.execute(`
      SELECT name FROM (
        SELECT TRIM(material_cone_detail) as name, MAX(id) as mid FROM issue_cone WHERE material_cone_detail IS NOT NULL AND TRIM(material_cone_detail) != '' GROUP BY TRIM(material_cone_detail)
        UNION ALL
        SELECT TRIM(receiver_name) as name, MAX(id) as mid FROM issue_cone WHERE receiver_name IS NOT NULL AND TRIM(receiver_name) != '' GROUP BY TRIM(receiver_name)
        UNION ALL
        SELECT TRIM(returned_by) as name, MAX(id) as mid FROM cone_return WHERE returned_by IS NOT NULL AND TRIM(returned_by) != '' GROUP BY TRIM(returned_by)
      ) t WHERE name != '' GROUP BY name ORDER BY MAX(mid) DESC LIMIT 50
    `);

    const [issuers] = await pool.execute(`
      SELECT TRIM(issue_name) as name
      FROM issue_cone 
      WHERE issue_name IS NOT NULL AND TRIM(issue_name) != ''
      GROUP BY TRIM(issue_name)
      ORDER BY MAX(id) DESC LIMIT 50
    `);

    return {
      receivers: (receivers || []).map(r => r.name).filter(Boolean),
      supervisors: (supervisors || []).map(s => s.name).filter(Boolean),
      issuers: (issuers || []).map(i => i.name).filter(Boolean)
    };
  } catch (err) {
    console.warn('[CONE] staff suggestions query warn:', err.message);
    return { receivers: [], supervisors: [], issuers: [] };
  }
};
