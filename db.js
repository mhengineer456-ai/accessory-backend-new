import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

// Auto-upload helper for base64, Google Drive, or external image URLs entering the database
export async function uploadBase64ToCloudinary(imageSource, folder = 'accessories/uploads') {
  if (!imageSource || typeof imageSource !== 'string') {
    return imageSource || '';
  }
  const trimmed = imageSource.trim();
  if (!trimmed) return '';

  // Skip if already hosted on Cloudinary
  if (/^https?:\/\/res\.cloudinary\.com\//i.test(trimmed)) {
    return trimmed;
  }

  // Unwrap legacy /api/image-proxy?url=... links to get the underlying Drive/image URL
  let resolvedSource = trimmed;
  if (trimmed.includes('/api/image-proxy?url=')) {
    try {
      const parsed = new URL(trimmed.startsWith('http') ? trimmed : `http://localhost${trimmed}`);
      const innerUrl = parsed.searchParams.get('url');
      if (innerUrl) resolvedSource = innerUrl.trim();
    } catch (_) { }
  }

  try {
    const { default: cloudinary } = await import('./config/cloudinary.js');

    // 1. Base64 data URI -> upload directly
    if (resolvedSource.startsWith('data:image')) {
      const res = await cloudinary.uploader.upload(resolvedSource, {
        folder,
        resource_type: 'image'
      });
      console.log(`[Cloudinary Auto-Upload] Transformed base64 image -> ${res.secure_url}`);
      return res.secure_url || trimmed;
    }

    // 2. Google Drive link -> fetch image bytes with fallbacks and upload to Cloudinary
    const fileDMatch = resolvedSource.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const driveDMatch = resolvedSource.match(/\/d\/([a-zA-Z0-9_-]+)/);
    const idParamMatch = resolvedSource.match(/[?&]id=([a-zA-Z0-9_-]+)/);
    const fileId = (fileDMatch && fileDMatch[1]) || (driveDMatch && driveDMatch[1]) || (idParamMatch && idParamMatch[1]) || '';

    if (fileId && (resolvedSource.includes('drive.google.com') || resolvedSource.includes('googleusercontent.com'))) {
      const candidateUrls = [
        `https://lh3.googleusercontent.com/d/${fileId}`,
        `https://drive.google.com/thumbnail?id=${fileId}&sz=w1200`,
        `https://drive.google.com/uc?export=download&id=${fileId}`
      ];

      for (const dUrl of candidateUrls) {
        try {
          const response = await fetch(dUrl);
          if (response.ok) {
            const cType = response.headers.get('content-type') || '';
            if (cType.includes('image') || cType.includes('octet-stream')) {
              const buffer = Buffer.from(await response.arrayBuffer());
              const mime = cType.includes('image') ? cType.split(';')[0] : 'image/jpeg';
              const dataUri = `data:${mime};base64,${buffer.toString('base64')}`;
              const res = await cloudinary.uploader.upload(dataUri, {
                folder,
                resource_type: 'image'
              });
              console.log(`[Cloudinary Auto-Upload] Migrated Google Drive image (${fileId}) -> ${res.secure_url}`);
              return res.secure_url || trimmed;
            }
          }
        } catch (fErr) {
          console.warn(`[Cloudinary Auto-Upload] Drive fetch failed for ${dUrl}:`, fErr.message);
        }
      }
      return trimmed;
    }

    // 3. Other external http(s) image URLs (excluding local proxy URLs)
    if (/^https?:\/\//i.test(resolvedSource) && !resolvedSource.includes('/api/image-proxy')) {
      const res = await cloudinary.uploader.upload(resolvedSource, {
        folder,
        resource_type: 'image'
      });
      console.log(`[Cloudinary Auto-Upload] Transformed external URL -> ${res.secure_url}`);
      return res.secure_url || trimmed;
    }

    return trimmed;
  } catch (err) {
    console.error('[Cloudinary Auto-Upload Error]:', err.message);
    return trimmed;
  }
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '.env') });

// ── MySQL Connection Pool (Auto-detects Local Dev vs Railway Cloud Private Network) ──
const getPoolConfig = () => {
  // Check if we are genuinely running inside a Railway cloud container
  const isInsideRailway = Boolean(
    process.env.RAILWAY_ENVIRONMENT ||
    process.env.RAILWAY_SERVICE_ID ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_STATIC_URL
  );

  // Inside Railway cloud: prefer MYSQL_PRIVATE_URL ($0 egress, <1ms latency)
  // Outside Railway (local desktop): use MYSQL_URL public proxy (monorail.proxy.rlwy.net)
  let connectionUri = isInsideRailway
    ? (process.env.MYSQL_PRIVATE_URL || process.env.MYSQL_URL || process.env.DATABASE_URL)
    : (process.env.MYSQL_URL || process.env.DATABASE_URL);

  if (connectionUri) {
    try {
      const parsedUrl = new URL(connectionUri);

      // Safety check: if running on local machine, mysql.railway.internal CANNOT be resolved by local DNS
      if (!isInsideRailway && parsedUrl.hostname.includes('railway.internal')) {
        if (process.env.MYSQL_URL && !process.env.MYSQL_URL.includes('railway.internal')) {
          const publicUrl = new URL(process.env.MYSQL_URL);
          return {
            host: publicUrl.hostname,
            port: Number(publicUrl.port) || 3306,
            user: decodeURIComponent(publicUrl.username),
            password: decodeURIComponent(publicUrl.password),
            database: publicUrl.pathname.replace(/^\//, '') || 'railway',
            ssl: { rejectUnauthorized: false },
            waitForConnections: true,
            connectionLimit: 10,
            maxIdle: 5,
            idleTimeout: 30000,
            queueLimit: 0,
            enableKeepAlive: true,
            keepAliveInitialDelay: 5000,
            connectTimeout: 10000,
          };
        }
      }

      return {
        host: parsedUrl.hostname,
        port: Number(parsedUrl.port) || 3306,
        user: decodeURIComponent(parsedUrl.username),
        password: decodeURIComponent(parsedUrl.password),
        database: parsedUrl.pathname.replace(/^\//, '') || 'defaultdb',
        ssl: parsedUrl.hostname.includes('railway.internal') ? false : { rejectUnauthorized: false },
        waitForConnections: true,
        connectionLimit: 10,
        maxIdle: 5,
        idleTimeout: 30000,
        queueLimit: 0,
        enableKeepAlive: true,
        keepAliveInitialDelay: 5000,
        connectTimeout: 10000,
      };
    } catch (e) {
      console.warn('[DB] Could not parse connection URL, falling back to individual variables:', e.message);
    }
  }

  const host = (process.env.MYSQL_HOST || process.env.DB_HOST || 'localhost').trim();
  const isRailwayInternal = host.includes('railway.internal');
  const isAivenOrRemote = host.includes('aivencloud.com') || process.env.MYSQL_SSL === 'true';

  const config = {
    host: host,
    port: Number(process.env.MYSQL_PORT || process.env.MYSQLPORT || process.env.DB_PORT) || 3306,
    user: (process.env.MYSQL_USER || process.env.MYSQLUSER || process.env.DB_USER || 'root').trim(),
    password: process.env.MYSQL_PASSWORD ?? process.env.MYSQLPASSWORD ?? process.env.DB_PASSWORD ?? 'Ayush123',
    database: (process.env.MYSQL_DATABASE || process.env.MYSQLDATABASE || process.env.DB_NAME || 'accessories2').trim(),
    waitForConnections: true,
    connectionLimit: 6,
    maxIdle: 2,
    idleTimeout: 15000,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 5000,
    connectTimeout: 20000,
  };

  if ((isAivenOrRemote || (host !== 'localhost' && !isRailwayInternal)) && process.env.MYSQL_SSL !== 'false') {
    config.ssl = { rejectUnauthorized: false };
  }

  return config;
};

export const pool = mysql.createPool(getPoolConfig());

// Resilient query execution with automatic exponential-backoff retry on transient connection drops
export async function withRetry(operation, retries = 3, delayMs = 400) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await operation(pool);
    } catch (err) {
      lastError = err;
      const msg = (err.message || '').toLowerCase();
      const isTransient = [
        'PROTOCOL_CONNECTION_LOST',
        'ECONNRESET',
        'ETIMEDOUT',
        'ER_LOCK_DEADLOCK',
        'EAI_AGAIN',
        'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR'
      ].includes(err.code) ||
        msg.includes('econnreset') ||
        msg.includes('connection lost') ||
        msg.includes('closed') ||
        msg.includes('socket');

      if (attempt < retries && isTransient) {
        console.warn(`[DB Retry] Transient error (${err.code || err.message}). Retrying in ${delayMs * Math.pow(2, attempt)}ms (Attempt ${attempt + 1}/${retries})...`);
        await new Promise(r => setTimeout(r, delayMs * Math.pow(2, attempt)));
      } else {
        break;
      }
    }
  }
  throw lastError;
}

export function getPoolStats() {
  return {
    connectionLimit: 10,
    status: 'healthy',
    keepAliveDelayMs: 5000
  };
}

// Periodic connection pool keepalive (runs every 25s to keep remote proxy connection warm & prevent idle drops)
setInterval(async () => {
  try {
    const conn = await pool.getConnection();
    await conn.query('SELECT 1');
    conn.release();
  } catch (err) {
    // Quietly ignore transient heartbeat check warnings
  }
}, 25000).unref();

// ── Initial Configuration ─────────────────────────────────────────────────────

const initialVendors = [
  { id: 'V101', name: 'YKK Trim Solutions', email: 'sales@ykk-trims.com', address: 'Industrial Block C, Mumbai', materialsJoined: 'Metal Buttons & Rivets' },
  { id: 'V102', name: 'EuroCotton Mills', email: 'orders@eurocotton.co', address: 'Textile Center Hub, Gujarat', materialsJoined: 'Fabrics & Yarn' },
  { id: 'V103', name: 'Global Tags & Trims', email: 'info@globaltags.com', address: 'Apparel Center Complex, Mumbai', materialsJoined: 'Labels, Tags & Hangers' }
];

const initialAccessories = [
  'Zip', 'Button', 'Elastic', 'Tape / Lace', 'Rib', 'Collar',
  'Sticker / Label', 'Thread', 'Pocket', 'Drawstring / Nara',
  'Hook, buckle, velcro', 'Interlining / fusing', 'Bone', 'Full Baju'
];

const initialDesigners = ['Admin'];

// ── initDb: create tables + seed ──────────────────────────────────────────────

export async function initDb(maxRetries = 10, retryIntervalMs = 2000) {
  // Test connection on startup with automatic retries for cloud deployments
  let connected = false;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await pool.execute('SELECT 1');
      console.log('[DB] MySQL connected successfully.');
      connected = true;

      // Auto-tune MySQL runtime parameters in parallel to minimize Railway RAM footprint
      Promise.allSettled([
        pool.execute('SET GLOBAL max_connections = 40'),
        pool.execute('SET GLOBAL table_open_cache = 400'),
        pool.execute('SET GLOBAL table_definition_cache = 400'),
        pool.execute('SET GLOBAL key_buffer_size = 16777216'),
        pool.execute('SET GLOBAL sort_buffer_size = 262144'),
        pool.execute('SET GLOBAL join_buffer_size = 262144'),
        pool.execute('SET GLOBAL read_buffer_size = 131072'),
        pool.execute('SET GLOBAL read_rnd_buffer_size = 262144')
      ]).catch(() => { });
      break;
    } catch (err) {
      console.warn(`[DB] MySQL connection attempt ${attempt}/${maxRetries} failed: ${err.message}`);
      if (attempt < maxRetries) {
        await new Promise(res => setTimeout(res, retryIntervalMs));
      } else {
        console.error('[DB] Critical: Unable to establish database connection after multiple retries.');
        throw err;
      }
    }
  }

  // Fast-path: skip 175+ DDL/migration round-trips if this schema version is already initialized
  const SCHEMA_INIT_VERSION = '2026-12-28-item-codes-v1';
  try {
    const [[vRow]] = await pool.execute(
      "SELECT setting_value FROM settings WHERE setting_key = 'schema_init_version' LIMIT 1"
    );
    if (vRow && vRow.setting_value === SCHEMA_INIT_VERSION) {
      console.log(`[DB] Schema already initialized (${SCHEMA_INIT_VERSION}). Fast startup enabled.`);
      return;
    }
  } catch (_) {
    // settings table does not exist yet — run full initialization below
  }

  // Users
  await pool.execute(`CREATE TABLE IF NOT EXISTS users (
    id           INT PRIMARY KEY AUTO_INCREMENT,
    name         VARCHAR(255) NOT NULL,
    email        VARCHAR(255) UNIQUE NOT NULL,
    password     TEXT NOT NULL,
    role         VARCHAR(50) NOT NULL,
    verified     TINYINT DEFAULT 0,
    is_active    TINYINT DEFAULT 1,
    otp_code     VARCHAR(50),
    otp_expires  DATETIME,
    created_at   DATETIME
  )`);
  try {
    await pool.execute('ALTER TABLE users ADD COLUMN is_active TINYINT DEFAULT 1');
  } catch (_) { }

  // Designs
  await pool.execute(`CREATE TABLE IF NOT EXISTS designs (
    id           VARCHAR(100) PRIMARY KEY,
    name         VARCHAR(255),
    lotNo2       VARCHAR(255),
    brand        VARCHAR(255),
    category     VARCHAR(255),
    designer     VARCHAR(255),
    fabricType   VARCHAR(255),
    targetSizes  VARCHAR(255),
    colorCode    VARCHAR(50),
    status       VARCHAR(100),
    date         VARCHAR(100),
    comments     TEXT,
    section      VARCHAR(100),
    season       VARCHAR(100),
    style        VARCHAR(100),
    tapeLace     VARCHAR(50),
    bottomType   VARCHAR(255),
    zip          VARCHAR(50),
    sticker      VARCHAR(50),
    collar       VARCHAR(50),
    bone         VARCHAR(50),
    fullBaju     VARCHAR(50),
    bom          TEXT,
    totalCost    DOUBLE DEFAULT 0,
    imageUrl     TEXT,
    quantity     INT DEFAULT 100
  )`);
  try { await pool.execute(`ALTER TABLE designs ADD COLUMN quantity INT DEFAULT 100`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE designs ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE designs ADD COLUMN repeat_against VARCHAR(100) NULL`); } catch (_) { }

  await pool.execute(`CREATE TABLE IF NOT EXISTS materials (
    id         VARCHAR(100) PRIMARY KEY,
    name       VARCHAR(255) NOT NULL,
    category   VARCHAR(100),
    stock      DOUBLE DEFAULT 0,
    unit       VARCHAR(50),
    cost       DOUBLE DEFAULT 0,
    threshold  DOUBLE DEFAULT 0,
    color      VARCHAR(100),
    location   VARCHAR(255) DEFAULT 'Main Store',
    packets    INT DEFAULT 1,
    poNumber   VARCHAR(100) DEFAULT 'N/A',
    invoiceNo  VARCHAR(100) DEFAULT 'N/A',
    vendorName VARCHAR(255) DEFAULT ''
  )`);
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN packets INT DEFAULT 1`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN poNumber VARCHAR(100) DEFAULT "N/A"`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN invoiceNo VARCHAR(100) DEFAULT "N/A"`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN imageUrl LONGTEXT NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN vendorName VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try {
    await pool.execute(`ALTER TABLE materials ADD COLUMN location VARCHAR(255) DEFAULT 'Main Store'`);
    // Copy existing location values (which were stored in 'color' column) into 'location' column if 'location' is at default
    await pool.execute(`UPDATE materials SET location = color WHERE location = 'Main Store' OR location IS NULL`);
  } catch (_) { }

  // Item Codes Registry Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS item_codes (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    item_code       VARCHAR(100) UNIQUE NOT NULL,
    item_name       VARCHAR(255) NOT NULL,
    brand           VARCHAR(100),
    style           VARCHAR(100),
    category        VARCHAR(100),
    uom             VARCHAR(50) DEFAULT 'PCS',
    rate            DOUBLE DEFAULT 0,
    mt_code         VARCHAR(100) DEFAULT '',
    photo_url       LONGTEXT,
    created_by_id   VARCHAR(100) DEFAULT '',
    created_by_name VARCHAR(255) DEFAULT '',
    created_date    VARCHAR(100) DEFAULT '',
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);

  // Item Code Ledger / Audit Movement History Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS item_code_ledger (
    id               INT AUTO_INCREMENT PRIMARY KEY,
    item_code        VARCHAR(100) NOT NULL,
    transaction_type VARCHAR(50) NOT NULL,
    po_number        VARCHAR(100) DEFAULT 'N/A',
    lot_no           VARCHAR(100) DEFAULT 'N/A',
    supplier_name    VARCHAR(255) DEFAULT 'N/A',
    qty              DOUBLE DEFAULT 0,
    net_wt           DOUBLE DEFAULT 0,
    uom              VARCHAR(50) DEFAULT 'PCS',
    location         VARCHAR(255) DEFAULT 'Main Store',
    person_name      VARCHAR(255) DEFAULT 'System',
    remarks          TEXT,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX (item_code),
    INDEX (po_number)
  )`);

  // Cone Item Codes Registry Table (Dedicated table for thread cone item codes)
  await pool.execute(`CREATE TABLE IF NOT EXISTS cone_item_codes (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    cone_item_code  VARCHAR(100) UNIQUE NOT NULL,
    item_name       VARCHAR(255) NOT NULL,
    cone_no         VARCHAR(100) NOT NULL,
    shade           VARCHAR(100) DEFAULT '',
    unit            VARCHAR(50) DEFAULT 'CONE',
    brand           VARCHAR(100) DEFAULT '',
    rate            DOUBLE DEFAULT 0,
    remarks         TEXT,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX (cone_item_code),
    INDEX (cone_no),
    INDEX (shade)
  )`);

  try { await pool.execute(`ALTER TABLE materials ADD COLUMN itemCode VARCHAR(100) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN itemCode VARCHAR(100) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE materials ADD COLUMN brand VARCHAR(100) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN brand VARCHAR(100) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN rate DOUBLE DEFAULT 0`); } catch (_) { }
  try {
    await pool.execute(`
      UPDATE materials m
      JOIN item_codes ic ON LOWER(TRIM(m.id)) = LOWER(TRIM(ic.mt_code))
      SET m.itemCode = ic.item_code
      WHERE (m.itemCode IS NULL OR m.itemCode = '') AND ic.mt_code IS NOT NULL AND ic.mt_code != ''
    `);
    await pool.execute(`
      UPDATE weight_capture wc
      JOIN item_codes ic ON LOWER(TRIM(wc.materialCode)) = LOWER(TRIM(ic.mt_code))
      SET wc.itemCode = ic.item_code
      WHERE (wc.itemCode IS NULL OR wc.itemCode = '') AND ic.mt_code IS NOT NULL AND ic.mt_code != ''
    `);

    // Auto-normalize any remaining materials to have official ST itemCode
    const [legacyMats] = await pool.execute(`
      SELECT id, itemCode FROM materials 
      WHERE itemCode IS NULL OR itemCode = '' OR itemCode LIKE 'MT%' OR itemCode LIKE 'M%'
    `);
    for (const row of legacyMats) {
      let code = String(row.itemCode || '').trim();
      const src = code || row.id;
      if (src.toUpperCase().startsWith('MT')) {
        code = src.toUpperCase().replace(/^MT/, 'ST');
      } else if (/^M\d+/i.test(src)) {
        const digits = src.replace(/\D/g, '');
        code = `ST${digits.padStart(5, '0')}`;
      }
      if (code && code.startsWith('ST')) {
        await pool.execute(`UPDATE materials SET itemCode = ? WHERE id = ?`, [code, row.id]);
      }
    }
  } catch (_) { }

  // Approval Requests
  await pool.execute(`CREATE TABLE IF NOT EXISTS approval_requests (
    id              VARCHAR(100) PRIMARY KEY,
    type            VARCHAR(100) NOT NULL,
    status          VARCHAR(50)  DEFAULT 'pending',
    requesterName   VARCHAR(255),
    requesterRole   VARCHAR(100),
    date            VARCHAR(100),
    lotId           VARCHAR(100),
    pieces          INT DEFAULT 0,
    personName      VARCHAR(255),
    isReissue       TINYINT DEFAULT 0,
    items           TEXT,
    materialId      VARCHAR(100),
    materialName    VARCHAR(255),
    reason          TEXT,
    rejectionReason TEXT,
    resolvedDate    VARCHAR(100)
  )`);

  // Purchase Orders
  await pool.execute(`CREATE TABLE IF NOT EXISTS purchase_orders (
    id                  VARCHAR(100) PRIMARY KEY,
    poNumber            VARCHAR(100),
    vendorName          VARCHAR(255),
    designName          VARCHAR(255),
    designCategory      VARCHAR(100),
    items               TEXT,
    subtotal            DOUBLE DEFAULT 0,
    taxRate             DOUBLE DEFAULT 18,
    tax                 DOUBLE DEFAULT 0,
    total               DOUBLE DEFAULT 0,
    date                VARCHAR(100),
    deliveryDate        VARCHAR(100),
    status              VARCHAR(100),
    supervisorName      VARCHAR(255) DEFAULT '',
    gate_scanned        VARCHAR(255) DEFAULT '',
    gate_scanned_at     VARCHAR(100) DEFAULT '',
    material_scanned    VARCHAR(255) DEFAULT '',
    material_scanned_at VARCHAR(100) DEFAULT '',
    store_scanned       VARCHAR(255) DEFAULT '',
    store_scanned_at    VARCHAR(100) DEFAULT ''
  )`);
  try {
    await pool.execute(`CREATE UNIQUE INDEX idx_po_number ON purchase_orders (poNumber)`);
  } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN lotNo VARCHAR(255) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN in_stock_total DOUBLE DEFAULT 0`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN virtual_allotment_total DOUBLE DEFAULT 0`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN balance_total DOUBLE DEFAULT 0`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN lot_nos VARCHAR(500) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN balance_sheet_json LONGTEXT NULL`); } catch (_) { }

  // Vendors
  await pool.execute(`CREATE TABLE IF NOT EXISTS vendors (
    id              VARCHAR(100) PRIMARY KEY,
    name            VARCHAR(255) NOT NULL,
    email           VARCHAR(255),
    address         TEXT,
    materialsJoined TEXT
  )`);

  // Settings (key-value store)
  await pool.execute(`CREATE TABLE IF NOT EXISTS settings (
    setting_key     VARCHAR(100) PRIMARY KEY,
    setting_value   TEXT
  )`);

  // Issue Logs
  await pool.execute(`CREATE TABLE IF NOT EXISTS issue_logs (
    id          VARCHAR(100) PRIMARY KEY,
    lotId       VARCHAR(100),
    isReissue   TINYINT DEFAULT 0,
    isReturn    TINYINT DEFAULT 0,
    category    VARCHAR(100),
    volume      INT DEFAULT 0,
    personName  VARCHAR(255),
    receiverName VARCHAR(255) DEFAULT '',
    receiverDept VARCHAR(100) DEFAULT '',
    date        VARCHAR(100),
    materials   TEXT
  )`);
  try { await pool.execute(`ALTER TABLE issue_logs ADD COLUMN receiverName VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE issue_logs ADD COLUMN receiverDept VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE issue_logs ADD COLUMN remarks TEXT`); } catch (_) { }

  // Design History Logs
  await pool.execute(`CREATE TABLE IF NOT EXISTS design_history (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    lotId       VARCHAR(100) NOT NULL,
    action      VARCHAR(50) NOT NULL,
    actorName   VARCHAR(255) NOT NULL,
    timestamp   VARCHAR(100) NOT NULL,
    details     TEXT
  )`);

  // System-Wide Activity & Audit Logs (All Panels: Tab Shifts, Changes, Checks)
  await pool.execute(`CREATE TABLE IF NOT EXISTS system_activity_logs (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    panel       VARCHAR(120) NOT NULL,
    tab         VARCHAR(120) DEFAULT '',
    action      VARCHAR(80) NOT NULL,
    entityType  VARCHAR(80) DEFAULT '',
    entityId    VARCHAR(150) DEFAULT '',
    actorName   VARCHAR(120) DEFAULT 'System',
    actorRole   VARCHAR(60) DEFAULT '',
    details     TEXT,
    changesJson LONGTEXT,
    ipAddress   VARCHAR(64) DEFAULT '',
    createdAt   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_sal_panel (panel),
    INDEX idx_sal_action (action),
    INDEX idx_sal_actor (actorName),
    INDEX idx_sal_created (createdAt)
  )`);

  // Scans Log
  await pool.execute(`CREATE TABLE IF NOT EXISTS scans (
    id             INT PRIMARY KEY AUTO_INCREMENT,
    lot_number     VARCHAR(100),
    scan_type      VARCHAR(100),
    person_name    VARCHAR(255) NOT NULL,
    material_name  VARCHAR(255) NOT NULL,
    quantity       DOUBLE DEFAULT 0,
    supplier_name  VARCHAR(255) NOT NULL,
    scanned_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    rgp_payload    TEXT NULL
  )`);

  // Unified Scan App Tracking Table (RGP, PO, Zip, Dori with updated_at)
  await pool.execute(`CREATE TABLE IF NOT EXISTS scan_app (
    id             INT PRIMARY KEY AUTO_INCREMENT,
    reference_no   VARCHAR(150) NOT NULL,
    module_type    VARCHAR(50) DEFAULT 'GENERAL',
    scan_type      VARCHAR(100) NOT NULL,
    person_name    VARCHAR(255) DEFAULT '',
    material_name  VARCHAR(255) DEFAULT '',
    quantity       DOUBLE DEFAULT 0,
    supplier_name  VARCHAR(255) DEFAULT '',
    status         VARCHAR(50) DEFAULT 'Scanned',
    scanned_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);

  // ZIP PO Orders Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS zip (
    id                   INT PRIMARY KEY AUTO_INCREMENT,
    Lot_Number           VARCHAR(100) NOT NULL UNIQUE,
    Garment_Type         VARCHAR(255) DEFAULT '',
    Style                VARCHAR(255) DEFAULT '',
    Fabric               VARCHAR(255) DEFAULT '',
    Total_Pieces         INT DEFAULT 0,
    Issue_Date           VARCHAR(100) DEFAULT '',
    Supervisor           VARCHAR(255) DEFAULT '',
    Priority             VARCHAR(100) DEFAULT 'Normal',
    Selected_Placements  TEXT,
    Placement_Quantities TEXT,
    Placement_Zip_Types  TEXT,
    Zip_Selections       TEXT,
    Zip_Quality_Data     TEXT,
    Total_Cost           DOUBLE DEFAULT 0,
    Saved_At             TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    Gate_Entry_Person    VARCHAR(255) DEFAULT '',
    Gate_Entry_Date      VARCHAR(100) DEFAULT '',
    Material_Received_By VARCHAR(255) DEFAULT '',
    Material_Received_Date VARCHAR(100) DEFAULT '',
    Supplier_Name        VARCHAR(255) DEFAULT '',
    Material_Entry_Date  VARCHAR(100) DEFAULT '',
    zip_payload          LONGTEXT
  )`);
  // Add scanner columns to zip if upgrading from older schema
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Gate_Entry_Person VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Gate_Entry_Date VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Material_Received_By VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Material_Received_Date VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Supplier_Name VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Supplier_Entry_Person VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN Material_Entry_Date VARCHAR(100) DEFAULT ''`); } catch (_) { }
  // Add PO number column to zip
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN po_number VARCHAR(30) DEFAULT ''`); } catch (_) { }
  // Drop UNIQUE constraint on Lot_Number in zip table so same lot can have multiple orders (new SR NO each time)
  try { await pool.execute(`ALTER TABLE zip DROP INDEX Lot_Number`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip DROP INDEX lot_number`); } catch (_) { }
  // Add version column so duplicate lots are tracked as Version 1, Version 2, etc.
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN version INT DEFAULT 1`); } catch (_) { }
  // Add PO number column to doori
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN po_number VARCHAR(30) DEFAULT ''`); } catch (_) { }
  // Drop UNIQUE constraint on Lot_Number in doori — same lot can have multiple versioned orders
  try { await pool.execute(`ALTER TABLE doori DROP INDEX Lot_Number`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori DROP INDEX lot_number`); } catch (_) { }
  // Add version column to doori so duplicate lots show as Version 1, Version 2, etc.
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN version INT DEFAULT 1`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN Supplier_Entry_Person VARCHAR(255) DEFAULT ''`); } catch (_) { }
  // Seed PO counters if missing
  try { await pool.execute(`INSERT IGNORE INTO settings (setting_key, setting_value) VALUES ('zip_po_counter', '0')`); } catch (_) { }
  try { await pool.execute(`INSERT IGNORE INTO settings (setting_key, setting_value) VALUES ('doori_po_counter', '0')`); } catch (_) { }



  // DOORI PO Orders Table (ensure all columns exist)
  await pool.execute(`CREATE TABLE IF NOT EXISTS doori (
    id                   INT PRIMARY KEY AUTO_INCREMENT,
    Lot_Number           VARCHAR(100) NOT NULL UNIQUE,
    Garment_Type         VARCHAR(255) DEFAULT '',
    Style                VARCHAR(255) DEFAULT '',
    Fabric               VARCHAR(255) DEFAULT '',
    Total_Pieces         INT DEFAULT 0,
    Issue_Date           VARCHAR(100) DEFAULT '',
    Timestamp            VARCHAR(100) DEFAULT '',
    Supervisor           VARCHAR(255) DEFAULT '',
    Dori_Selections      TEXT,
    Selected_Placements  TEXT,
    Placement_Quantities TEXT,
    Placement_Dori_Types TEXT,
    Total_Cost           DOUBLE DEFAULT 0,
    Gate_Entry_Person    VARCHAR(255) DEFAULT '',
    Gate_Entry_Date      VARCHAR(100) DEFAULT '',
    Material_Received_By VARCHAR(255) DEFAULT '',
    Material_Received_Date VARCHAR(100) DEFAULT '',
    Supplier_Name        VARCHAR(255) DEFAULT '',
    Supplier_Entry_Person VARCHAR(255) DEFAULT '',
    Material_Entry_Date  VARCHAR(100) DEFAULT '',
    dori_payload         LONGTEXT
  )`);

  // Cutting Header Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS cutting_header (
    id INT AUTO_INCREMENT PRIMARY KEY,
    Lot_Number VARCHAR(255),
    StartRow INT,
    NumRows INT,
    HeaderCols INT,
    Fabric VARCHAR(255),
    Garment_Type VARCHAR(255),
    Style VARCHAR(255),
    Sizes VARCHAR(255),
    Shades TEXT,
    Saved_At VARCHAR(255),
    Date_of_Issue VARCHAR(255),
    Supervisor VARCHAR(255),
    Image_Url TEXT,
    Party_Name VARCHAR(255),
    Brand VARCHAR(255),
    Season VARCHAR(255),
    Direct_Stitching VARCHAR(255),
    Challan_History TEXT,
    Zip_Order_Date VARCHAR(255),
    Zip_Received_Date VARCHAR(255),
    WIP_Status TEXT,
    Completed_Status TEXT,
    MWK VARCHAR(255),
    JobOrder_Date VARCHAR(255),
    Manpower INT,
    Cutting_Qty INT,
    Stitching_Issue_Qty INT,
    Priority VARCHAR(255),
    Sticker VARCHAR(255),
    zip_payload LONGTEXT
  )`);

  // Cuttings Matrix Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS cuttings_matrix (
    id INT AUTO_INCREMENT PRIMARY KEY,
    header_id INT,
    Lot_No VARCHAR(100),
    Color VARCHAR(100),
    Cutting_Table INT,
    M INT,
    L INT,
    XL INT,
    XXL INT,
    Total_Pcs INT
  )`);
  try {
    await pool.execute('ALTER TABLE cutting_header ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
  } catch (_) { }

  // Returnable Gate Pass (RGP) Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS rgp (
    id                   INT PRIMARY KEY AUTO_INCREMENT,
    rgpNo                VARCHAR(100) NOT NULL UNIQUE,
    date                 VARCHAR(100) NOT NULL,
    vendor               VARCHAR(255) NOT NULL,
    rgpType              VARCHAR(100) NOT NULL,
    department           VARCHAR(100) DEFAULT '',
    purpose              VARCHAR(255) DEFAULT '',
    expectedReturnDate   VARCHAR(100) DEFAULT '',
    vehicleNo            VARCHAR(100) DEFAULT '',
    preparedBy           VARCHAR(255) DEFAULT '',
    authorizedBy         VARCHAR(255) DEFAULT '',
    remarks              TEXT,
    entries                  LONGTEXT,
    status                   VARCHAR(50) DEFAULT 'Dispatched',
    material_out_scanned     VARCHAR(255) DEFAULT '',
    material_out_scanned_at  VARCHAR(100) DEFAULT '',
    material_return_scanned  VARCHAR(255) DEFAULT '',
    material_return_scanned_at VARCHAR(100) DEFAULT '',
    gate_entry_scanned       VARCHAR(255) DEFAULT '',
    gate_entry_scanned_at    VARCHAR(100) DEFAULT '',
    createdAt                TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN entries LONGTEXT`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN status VARCHAR(50) DEFAULT 'Dispatched'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN material_out_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN material_out_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN material_return_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN material_return_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN gate_entry_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN gate_entry_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }

  // RGP Dyeing Issue Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS rgp_dyeing_issue (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    slipId      VARCHAR(100) NOT NULL UNIQUE,
    rgpNo       VARCHAR(100) NOT NULL,
    lotNo       VARCHAR(255) DEFAULT '',
    itemName    VARCHAR(500) DEFAULT '',
    vendor      VARCHAR(255) DEFAULT '',
    receiverName VARCHAR(255) NOT NULL,
    department  VARCHAR(100) DEFAULT '',
    qty         DECIMAL(12, 2) NOT NULL DEFAULT 0,
    totalRgpQty DECIMAL(12, 2) DEFAULT 0,
    date        VARCHAR(100) NOT NULL,
    remarks     TEXT,
    issuedBy    VARCHAR(255) DEFAULT '',
    createdAt   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  // Old RGP (Historical Returnable Gate Pass Archive synced from Google Sheets)
  await pool.execute(`CREATE TABLE IF NOT EXISTS old_rgp (
    rgp_no VARCHAR(100) PRIMARY KEY,
    date VARCHAR(100) DEFAULT '',
    rgp_type VARCHAR(100) DEFAULT '',
    department VARCHAR(100) DEFAULT '',
    vendor VARCHAR(255) DEFAULT '',
    purpose VARCHAR(255) DEFAULT '',
    item_description TEXT DEFAULT NULL,
    quantity_sent VARCHAR(100) DEFAULT '',
    uom VARCHAR(50) DEFAULT '',
    expected_return_date VARCHAR(100) DEFAULT '',
    vehicle_no VARCHAR(100) DEFAULT '',
    authorized_by VARCHAR(255) DEFAULT '',
    returned_quantity VARCHAR(100) DEFAULT '',
    return_date VARCHAR(100) DEFAULT '',
    remarks TEXT DEFAULT NULL,
    status VARCHAR(100) DEFAULT '',
    prepared_by VARCHAR(255) DEFAULT '',
    gate_in_at VARCHAR(100) DEFAULT '',
    gate_in_by VARCHAR(100) DEFAULT '',
    gate_out_at VARCHAR(100) DEFAULT '',
    gate_out_by VARCHAR(100) DEFAULT '',
    raw_main_json LONGTEXT,
    items_json LONGTEXT,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_old_rgp_vendor (vendor(191)),
    INDEX idx_old_rgp_type (rgp_type),
    INDEX idx_old_rgp_status (status),
    INDEX idx_old_rgp_date (date)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // Old Dori (Historical Dori PO Archive synced from Google Sheets dori_google_sheet)
  await pool.execute(`CREATE TABLE IF NOT EXISTS old_doori (
    id INT PRIMARY KEY AUTO_INCREMENT,
    record_key VARCHAR(255) NOT NULL UNIQUE,
    Timestamp VARCHAR(100) DEFAULT '',
    Lot_Number VARCHAR(100) DEFAULT '',
    Garment_Type VARCHAR(255) DEFAULT '',
    Style VARCHAR(255) DEFAULT '',
    Fabric VARCHAR(255) DEFAULT '',
    Total_Pieces INT DEFAULT 0,
    Issue_Date VARCHAR(100) DEFAULT '',
    Supervisor VARCHAR(255) DEFAULT '',
    Dori_Selections LONGTEXT,
    Selected_Placements LONGTEXT,
    Placement_Quantities LONGTEXT,
    Placement_Dori_Types LONGTEXT,
    Total_Cost VARCHAR(100) DEFAULT '',
    Color_Breakdown LONGTEXT,
    Dori_Requirements LONGTEXT,
    PDF_Generated_Date VARCHAR(100) DEFAULT '',
    Gate_Entry_Person VARCHAR(255) DEFAULT '',
    Gate_Entry_Date VARCHAR(100) DEFAULT '',
    Material_Received_By VARCHAR(255) DEFAULT '',
    Material_Received_Date VARCHAR(100) DEFAULT '',
    Supplier_Name VARCHAR(255) DEFAULT '',
    Material_Entry_Date VARCHAR(100) DEFAULT '',
    sheet_updated_at VARCHAR(100) DEFAULT '',
    row_hash VARCHAR(64) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_old_doori_lot (Lot_Number),
    INDEX idx_old_doori_sup (Supervisor(191)),
    INDEX idx_old_doori_date (Issue_Date),
    INDEX idx_old_doori_updated (updated_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // Old Zip (Historical Zip PO Archive synced from Google Sheets zip_google_sheet)
  await pool.execute(`CREATE TABLE IF NOT EXISTS old_zip (
    id INT PRIMARY KEY AUTO_INCREMENT,
    record_key VARCHAR(255) NOT NULL UNIQUE,
    Timestamp VARCHAR(100) DEFAULT '',
    Lot_Number VARCHAR(100) DEFAULT '',
    Garment_Type VARCHAR(255) DEFAULT '',
    Style VARCHAR(255) DEFAULT '',
    Fabric VARCHAR(255) DEFAULT '',
    Total_Pieces INT DEFAULT 0,
    Issue_Date VARCHAR(100) DEFAULT '',
    Supervisor VARCHAR(255) DEFAULT '',
    Zip_Selections LONGTEXT,
    Selected_Placements LONGTEXT,
    Placement_Quantities LONGTEXT,
    Placement_Zip_Types LONGTEXT,
    Total_Cost VARCHAR(100) DEFAULT '',
    Color_Breakdown LONGTEXT,
    Zip_Requirements LONGTEXT,
    PDF_Generated_Date VARCHAR(100) DEFAULT '',
    Gate_Entry_Person VARCHAR(255) DEFAULT '',
    Gate_Entry_Date VARCHAR(100) DEFAULT '',
    Material_Received_By VARCHAR(255) DEFAULT '',
    Material_Received_Date VARCHAR(100) DEFAULT '',
    Supplier_Name VARCHAR(255) DEFAULT '',
    Material_Entry_Date VARCHAR(100) DEFAULT '',
    Approval_ID VARCHAR(100) DEFAULT '',
    Approval_Status VARCHAR(100) DEFAULT '',
    Approval_Request_Date VARCHAR(100) DEFAULT '',
    Approval_Decision_Date VARCHAR(100) DEFAULT '',
    Approved_By VARCHAR(255) DEFAULT '',
    Approver_Comments TEXT DEFAULT NULL,
    Approval_Link TEXT DEFAULT NULL,
    sheet_updated_at VARCHAR(100) DEFAULT '',
    row_hash VARCHAR(64) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_old_zip_lot (Lot_Number),
    INDEX idx_old_zip_sup (Supervisor(191)),
    INDEX idx_old_zip_date (Issue_Date),
    INDEX idx_old_zip_updated (updated_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

  // Weight Capture Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS weight_capture (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    materialCode    VARCHAR(100),
    materialName    VARCHAR(255),
    unit            VARCHAR(50) DEFAULT 'Pcs',
    category        VARCHAR(100),
    supplier        VARCHAR(255),
    lotNo           VARCHAR(100),
    poNumber        VARCHAR(100),
    invoiceNo       VARCHAR(100),
    storeLocation   VARCHAR(255),
    storeIncharge   VARCHAR(100),
    grossWeightKg   DOUBLE DEFAULT 0,
    tareWeightKg    DOUBLE DEFAULT 0,
    netWeightKg     DOUBLE DEFAULT 0,
    weightPerPieceG DOUBLE DEFAULT 0,
    sampleQty       INT DEFAULT 10,
    sampleWeightKg  DOUBLE DEFAULT 0,
    pieces          INT DEFAULT 0,
    packets         INT DEFAULT 1,
    barcodeId       VARCHAR(100),
    status          VARCHAR(50) DEFAULT 'Captured',
    approvalStatus  VARCHAR(50) DEFAULT 'Approved',
    approvedBy      VARCHAR(100) NULL,
    approvedAt      DATETIME NULL,
    rejectionReason TEXT NULL,
    entryMode       VARCHAR(50) DEFAULT 'Weight Machine',
    remarks         TEXT,
    capturedAt      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN approvalStatus VARCHAR(50) DEFAULT 'Approved'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN approvedBy VARCHAR(100) NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN approvedAt DATETIME NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN rejectionReason TEXT NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN entryMode VARCHAR(50) DEFAULT 'Weight Machine'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE weight_capture ADD COLUMN imageUrl LONGTEXT NULL`); } catch (_) { }

  // Material Price Change History Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS material_price_history (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    materialId    VARCHAR(100),
    itemCode      VARCHAR(100),
    materialName  VARCHAR(255),
    oldRate       DOUBLE DEFAULT 0,
    newRate       DOUBLE DEFAULT 0,
    policy        VARCHAR(50) DEFAULT 'fcfs',
    changedBy     VARCHAR(100) DEFAULT 'System',
    reason        VARCHAR(255) DEFAULT 'Inward / Price Update',
    changedAt     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  try { await pool.execute(`CREATE INDEX idx_mph_mat ON material_price_history (materialId)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_mph_item ON material_price_history (itemCode)`); } catch (_) { }

  // Dedicated Accepted Orders Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS order_accepted (
    id              INT AUTO_INCREMENT PRIMARY KEY,
    poNumber        VARCHAR(100) NOT NULL,
    poId            VARCHAR(50),
    vendorName      VARCHAR(255),
    materialName    VARCHAR(255),
    orderedQty      DECIMAL(10,2) DEFAULT 0,
    acceptedQty     DECIMAL(10,2) DEFAULT 0,
    extraQty        DECIMAL(10,2) DEFAULT 0,
    invoiceNo       VARCHAR(100),
    invoiceDate     VARCHAR(100),
    storeLocation   VARCHAR(255),
    approvedBy      VARCHAR(100) DEFAULT 'Admin',
    status          VARCHAR(50) DEFAULT 'Accepted',
    remarks         TEXT,
    acceptedAt      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  // Dedicated Extra Material Issues Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS extra_material_issues (
    id               INT AUTO_INCREMENT PRIMARY KEY,
    voucher_id       VARCHAR(100) NOT NULL,
    lot_id           VARCHAR(100) NOT NULL,
    style            VARCHAR(100) DEFAULT '',
    brand            VARCHAR(100) DEFAULT '',
    category         VARCHAR(100) DEFAULT '',
    season           VARCHAR(100) DEFAULT '',
    pieces           INT DEFAULT 0,
    issuer_name      VARCHAR(255) DEFAULT '',
    receiver_name    VARCHAR(255) DEFAULT '',
    receiver_dept    VARCHAR(255) DEFAULT '',
    material_id      VARCHAR(100) DEFAULT '',
    material_name    VARCHAR(255) DEFAULT '',
    bom_item_name    VARCHAR(255) DEFAULT '',
    bom_item_detail  TEXT,
    unit             VARCHAR(50) DEFAULT 'Pcs',
    base_qty         DECIMAL(12,2) DEFAULT 0,
    extra_qty        DECIMAL(12,2) DEFAULT 0,
    extra_percentage DECIMAL(8,2) DEFAULT 0,
    max_allowed_qty  DECIMAL(12,2) DEFAULT 0,
    excess_qty       DECIMAL(12,2) DEFAULT 0,
    reason           TEXT,
    remarks          TEXT,
    status           VARCHAR(50) DEFAULT 'Issued',
    is_reissue       TINYINT DEFAULT 1,
    exceeds_limit    TINYINT DEFAULT 0,
    approved_by      VARCHAR(255) DEFAULT '',
    approved_at      VARCHAR(100) DEFAULT '',
    rejection_reason TEXT,
    issue_date       VARCHAR(100) DEFAULT '',
    items_payload    LONGTEXT,
    created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  // Dedicated Bone Issue Table (store bone issues separately)
  await pool.execute(`CREATE TABLE IF NOT EXISTS bone_issue (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    slip_no       VARCHAR(100) NOT NULL UNIQUE,
    lot_no        VARCHAR(100) NOT NULL,
    rolls         INT DEFAULT 1,
    issuer_name   VARCHAR(255) DEFAULT '',
    receiver_name VARCHAR(255) DEFAULT '',
    issue_date    VARCHAR(100) DEFAULT '',
    style         VARCHAR(255) DEFAULT '',
    brand         VARCHAR(255) DEFAULT '',
    garment_type  VARCHAR(255) DEFAULT '',
    fabric        VARCHAR(255) DEFAULT '',
    quantity      INT DEFAULT 0,
    shade         VARCHAR(255) DEFAULT '',
    size          VARCHAR(255) DEFAULT '',
    remarks       TEXT,
    payload       LONGTEXT,
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);
  try { await pool.execute(`CREATE INDEX idx_bone_issue_lot ON bone_issue (lot_no)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_bone_issue_date ON bone_issue (issue_date)`); } catch (_) { }
  try { await pool.execute(`INSERT IGNORE INTO settings (setting_key, setting_value) VALUES ('bone_issue_counter', '0')`); } catch (_) { }

  // Dedicated Elastic Issue Table (store elastic issues separately)
  await pool.execute(`CREATE TABLE IF NOT EXISTS elastic_issue (
    id            INT AUTO_INCREMENT PRIMARY KEY,
    slip_no       VARCHAR(100) NOT NULL UNIQUE,
    lot_no        VARCHAR(100) NOT NULL,
    rolls         INT DEFAULT 1,
    issuer_name   VARCHAR(255) DEFAULT '',
    receiver_name VARCHAR(255) DEFAULT '',
    issue_date    VARCHAR(100) DEFAULT '',
    style         VARCHAR(255) DEFAULT '',
    brand         VARCHAR(255) DEFAULT '',
    garment_type  VARCHAR(255) DEFAULT '',
    fabric        VARCHAR(255) DEFAULT '',
    quantity      INT DEFAULT 0,
    shade         VARCHAR(255) DEFAULT '',
    size          VARCHAR(255) DEFAULT '',
    elastic_width VARCHAR(100) DEFAULT '',
    unit_type     VARCHAR(50) DEFAULT 'inch',
    elastic_size_input DECIMAL(10, 4) DEFAULT 0,
    elastic_per_pc_mtr DECIMAL(10, 4) DEFAULT 0,
    total_elastic_mtr  DECIMAL(12, 4) DEFAULT 0,
    tape_per_pc_mtr    DECIMAL(10, 4) DEFAULT 0,
    total_tape_mtr     DECIMAL(12, 4) DEFAULT 0,
    supervisor_name    VARCHAR(255) DEFAULT '',
    remarks       TEXT,
    multiplier    VARCHAR(100) DEFAULT '',
    multiplier_op VARCHAR(50) DEFAULT 'multiply',
    other_items   LONGTEXT,
    payload       LONGTEXT,
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);
  try { await pool.execute(`CREATE INDEX idx_elastic_issue_lot ON elastic_issue (lot_no)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_elastic_issue_date ON elastic_issue (issue_date)`); } catch (_) { }
  await ensureElasticIssueColumns();
  try { await pool.execute(`INSERT IGNORE INTO settings (setting_key, setting_value) VALUES ('elastic_issue_counter', '0')`); } catch (_) { }

  // High-performance database query indexes
  try { await pool.execute(`CREATE INDEX idx_materials_stock ON materials (stock)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_materials_category ON materials (category)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_materials_name ON materials (name(191))`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_materials_location ON materials (location(191))`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_materials_poNumber ON materials (poNumber)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_designs_status ON designs (status)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_designs_lotNo2 ON designs (lotNo2)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_designs_brand ON designs (brand)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_designs_category ON designs (category)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_approval_status ON approval_requests (status)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_cutting_header_lot ON cutting_header (Lot_Number)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_cuttings_matrix_lot ON cuttings_matrix (Lot_No)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_po_vendor ON purchase_orders (vendorName(191))`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_weight_capture_mat ON weight_capture (materialName(191))`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_weight_capture_lot ON weight_capture (lotNo)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_weight_capture_code ON weight_capture (materialCode)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_weight_capture_status_date ON weight_capture (approvalStatus, capturedAt)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_cuttings_matrix_header ON cuttings_matrix (header_id)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_extra_mat_lot ON extra_material_issues (lot_id)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_order_acc_po ON order_accepted (poNumber)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_material_transfers_code ON material_transfers (materialCode)`); } catch (_) { }
  try { await pool.execute(`CREATE INDEX idx_warehouse_locations_wh ON warehouse_locations (warehouse(191))`); } catch (_) { }

  // ── Initial Configuration Seed (Only settings/vendors if empty) ───────────

  const [[{ count: vCount }]] = await pool.execute('SELECT COUNT(*) as count FROM vendors');
  if (vCount === 0) {
    for (const v of initialVendors) {
      await pool.execute(
        'INSERT INTO vendors (id,name,email,address,materialsJoined) VALUES (?,?,?,?,?)',
        [v.id, v.name, v.email, v.address, v.materialsJoined]
      );
    }
  }

  const [[{ count: sCount }]] = await pool.execute('SELECT COUNT(*) as count FROM settings');
  if (sCount === 0) {
    await pool.execute('REPLACE INTO settings (setting_key,setting_value) VALUES (?,?)',
      ['accessories_list', JSON.stringify(initialAccessories)]);
    await pool.execute('REPLACE INTO settings (setting_key,setting_value) VALUES (?,?)',
      ['designers_list', JSON.stringify(initialDesigners)]);
  } else {
    // Sanitize any legacy dummy designer names
    try {
      const [dRows] = await pool.execute("SELECT setting_value FROM settings WHERE setting_key = 'designers_list'");
      if (dRows.length > 0) {
        const parsed = JSON.parse(dRows[0].setting_value);
        if (Array.isArray(parsed)) {
          const cleaned = parsed.filter(d => !['sarah connor', 'michael scott'].includes(String(d).toLowerCase().trim()));
          const finalDesigners = cleaned.length > 0 ? (cleaned.includes('Admin') ? cleaned : ['Admin', ...cleaned]) : ['Admin'];
          await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('designers_list', ?)", [JSON.stringify(finalDesigners)]);
        }
      }
    } catch (_) { }
  }

  // Material Transfers Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS material_transfers (
    id               INT PRIMARY KEY AUTO_INCREMENT,
    materialCode     VARCHAR(50)   NOT NULL,
    materialName     VARCHAR(255)  NOT NULL,
    fromLocation     VARCHAR(255)  NOT NULL,
    toLocation       VARCHAR(255)  NOT NULL,
    quantity         INT           DEFAULT 0,
    transferType     VARCHAR(50)   DEFAULT 'packet',
    operator         VARCHAR(255)  DEFAULT 'Admin',
    transferredAt    DATETIME      DEFAULT CURRENT_TIMESTAMP
  )`);

  // Warehouse Locations Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS warehouse_locations (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    code        VARCHAR(255) NOT NULL UNIQUE,
    warehouse   VARCHAR(255) NOT NULL,
    capacity    INT DEFAULT 20
  )`);

  // Transaction Cancellations Audit Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS transaction_cancellations (
    id               INT PRIMARY KEY AUTO_INCREMENT,
    transactionType  VARCHAR(50)   NOT NULL,
    transactionRef   VARCHAR(100)  NOT NULL,
    reason           VARCHAR(255)  NOT NULL,
    remarks          TEXT,
    cancelledBy      VARCHAR(255)  NOT NULL,
    cancelledAt      DATETIME      DEFAULT CURRENT_TIMESTAMP,
    status           VARCHAR(50)   DEFAULT 'Cancelled',
    meta             LONGTEXT
  )`);
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN cancellation_reason VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN cancelled_by VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN cancelled_at DATETIME NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN requisitionRaisedBy VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN preparedBy VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN approvedBy VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN remarks TEXT`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN supervisorName VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN supervisor_name VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN gate_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN gate_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN material_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN material_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN store_scanned VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN store_scanned_at VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE purchase_orders ADD COLUMN lotNo VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN cancellation_reason VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN cancelled_by VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE rgp ADD COLUMN cancelled_at DATETIME NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN status VARCHAR(50) DEFAULT 'Active'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN cancellation_reason VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN cancelled_by VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE zip ADD COLUMN cancelled_at DATETIME NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN status VARCHAR(50) DEFAULT 'Active'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN cancellation_reason VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN cancelled_by VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE doori ADD COLUMN cancelled_at DATETIME NULL`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE scans ADD COLUMN status VARCHAR(50) DEFAULT 'Active'`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE scans ADD COLUMN cancellation_reason VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE scans ADD COLUMN cancelled_by VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE scans ADD COLUMN cancelled_at DATETIME NULL`); } catch (_) { }

  // Dedicated Lot Operations Summary Table
  await pool.execute(`CREATE TABLE IF NOT EXISTS lot_operations_summary (
    id                      INT AUTO_INCREMENT PRIMARY KEY,
    lot_number              VARCHAR(100) NOT NULL UNIQUE,
    style                   VARCHAR(150) DEFAULT '',
    brand                   VARCHAR(150) DEFAULT '',
    fabric_type             VARCHAR(150) DEFAULT '',
    target_pcs              INT DEFAULT 0,
    rgp_count               INT DEFAULT 0,
    dori_count              INT DEFAULT 0,
    zip_count               INT DEFAULT 0,
    po_count                INT DEFAULT 0,
    extra_pieces_count      INT DEFAULT 0,
    scan_count              INT DEFAULT 0,
    total_rgp_pcs           INT DEFAULT 0,
    total_rgp_returned_pcs  INT DEFAULT 0,
    total_received_pcs      INT DEFAULT 0,
    vendors_summary         TEXT,
    materials_summary       TEXT,
    process_status          VARCHAR(100) DEFAULT 'In Progress',
    is_completed            TINYINT(1) DEFAULT 0,
    summary_json            LONGTEXT,
    updated_at              TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);

  // Auto-sync warehouse_locations from configured warehouse_racks settings if custom racks exist
  try {
    const [hallSetting] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key = ?', ['warehouse_halls']);
    if (!hallSetting || hallSetting.length === 0 || !hallSetting[0].setting_value) {
      const defaultHalls = ['Main Store'];
      await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('warehouse_halls', ?)", [JSON.stringify(defaultHalls)]);
    }

    const [rackSetting] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key = ?', ['warehouse_racks']);
    let parsedRacks = [];
    if (rackSetting && rackSetting.length > 0 && rackSetting[0].setting_value) {
      try {
        parsedRacks = JSON.parse(rackSetting[0].setting_value);
      } catch (_) { }
    }

    if (Array.isArray(parsedRacks) && parsedRacks.length > 0) {
      // Canonicalize all settings racks
      const cleanedMap = new Map();
      parsedRacks.forEach(r => {
        const rawCode = (r.code !== undefined && r.code !== null) ? String(r.code).trim() : (r.name || '');
        const cleanDisplay = canonicalizeLocationCode(rawCode, r.warehouse || 'Main Store');
        if (!cleanDisplay) return;
        const wh = cleanDisplay.includes(' - ') ? cleanDisplay.split(' - ')[0].trim() : (r.warehouse || 'Main Store');
        const shortRack = cleanDisplay.includes(' - ') ? cleanDisplay.split(' - ').slice(1).join(' - ') : cleanDisplay;
        if (!cleanedMap.has(cleanDisplay)) {
          cleanedMap.set(cleanDisplay, {
            id: r.id,
            name: shortRack,
            code: cleanDisplay,
            warehouse: wh,
            capacity: Number(r.capacity) > 0 ? Number(r.capacity) : 20
          });
        }
      });
      const cleanedRacks = Array.from(cleanedMap.values());
      await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('warehouse_racks', ?)", [JSON.stringify(cleanedRacks)]);
      await bulkSaveWarehouseLocations(cleanedRacks);
    }
  } catch (syncErr) {
    console.warn('[DB] Could not initialize/sync warehouse_locations on startup:', syncErr.message);
  }

  // ── High-Speed Performance Indexes for Large Datasets ─────────────────────
  const ensureIndex = async (table, indexName, columns) => {
    try {
      const [existing] = await pool.execute(`SHOW INDEX FROM ${table} WHERE Key_name = ?`, [indexName]);
      if (existing.length === 0) {
        await pool.execute(`CREATE INDEX ${indexName} ON ${table} (${columns})`);
      }
    } catch (_) { }
  };

  try {
    await Promise.all([
      // Weight Capture (Fast Lookups & Summaries)
      ensureIndex('weight_capture', 'idx_wc_po', 'poNumber'),
      ensureIndex('weight_capture', 'idx_wc_matcode', 'materialCode'),
      ensureIndex('weight_capture', 'idx_wc_inv', 'invoiceNo'),
      ensureIndex('weight_capture', 'idx_wc_barcode', 'barcodeId'),
      ensureIndex('weight_capture', 'idx_wc_approval', 'approvalStatus'),
      ensureIndex('weight_capture', 'idx_wc_captured', 'capturedAt'),
      ensureIndex('weight_capture', 'idx_wc_po_inv', 'poNumber, invoiceNo'),
      ensureIndex('weight_capture', 'idx_wc_storeloc', 'storeLocation'),
      ensureIndex('weight_capture', 'idx_wc_mat_loc_app', 'materialCode, storeLocation, approvalStatus'),
      ensureIndex('weight_capture', 'idx_wc_app_date', 'approvalStatus, capturedAt'),

      // Warehouse Racks
      ensureIndex('warehouse_locations', 'idx_whloc_code', 'code'),
      ensureIndex('warehouse_locations', 'idx_whloc_wh_code', 'warehouse, code'),

      // Purchase Orders
      ensureIndex('purchase_orders', 'idx_po_number', 'poNumber'),
      ensureIndex('purchase_orders', 'idx_po_vendor', 'vendorName'),
      ensureIndex('purchase_orders', 'idx_po_status', 'status'),
      ensureIndex('purchase_orders', 'idx_po_status_date', 'status, issueDate'),

      // Order Accepted
      ensureIndex('order_accepted', 'idx_oa_po', 'poNumber'),
      ensureIndex('order_accepted', 'idx_oa_inv', 'invoiceNo'),
      ensureIndex('order_accepted', 'idx_oa_mat', 'materialName'),
      ensureIndex('order_accepted', 'idx_oa_date', 'acceptedAt'),
      ensureIndex('order_accepted', 'idx_oa_po_mat', 'poNumber, materialName'),

      // Materials Catalog
      ensureIndex('materials', 'idx_mat_name', 'name'),
      ensureIndex('materials', 'idx_mat_category', 'category'),
      ensureIndex('materials', 'idx_mat_loc', 'location'),
      ensureIndex('materials', 'idx_mat_cat_name', 'category, name'),
      ensureIndex('materials', 'idx_mat_cat_stock', 'category, stock'),
      ensureIndex('materials', 'idx_mat_loc_stock', 'location, stock'),
      ensureIndex('materials', 'idx_mat_stock', 'stock'),
      ensureIndex('designs', 'idx_designs_status', 'status'),

      // Cutting & Operations
      ensureIndex('cutting_header', 'idx_ch_lot', 'Lot_Number'),
      ensureIndex('cutting_header', 'idx_ch_style', 'Style'),
      ensureIndex('cutting_header', 'idx_ch_party', 'Party_Name'),
      ensureIndex('cutting_header', 'idx_ch_updated', 'updated_at'),
      ensureIndex('cuttings_matrix', 'idx_cm_lot', 'Lot_No'),
      ensureIndex('cuttings_matrix', 'idx_cm_header', 'header_id'),
      ensureIndex('cuttings_matrix', 'idx_cm_lot_style', 'Lot_No, style'),

      // Material Transfers
      ensureIndex('material_transfers', 'idx_mt_code', 'materialCode'),
      ensureIndex('material_transfers', 'idx_mt_date', 'transferredAt'),
      ensureIndex('material_transfers', 'idx_mt_code_date', 'materialCode, transferredAt'),
      ensureIndex('material_transfers', 'idx_mt_from_to', 'fromLocation, toLocation'),

      // Operations & Approvals
      ensureIndex('zip', 'idx_zip_lot', 'Lot_Number'),
      ensureIndex('zip', 'idx_zip_po', 'po_number'),
      ensureIndex('doori', 'idx_doori_lot', 'Lot_Number'),
      ensureIndex('doori', 'idx_doori_po', 'po_number'),
      ensureIndex('rgp', 'idx_rgp_date', 'date'),
      ensureIndex('rgp', 'idx_rgp_status', 'status'),
      ensureIndex('rgp', 'idx_rgp_vendor', 'vendor(191)'),
      ensureIndex('item_code_ledger', 'idx_icl_item_code_created', 'item_code, created_at'),
      ensureIndex('item_code_ledger', 'idx_icl_lot_no', 'lot_no'),
      ensureIndex('item_code_ledger', 'idx_icl_po_number', 'po_number'),
      ensureIndex('item_codes', 'idx_ic_brand', 'brand'),
      ensureIndex('item_codes', 'idx_ic_category', 'category'),
      ensureIndex('item_codes', 'idx_ic_style', 'style'),
      ensureIndex('design_history', 'idx_dh_lot', 'lotId'),
      ensureIndex('design_history', 'idx_dh_action', 'action'),
      ensureIndex('extra_material_issues', 'idx_emi_lot', 'lot_id'),
      ensureIndex('extra_material_issues', 'idx_emi_status', 'status'),
      ensureIndex('lot_operations_summary', 'idx_los_status', 'process_status'),
      ensureIndex('issue_logs', 'idx_issue_lot', 'lotId'),
      ensureIndex('scans', 'idx_scans_lot_date', 'lot_number, scanned_at'),
      ensureIndex('scans', 'idx_scans_scan_type', 'scan_type'),
      ensureIndex('approval_requests', 'idx_ar_type_status', 'type, status'),
      ensureIndex('users', 'idx_users_email', 'email'),
      ensureIndex('users', 'idx_users_role', 'role')
    ]);
  } catch (_) { }

  try {
    await pool.execute(
      "INSERT INTO settings (setting_key, setting_value) VALUES ('schema_init_version', ?) ON DUPLICATE KEY UPDATE setting_value = ?",
      ['2026-12-28-item-codes-v1', '2026-12-28-item-codes-v1']
    );
  } catch (_) { }

  console.log('[DB] All tables and high-speed indexes ready.');
}

// ── Users ─────────────────────────────────────────────────────────────────────

// Helper to format Date/ISO string to MySQL DATETIME format in local timezone (YYYY-MM-DD HH:mm:ss)
const toMysqlDatetime = (dateInput) => {
  if (!dateInput) return null;
  const d = (dateInput instanceof Date) ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return null;

  const pad = (n) => String(n).padStart(2, '0');
  const year = d.getFullYear();
  const month = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  const hours = pad(d.getHours());
  const minutes = pad(d.getMinutes());
  const seconds = pad(d.getSeconds());

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
};

export const findExistingMaterial = async ({ id, itemCode, name } = {}) => {
  const cleanId = (id || '').trim();
  const cleanCode = (itemCode || '').trim();
  const cleanName = (name || '').trim();

  // 1. Direct ID match
  if (cleanId) {
    const [rows] = await pool.execute('SELECT * FROM materials WHERE LOWER(TRIM(id)) = LOWER(TRIM(?))', [cleanId]);
    if (rows.length > 0) return rows[0];
  }

  // 2. Direct itemCode match in materials table
  const searchCode = cleanCode || cleanId;
  if (searchCode) {
    const [codeRows] = await pool.execute(
      'SELECT * FROM materials WHERE LOWER(TRIM(itemCode)) = LOWER(TRIM(?)) OR LOWER(TRIM(id)) = LOWER(TRIM(?))',
      [searchCode, searchCode]
    );
    if (codeRows.length > 0) return codeRows[0];

    // 3. Mapping from item_codes table
    const [icRows] = await pool.execute(
      'SELECT mt_code FROM item_codes WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) AND mt_code IS NOT NULL AND mt_code != ""',
      [searchCode]
    );
    if (icRows.length > 0 && icRows[0].mt_code) {
      const [mtRows] = await pool.execute(
        'SELECT * FROM materials WHERE LOWER(TRIM(id)) = LOWER(TRIM(?))',
        [icRows[0].mt_code]
      );
      if (mtRows.length > 0) return mtRows[0];
    }

    // CRITICAL: Item codes are UNIQUE.
    // If searchCode was specified and no material with that itemCode was found,
    // do NOT fall back to matching a material with a different itemCode by name.
    // Return null so a new separate entry is created for this item code.
    return null;
  }

  // 4. Exact name match (case-insensitive) - ONLY IF NO itemCode / searchCode was specified!
  if (cleanName) {
    const [nameRows] = await pool.execute(
      'SELECT * FROM materials WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND (itemCode IS NULL OR itemCode = "" OR LOWER(TRIM(itemCode)) = LOWER(TRIM(id)))',
      [cleanName]
    );
    if (nameRows.length > 0) return nameRows[0];
  }

  return null;
};

export const addOrUpdateMaterialFromCapture = async (data) => {
  const name = (data.materialName || '').trim();
  const code = (data.materialCode || data.itemCode || '').trim();
  const pieces = Number(data.pieces) || 0;
  const packets = Number(data.packets) || 1;
  const unit = data.unit || 'Pcs';
  const category = data.category || 'Accessory';
  const location = data.storeLocation || data.location || 'Main Store';
  const poNumber = data.poNumber || 'N/A';
  const invoiceNo = data.invoiceNo || 'N/A';
  const supplier = data.supplier || 'N/A';
  const lotNo = data.lotNo || 'N/A';
  const personName = data.storeIncharge || data.personName || 'System';
  const netWeightKg = Number(data.netWeightKg) || 0;
  const imageUrl = await uploadBase64ToCloudinary(data.imageUrl || '', 'accessories/materials');

  if (!name && !code) return null;

  const existing = await findExistingMaterial({ id: code, itemCode: code, name });

  const itemRate = Number(data.rate || data.price || data.cost) || 0;
  const brand = data.brand || '';

  if (existing) {
    // Existing material found with SAME itemCode -> add pieces to stock and accumulate packets
    const updatedStock = (Number(existing.stock) || 0) + pieces;
    const updatedPackets = (Number(existing.packets) || 0) + packets;

    let pricingPolicy = 'fcfs';
    try {
      const p = await getSetting('material_pricing_policy');
      if (p) pricingPolicy = p;
    } catch (_) { }

    const existingStock = Number(existing.stock) || 0;
    let costToSet = existing.cost;

    if (pricingPolicy === 'update_all') {
      costToSet = itemRate > 0 ? itemRate : existing.cost;
      if (itemRate > 0) {
        await pool.execute(
          'UPDATE weight_capture SET rate = ? WHERE (LOWER(TRIM(materialCode)) = LOWER(TRIM(?)) OR LOWER(TRIM(itemCode)) = LOWER(TRIM(?))) AND approvalStatus = "Approved"',
          [itemRate, existing.id, existing.itemCode || code]
        ).catch(() => null);
      }
    } else {
      // FCFS: If existing stock > 0 and had a valid cost, retain old cost for current issue.
      // If existing stock was 0 or cost was 0, new incoming cost applies.
      costToSet = (existingStock <= 0 || !existing.cost || Number(existing.cost) === 0)
        ? (itemRate > 0 ? itemRate : existing.cost)
        : existing.cost;
    }

    if (Number(existing.cost) > 0 && itemRate > 0 && Number(existing.cost) !== itemRate) {
      await logMaterialPriceChange({
        materialId: existing.id,
        itemCode: existing.itemCode || code,
        materialName: existing.name || name,
        oldRate: existing.cost,
        newRate: itemRate,
        policy: pricingPolicy,
        changedBy: personName || 'Inward',
        reason: `Inward PO ${poNumber} / Inv ${invoiceNo} (+${pieces} ${unit})`
      });
    }

    await pool.execute(
      `UPDATE materials SET
        stock = ?,
        packets = ?,
        cost = ?,
        brand = COALESCE(NULLIF(?, ""), brand),
        unit = COALESCE(NULLIF(?, ""), unit),
        location = COALESCE(NULLIF(?, ""), location),
        category = COALESCE(NULLIF(?, ""), category),
        poNumber = COALESCE(NULLIF(?, ""), poNumber),
        invoiceNo = COALESCE(NULLIF(?, ""), invoiceNo),
        imageUrl = COALESCE(NULLIF(?, ""), imageUrl),
        itemCode = COALESCE(NULLIF(itemCode, ""), ?)
       WHERE id = ?`,
      [
        updatedStock,
        updatedPackets,
        costToSet,
        brand,
        data.unit || existing.unit,
        location || existing.location,
        category || existing.category,
        poNumber || existing.poNumber,
        invoiceNo || existing.invoiceNo,
        imageUrl || existing.imageUrl || '',
        (code && code.startsWith('ST')) ? code : (existing.itemCode || ''),
        existing.id
      ]
    );

    const ledgerCode = (code && code.startsWith('ST')) ? code : (existing.itemCode || code);
    if (ledgerCode) {
      if (itemRate > 0) {
        await pool.execute(
          'UPDATE item_codes SET rate = ? WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?))',
          [itemRate, ledgerCode]
        ).catch(() => null);
      }
      await pool.execute(
        'UPDATE item_codes SET mt_code = ? WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) AND (mt_code IS NULL OR mt_code = "")',
        [existing.id, ledgerCode]
      );
      try {
        await addLedgerEntrySql({
          item_code: ledgerCode,
          transaction_type: 'INWARD',
          po_number: poNumber,
          lot_no: lotNo,
          supplier_name: supplier,
          qty: pieces,
          net_wt: netWeightKg,
          uom: unit,
          location: location,
          person_name: personName,
          remarks: `Inward accumulated ${pieces} ${unit} (Total: ${updatedStock})`
        });
      } catch (lErr) {
        console.error('[DB] Ledger entry error:', lErr.message);
      }
    }

    console.log(`[DB] Accumulated stock for material ${existing.id} (${existing.name}): +${pieces} (New total: ${updatedStock}, Packets: ${updatedPackets}, PO: ${poNumber}, Invoice: ${invoiceNo})`);
    return existing.id;
  } else {
    // New material / different itemCode -> insert new separate entry into materials table
    const matId = (code && !code.startsWith('ST')) ? code : `M${Math.floor(1000 + Math.random() * 9000)}`;
    const finalItemCode = (code && code.startsWith('ST')) ? code : (data.itemCode || null);
    await pool.execute(
      'INSERT INTO materials (id, name, category, stock, unit, cost, threshold, color, location, packets, poNumber, invoiceNo, imageUrl, itemCode, brand) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [matId, name || 'Accessory Material', category, pieces, unit, itemRate, 50, 'Default', location, packets, poNumber, invoiceNo, imageUrl || '', finalItemCode, brand]
    );

    if (finalItemCode) {
      await pool.execute(
        'UPDATE item_codes SET mt_code = ? WHERE LOWER(TRIM(item_code)) = LOWER(TRIM(?)) AND (mt_code IS NULL OR mt_code = "")',
        [matId, finalItemCode]
      );
      try {
        await addLedgerEntrySql({
          item_code: finalItemCode,
          transaction_type: 'INWARD',
          po_number: poNumber,
          lot_no: lotNo,
          supplier_name: supplier,
          qty: pieces,
          net_wt: netWeightKg,
          uom: unit,
          location: location,
          person_name: personName,
          remarks: `Initial inward entry of ${pieces} ${unit}`
        });
      } catch (lErr) {
        console.error('[DB] Ledger entry error:', lErr.message);
      }
    }

    console.log(`[DB] Created new separate material in Stock DB: ${matId} - ${name} [${finalItemCode || 'No Code'}] (${pieces} ${unit}, ${packets} packets, PO: ${poNumber}, Invoice: ${invoiceNo})`);
    return matId;
  }
};

export const syncWeightCapturesToMaterials = async () => {
  try {
    const [captures] = await pool.execute(
      "SELECT materialCode, materialName, category, pieces, unit, storeLocation, packets, poNumber, invoiceNo, approvalStatus, itemCode FROM weight_capture ORDER BY id ASC"
    );
    for (const c of captures) {
      const code = (c.materialCode || c.itemCode || '').trim();
      const name = (c.materialName || 'Accessory Material').trim();
      const category = (c.category || 'Accessory').trim();
      const pieces = Number(c.pieces) || 0;
      const unit = c.unit || 'Pcs';
      const location = c.storeLocation || 'Main Store';
      const packets = Number(c.packets) || 1;
      const poNumber = c.poNumber || 'N/A';
      const invoiceNo = c.invoiceNo || 'N/A';

      if (!code && !name) continue;

      const existing = await findExistingMaterial({ id: code, itemCode: code, name });
      if (existing) {
        const newName = existing.name === 'Accessory Material' || !existing.name ? name : existing.name;
        const newCategory = existing.category === 'Accessory' || !existing.category ? category : existing.category;
        const newUnit = !existing.unit ? unit : existing.unit;
        const newPo = (!existing.poNumber || existing.poNumber === 'N/A') ? poNumber : existing.poNumber;
        const newInv = (!existing.invoiceNo || existing.invoiceNo === 'N/A') ? invoiceNo : existing.invoiceNo;
        const newLoc = (!existing.location || existing.location === 'Main Store') ? location : existing.location;

        await pool.execute(
          'UPDATE materials SET name = ?, category = ?, unit = ?, poNumber = ?, invoiceNo = ?, location = ? WHERE id = ?',
          [newName, newCategory, newUnit, newPo, newInv, newLoc, existing.id]
        );
      } else {
        const isApproved = c.approvalStatus === 'Approved' || !c.approvalStatus;
        const matId = (code && !code.startsWith('ST')) ? code : `M${Math.floor(1000 + Math.random() * 9000)}`;
        const finalItemCode = (code && code.startsWith('ST')) ? code : (c.itemCode || null);
        await pool.execute(
          'INSERT INTO materials (id, name, category, stock, unit, cost, threshold, color, location, packets, poNumber, invoiceNo, itemCode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [matId, name, category, isApproved ? pieces : 0, unit, 0, 50, 'Default', location, packets, poNumber, invoiceNo, finalItemCode]
        );
        console.log(`[DB] Synced weight capture material into DB: ${matId} - ${name} (PO: ${poNumber}, Invoice: ${invoiceNo})`);
      }
    }
  } catch (err) {
    console.error('[DB] Error syncing weight captures to materials:', err.message);
  }
};

export const getUserByEmail = async (email) => {
  if (!email) return null;
  const [rows] = await pool.execute('SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?))', [email]);
  return rows[0] || null;
};

// ── Material Capture & Stock Sync ─────────────────────────────────────────────

export const createMaterialCapture = async (data) => {
  const {
    materialCode, materialName, unit = 'Pcs', category = '', supplier = '',
    brand = '', rate = 0, price = 0,
    lotNo = '', poNumber = '', invoiceNo = '', storeLocation = '', storeIncharge = '',
    grossWeightKg = 0, tareWeightKg = 0, netWeightKg = 0, weightPerPieceG = 0,
    sampleQty = 0, sampleWeightKg = 0,
    pieces = 0, packets = 1, barcodeId = '',
    entryMode = (data.status === 'Manually' || data.status === 'Manual' || data.entryMode === 'Manually' || data.entryMode === 'Manual' || data.isManual || data.captureMethod === 'Manual' ? 'Manually' : 'Weight Machine'),
    status = data.status || entryMode,
    approvalStatus = 'Approved',
    remarks = '',
    imageUrl = ''
  } = data;

  const itemRate = Number(rate || price) || 0;
  const finalImageUrl = await uploadBase64ToCloudinary(imageUrl, 'accessories/weight_capture');

  const [result] = await pool.execute(
    `INSERT INTO weight_capture
     (materialCode,materialName,brand,rate,unit,category,supplier,lotNo,poNumber,invoiceNo,
      storeLocation,storeIncharge,grossWeightKg,tareWeightKg,netWeightKg,
      weightPerPieceG,sampleQty,sampleWeightKg,pieces,packets,barcodeId,status,approvalStatus,entryMode,remarks,imageUrl)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [materialCode, materialName, brand, itemRate, unit, category, supplier, lotNo, poNumber, invoiceNo,
      storeLocation, storeIncharge,
      Number(grossWeightKg), Number(tareWeightKg), Number(netWeightKg),
      Number(weightPerPieceG), Number(sampleQty), Number(sampleWeightKg),
      Number(pieces), Number(packets),
      barcodeId, status, approvalStatus, entryMode, remarks, finalImageUrl || '']
  );

  const captureId = result.insertId;

  // ONLY sync to stock and warehouse locations if approved!
  if (approvalStatus === 'Approved') {
    try {
      const realMatId = await addOrUpdateMaterialFromCapture(data);
      if (realMatId && realMatId !== data.materialCode) {
        await pool.execute(
          'UPDATE weight_capture SET materialCode = ?, itemCode = COALESCE(NULLIF(itemCode, ""), ?) WHERE id = ?',
          [realMatId, data.materialCode || data.itemCode || '', captureId]
        );
      }
    } catch (syncErr) {
      console.error('[DB] Material stock sync error:', syncErr.message);
    }

    try {
      await saveWarehouseLocationsFromCapture(storeLocation, packets);
    } catch (locErr) {
      console.error('[DB] Warehouse location sync error:', locErr.message);
    }

    if (poNumber) {
      try {
        await updatePOCompletionStatus(poNumber);
      } catch (poErr) {
        console.error('[DB] PO completion status sync error:', poErr.message);
      }
    }
  }

  return captureId;
};

export const approveInwardCapture = async (id, approvedBy = 'Admin', note = '') => {
  const [rows] = await pool.execute('SELECT * FROM weight_capture WHERE id = ?', [id]);
  if (rows.length === 0) throw new Error('Capture record not found.');

  const capture = rows[0];

  await pool.execute(
    `UPDATE weight_capture 
     SET approvalStatus = 'Approved',
         status = CASE WHEN status = 'Pending Store' THEN COALESCE(NULLIF(entryMode, ''), 'Manually') ELSE status END,
         approvedBy = ?,
         approvedAt = NOW(),
         remarks = CONCAT(COALESCE(remarks, ''), ' [Approved: ', ?, ']')
     WHERE id = ?`,
    [approvedBy, note || 'Approved by Manager', id]
  );

  // Now finalize and add into inventory/stock and rack location
  try {
    const realMatId = await addOrUpdateMaterialFromCapture({
      ...capture,
      pieces: Number(capture.pieces) || 0,
      packets: Number(capture.packets) || 1
    });
    if (realMatId && realMatId !== capture.materialCode) {
      await pool.execute(
        'UPDATE weight_capture SET materialCode = ?, itemCode = COALESCE(NULLIF(itemCode, ""), ?) WHERE id = ?',
        [realMatId, capture.materialCode || capture.itemCode || '', id]
      );
    }
  } catch (syncErr) {
    console.error('[DB] Material stock sync error on approve:', syncErr.message);
  }

  try {
    await saveWarehouseLocationsFromCapture(capture.storeLocation, capture.packets);
  } catch (locErr) {
    console.error('[DB] Warehouse location sync error on approve:', locErr.message);
  }

  if (capture.poNumber) {
    try {
      await updatePOCompletionStatus(capture.poNumber);
    } catch (poErr) {
      console.error('[DB] PO completion status sync error on approve:', poErr.message);
    }
  }

  return true;
};

export const rejectInwardCapture = async (id, rejectedBy = 'Admin', reason = '') => {
  const [rows] = await pool.execute('SELECT * FROM weight_capture WHERE id = ?', [id]);
  const poNumber = rows[0]?.poNumber;
  await pool.execute(
    `UPDATE weight_capture 
     SET approvalStatus = 'Rejected', approvedBy = ?, approvedAt = NOW(), rejectionReason = ?, status = 'Rejected'
     WHERE id = ?`,
    [rejectedBy, reason || 'Rejected due to excess quantity / not matching PO', id]
  );
  if (poNumber) {
    try {
      await updatePOCompletionStatus(poNumber);
    } catch (poErr) {
      console.error('[DB] PO completion status sync error on reject:', poErr.message);
    }
  }
  return true;
};

export const saveWarehouseLocationsFromCapture = async (locationStr, packets = 1) => {
  if (!locationStr || typeof locationStr !== 'string') return;
  const rawSegments = locationStr.split(',');
  for (const seg of rawSegments) {
    const cleanName = seg.replace(/\([^)]*\)/g, '').trim();
    if (!cleanName || cleanName.toLowerCase() === 'main store' || cleanName.toLowerCase() === 'n/a') continue;
    const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!slug) continue;

    let warehouseName = 'Warehouse 1';
    if (cleanName.toLowerCase().includes('hall')) {
      const match = cleanName.match(/(hall\s*\d+)/i);
      if (match) warehouseName = match[1].toUpperCase();
    }

    try {
      await pool.execute(
        `INSERT INTO warehouse_locations (code, warehouse, capacity)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE warehouse = VALUES(warehouse), capacity = VALUES(capacity)`,
        [cleanDisplay, warehouseName, 20]
      );
      console.log(`[DB] Auto-saved location to warehouse_locations table: ${cleanDisplay}`);
    } catch (locErr) {
      console.warn('[DB] Could not sync warehouse_locations:', locErr.message);
    }
  }
};

export const getAllWarehouseLocations = async () => {
  const [rows] = await pool.execute('SELECT id, code, warehouse, capacity FROM warehouse_locations ORDER BY warehouse ASC, code ASC');
  return rows;
};

export const canonicalizeLocationCode = (rawStr, defaultWarehouse = 'Main Store') => {
  if (!rawStr) return '';
  let str = String(rawStr).trim().replace(/\(\d+\s*pkts?\)/gi, '').trim();
  if (!str || str.toLowerCase() === 'n/a' || str.toLowerCase() === 'null') return '';

  // Extract warehouse / hall
  let warehouse = 'Main Store';
  const hallMatch = str.match(/\b(hall\s*\d+)\b/i);
  if (hallMatch) {
    warehouse = hallMatch[1].replace(/(\w)(\w*)/g, (g0, g1, g2) => g1.toUpperCase() + g2.toLowerCase());
  } else if (/\bmain\s*store\b/i.test(str)) {
    warehouse = 'Main Store';
  } else if (defaultWarehouse) {
    warehouse = defaultWarehouse.replace(/^rack\s+/i, '').trim() || 'Main Store';
  }

  // Strip repeated warehouse/hall prefixes
  const sClean = str.replace(/^(?:(?:main\s*store|warehouse\s*\d+|hall\s*\d+)\s*[-–—:]\s*)+/gi, '').trim();

  // Extract rack number or identifier if present
  const rackNumMatch = sClean.match(/rack\s*([0-9a-zA-Z\-_/]+)/i);
  if (rackNumMatch) {
    return `${warehouse} - RACK ${rackNumMatch[1].toUpperCase()}`;
  }

  if (/floor/i.test(sClean)) {
    return `${warehouse} - RACK FLOOR`;
  }

  const trailingNum = sClean.match(/(\d+[a-zA-Z]?)$/i);
  if (trailingNum) {
    return `${warehouse} - RACK ${trailingNum[1].toUpperCase()}`;
  }

  return `${warehouse} - ${sClean.toUpperCase()}`;
};

export const bulkSaveWarehouseLocations = async (locationsArray) => {
  if (!Array.isArray(locationsArray) || locationsArray.length === 0) return 0;

  const chunkSize = 100;
  let totalSaved = 0;

  for (let i = 0; i < locationsArray.length; i += chunkSize) {
    const chunk = locationsArray.slice(i, i + chunkSize);
    const valuePlaceholders = [];
    const params = [];

    for (const r of chunk) {
      const defaultWh = r.warehouse || 'Main Store';
      const rawCode = (r.code !== undefined && r.code !== null) ? String(r.code).trim() : (r.name || '');
      const fullDisplay = canonicalizeLocationCode(rawCode, defaultWh);
      if (!fullDisplay) continue;

      const warehouse = fullDisplay.includes(' - ') ? fullDisplay.split(' - ')[0].trim() : defaultWh;
      const capacity = Number(r.capacity) > 0 ? Number(r.capacity) : 20;

      valuePlaceholders.push('(?, ?, ?)');
      params.push(fullDisplay, warehouse, capacity);
    }

    if (valuePlaceholders.length > 0) {
      const sql = `INSERT INTO warehouse_locations (code, warehouse, capacity)
                   VALUES ${valuePlaceholders.join(', ')}
                   ON DUPLICATE KEY UPDATE warehouse = VALUES(warehouse), capacity = VALUES(capacity)`;
      await pool.execute(sql, params);
      totalSaved += valuePlaceholders.length;
    }
  }

  return totalSaved;
};

export const createWarehouseLocation = async ({ code, warehouse = 'Main Store', capacity = 20 }) => {
  const fullDisplay = canonicalizeLocationCode(code, warehouse) || `${warehouse} - Rack 1`;
  const wh = fullDisplay.includes(' - ') ? fullDisplay.split(' - ')[0].trim() : warehouse;
  const cap = Number(capacity) > 0 ? Number(capacity) : 20;
  const [res] = await pool.execute(
    `INSERT INTO warehouse_locations (code, warehouse, capacity)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE warehouse = VALUES(warehouse), capacity = VALUES(capacity)`,
    [fullDisplay, wh, cap]
  );
  return { id: res.insertId, code: fullDisplay, warehouse: wh, capacity: cap };
};

export const updateWarehouseLocation = async (idOrCode, { code, warehouse = 'Main Store', capacity = 20 }) => {
  if (!idOrCode) throw new Error('Location identifier is required');
  const fullDisplay = canonicalizeLocationCode(code, warehouse) || `${warehouse} - Rack 1`;
  const wh = fullDisplay.includes(' - ') ? fullDisplay.split(' - ')[0].trim() : warehouse;
  const cap = Number(capacity) > 0 ? Number(capacity) : 20;

  let result;
  if (!isNaN(Number(idOrCode))) {
    [result] = await pool.execute(
      `UPDATE warehouse_locations SET code = ?, warehouse = ?, capacity = ? WHERE id = ? OR code = ?`,
      [fullDisplay, wh, cap, Number(idOrCode), idOrCode]
    );
  } else {
    [result] = await pool.execute(
      `UPDATE warehouse_locations SET code = ?, warehouse = ?, capacity = ? WHERE code = ?`,
      [fullDisplay, wh, cap, idOrCode]
    );
  }

  let finalId = idOrCode;
  if (result.affectedRows === 0) {
    const [insRes] = await pool.execute(
      `INSERT INTO warehouse_locations (code, warehouse, capacity)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE warehouse = VALUES(warehouse), capacity = VALUES(capacity)`,
      [fullDisplay, wh, cap]
    );
    finalId = insRes.insertId;
  }

  // Also sync in settings.warehouse_racks if present
  try {
    const [rackSetting] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key = ?', ['warehouse_racks']);
    if (rackSetting && rackSetting[0] && rackSetting[0].setting_value) {
      let parsed = JSON.parse(rackSetting[0].setting_value);
      if (Array.isArray(parsed)) {
        let found = false;
        parsed = parsed.map(r => {
          if (String(r.id) === String(idOrCode) || r.code === idOrCode || `${r.warehouse} - ${r.code}` === idOrCode || `${r.warehouse} - ${r.name}` === idOrCode) {
            found = true;
            return {
              ...r,
              warehouse: wh,
              code: fullDisplay,
              name: fullDisplay.includes(' - ') ? fullDisplay.split(' - ')[1] : fullDisplay,
              capacity: cap
            };
          }
          return r;
        });
        if (!found) {
          parsed.push({ id: finalId, warehouse: wh, code: fullDisplay, name: fullDisplay.includes(' - ') ? fullDisplay.split(' - ')[1] : fullDisplay, capacity: cap });
        }
        await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('warehouse_racks', ?)", [JSON.stringify(parsed)]);
      }
    }
  } catch (_) { }

  return { id: finalId, code: fullDisplay, warehouse: wh, capacity: cap };
};

export const deleteWarehouseLocation = async (idOrCode) => {
  if (!idOrCode) return false;
  if (!isNaN(Number(idOrCode))) {
    await pool.execute('DELETE FROM warehouse_locations WHERE id = ? OR code = ?', [Number(idOrCode), idOrCode]);
  } else {
    await pool.execute('DELETE FROM warehouse_locations WHERE code = ?', [idOrCode]);
  }

  // Also clean up from warehouse_racks in settings
  try {
    const [rackSetting] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key = ?', ['warehouse_racks']);
    if (rackSetting && rackSetting[0] && rackSetting[0].setting_value) {
      let parsed = JSON.parse(rackSetting[0].setting_value);
      if (Array.isArray(parsed)) {
        parsed = parsed.filter(r => String(r.id) !== String(idOrCode) && r.code !== idOrCode && `${r.warehouse} - ${r.name || `Rack ${r.code}`}` !== idOrCode);
        await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('warehouse_racks', ?)", [JSON.stringify(parsed)]);
      }
    }
  } catch (_) { }
  return true;
};

export const clearAllWarehouseLocations = async () => {
  await pool.execute('DELETE FROM warehouse_locations');
  await pool.execute("REPLACE INTO settings (setting_key, setting_value) VALUES ('warehouse_racks', '[]')");
  return true;
};

export const getAllMaterialCaptures = async (summaryOnly = false) => {
  if (summaryOnly) {
    const [rows] = await pool.execute(
      'SELECT id, materialCode, materialName, brand, rate, unit, category, supplier, lotNo, poNumber, invoiceNo, storeLocation, storeIncharge, grossWeightKg, tareWeightKg, netWeightKg, pieces, packets, barcodeId, status, entryMode, approvalStatus, approvedBy, capturedAt, remarks, itemCode FROM weight_capture ORDER BY capturedAt DESC'
    );
    return rows;
  }
  const [rows] = await pool.execute(
    'SELECT * FROM weight_capture ORDER BY capturedAt DESC'
  );
  return rows;
};


export const getUserById = async (id) => {
  const [rows] = await pool.execute('SELECT * FROM users WHERE id = ?', [id]);
  return rows[0] || null;
};

export const getAllUsers = async () => {
  const [rows] = await pool.execute('SELECT id, name, email, role, verified, COALESCE(is_active, 1) AS is_active, created_at FROM users ORDER BY id ASC');
  return rows;
};

export const setUserActiveStatus = async (id, isActive) => {
  const [result] = await pool.execute('UPDATE users SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, id]);
  return result.affectedRows > 0;
};

export const deleteUserById = async (id) => {
  const [result] = await pool.execute('DELETE FROM users WHERE id = ?', [id]);
  return result.affectedRows > 0;
};

export const createUser = async (name, email, password, role, otp_code = null, otp_expires = null) => {
  const createdAt = toMysqlDatetime(new Date());
  const formattedOtpExpires = toMysqlDatetime(otp_expires);
  const [result] = await pool.execute(
    'INSERT INTO users (name,email,password,role,otp_code,otp_expires,created_at) VALUES (?,?,?,?,?,?,?)',
    [name, email, password, role, otp_code, formattedOtpExpires, createdAt]
  );
  return result.insertId;
};

export const verifyUserOtp = async (email) => {
  await pool.execute('UPDATE users SET verified=1, otp_code=NULL, otp_expires=NULL WHERE email=?', [email]);
};

export const updateUserOtp = async (email, otpCode, otpExpires) => {
  const formattedOtpExpires = toMysqlDatetime(otpExpires);
  await pool.execute('UPDATE users SET otp_code=?, otp_expires=? WHERE email=?', [otpCode, formattedOtpExpires, email]);
};


// ── Designs ───────────────────────────────────────────────────────────────────

export const getAllDesigns = async (options = {}) => {
  const limit = parseInt(options?.limit, 10);
  const offset = Math.max(0, parseInt(options?.offset, 10) || 0);
  const cols = options?.summary
    ? 'id, name, lotNo2, brand, category, designer, fabricType, targetSizes, colorCode, status, date, comments, section, season, style, tapeLace, bottomType, zip, sticker, collar, bone, fullBaju, totalCost, imageUrl, quantity, created_at, repeat_against'
    : '*';
  const sql = (!isNaN(limit) && limit > 0)
    ? `SELECT ${cols} FROM designs ORDER BY created_at DESC, id DESC LIMIT ${Math.min(limit, 5000)} OFFSET ${offset}`
    : `SELECT ${cols} FROM designs`;
  const [rows] = await pool.execute(sql);
  return rows;
};

export const getSearchableDesigns = async () => {
  const [rows] = await pool.execute('SELECT id, name, lotNo2, brand, category, style, colorCode, quantity, totalCost, imageUrl FROM designs');
  return rows;
};

export const getDesignById = async (id) => {
  const [rows] = await pool.execute('SELECT * FROM designs WHERE id = ?', [id]);
  return rows[0] || null;
};

export const createDesign = async (d) => {
  const repeatAgainst = d.repeat_against || null;
  const finalImageUrl = await uploadBase64ToCloudinary(d.imageUrl || '', 'accessories/designs');

  if (d.created_at) {
    const localDate = new Date(d.created_at);
    const pad = n => String(n).padStart(2, '0');
    const dbDate = `${localDate.getFullYear()}-${pad(localDate.getMonth() + 1)}-${pad(localDate.getDate())} ${pad(localDate.getHours())}:${pad(localDate.getMinutes())}:${pad(localDate.getSeconds())}`;
    await pool.execute(
      `REPLACE INTO designs
        (id,name,lotNo2,brand,category,designer,fabricType,targetSizes,colorCode,status,date,
         comments,section,season,style,tapeLace,bottomType,zip,sticker,collar,bone,fullBaju,
         bom,totalCost,imageUrl,quantity,created_at,repeat_against)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [d.id, d.name, d.lotNo2, d.brand, d.category, d.designer, d.fabricType, d.targetSizes,
      d.colorCode, d.status, d.date, d.comments || '', d.section, d.season, d.style, d.tapeLace,
      d.bottomType, d.zip, d.sticker, d.collar, d.bone, d.fullBaju, d.bom, d.totalCost || 0, finalImageUrl || '', d.quantity || 100, dbDate, repeatAgainst]
    );
  } else {
    await pool.execute(
      `REPLACE INTO designs
        (id,name,lotNo2,brand,category,designer,fabricType,targetSizes,colorCode,status,date,
         comments,section,season,style,tapeLace,bottomType,zip,sticker,collar,bone,fullBaju,
         bom,totalCost,imageUrl,quantity,repeat_against)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [d.id, d.name, d.lotNo2, d.brand, d.category, d.designer, d.fabricType, d.targetSizes,
      d.colorCode, d.status, d.date, d.comments || '', d.section, d.season, d.style, d.tapeLace,
      d.bottomType, d.zip, d.sticker, d.collar, d.bone, d.fullBaju, d.bom, d.totalCost || 0, finalImageUrl || '', d.quantity || 100, repeatAgainst]
    );
  }
};

export const updateDesignStatus = async (id, status, comments) => {
  await pool.execute('UPDATE designs SET status=?, comments=? WHERE id=?', [status, comments, id]);
};

// ── Materials ─────────────────────────────────────────────────────────────────

export const getAllMaterials = async (onlyPresent = false) => {
  const filter = onlyPresent ? 'WHERE m.stock > 0' : '';
  const sql = `
    SELECT 
      m.*, 
      COALESCE(NULLIF(m.brand, ''), ic.brand, '') AS brand,
      COALESCE(NULLIF(m.itemCode, ''), ic.item_code, '') AS itemCode, 
      COALESCE(NULLIF(m.itemCode, ''), ic.item_code, '') AS stCode 
    FROM materials m 
    LEFT JOIN item_codes ic ON LOWER(TRIM(m.id)) = LOWER(TRIM(ic.mt_code))
    ${filter}
    ORDER BY m.id ASC
  `;
  const [rows] = await pool.execute(sql);
  return rows.map(r => {
    let code = String(r.itemCode || r.stCode || '').trim();
    if (!code || code.toUpperCase().startsWith('MT') || /^M\d+/i.test(code)) {
      const src = code || r.id;
      if (src.toUpperCase().startsWith('MT')) {
        code = src.toUpperCase().replace(/^MT/, 'ST');
      } else if (/^M\d+/i.test(src)) {
        const digits = src.replace(/\D/g, '');
        code = `ST${digits.padStart(5, '0')}`;
      }
    }
    return {
      ...r,
      itemCode: code || r.itemCode,
      stCode: code || r.stCode
    };
  });
};

export const getMaterialById = async (id) => {
  if (!id) return null;
  const clean = String(id).trim();
  // 1. Exact ID match
  const [rows] = await pool.execute('SELECT * FROM materials WHERE LOWER(id) = LOWER(?)', [clean]);
  if (rows.length > 0) return rows[0];

  // 2. Prefix / partial match
  const [likeRows] = await pool.execute(
    'SELECT * FROM materials WHERE LOWER(id) LIKE LOWER(?) OR LOWER(name) LIKE LOWER(?) ORDER BY id ASC LIMIT 1',
    [`%${clean}%`, `%${clean}%`]
  );
  if (likeRows.length > 0) return likeRows[0];

  return null;
};

export const upsertMaterial = async (m) => {
  const existingMat = await findExistingMaterial({ id: m.id, itemCode: m.itemCode, name: m.name });

  if (existingMat) {
    const ext = existingMat;
    const isAccumulation = !!m.accumulateStock || (m.itemCode && m.id !== ext.id);
    const newStock = isAccumulation
      ? (Number(ext.stock) || 0) + (Number(m.stock) || 0)
      : (m.stock !== undefined ? Number(m.stock) : ext.stock);
    const newPackets = isAccumulation
      ? (Number(ext.packets) || 0) + (Number(m.packets) || 1)
      : (m.packets !== undefined ? Number(m.packets) : ext.packets);

    await pool.execute(
      `UPDATE materials SET
        name = ?,
        category = ?,
        stock = ?,
        unit = ?,
        cost = ?,
        threshold = ?,
        color = ?,
        location = ?,
        packets = ?,
        poNumber = ?,
        invoiceNo = ?,
        imageUrl = ?,
        vendorName = ?,
        brand = COALESCE(NULLIF(?, ''), brand),
        itemCode = COALESCE(NULLIF(?, ''), itemCode)
       WHERE id = ?`,
      [
        m.name !== undefined ? m.name : ext.name,
        m.category !== undefined ? m.category : ext.category,
        newStock,
        m.unit !== undefined ? m.unit : ext.unit,
        m.cost !== undefined ? m.cost : ext.cost,
        m.threshold !== undefined ? m.threshold : ext.threshold,
        m.color !== undefined ? m.color : ext.color,
        m.location !== undefined ? m.location : ext.location,
        newPackets,
        m.poNumber !== undefined ? m.poNumber : ext.poNumber,
        m.invoiceNo !== undefined ? m.invoiceNo : ext.invoiceNo,
        m.imageUrl !== undefined ? m.imageUrl : (ext.imageUrl || ''),
        m.vendorName !== undefined ? m.vendorName : (ext.vendorName || ''),
        m.brand || ext.brand || '',
        m.itemCode || ext.itemCode || '',
        ext.id
      ]
    );

    const policy = m.updatePolicy || m.policy || (await getSetting('material_pricing_policy')) || 'fcfs';
    if (m.cost !== undefined && Number(m.cost) > 0) {
      if (policy === 'update_all') {
        await pool.execute('UPDATE weight_capture SET rate = ? WHERE materialCode = ? OR itemCode = ?', [Number(m.cost), ext.id, ext.itemCode || m.itemCode]).catch(() => null);
        await pool.execute('UPDATE item_codes SET rate = ? WHERE item_code = ?', [Number(m.cost), ext.itemCode || m.itemCode]).catch(() => null);
      } else {
        await pool.execute('UPDATE item_codes SET rate = ? WHERE item_code = ?', [Number(m.cost), ext.itemCode || m.itemCode]).catch(() => null);
      }
    }

    // Sync updated location, packets count and imageUrl back to weight_capture table so they match
    if (m.location !== undefined || m.imageUrl !== undefined) {
      await pool.execute(
        'UPDATE weight_capture SET storeLocation = ?, packets = ?, imageUrl = COALESCE(NULLIF(?, ""), imageUrl) WHERE materialCode = ?',
        [
          m.location !== undefined ? m.location : (ext.location || 'Main Store'),
          newPackets,
          m.imageUrl !== undefined ? m.imageUrl : (ext.imageUrl || ''),
          ext.id
        ]
      );
    }
    return { ...ext, stock: newStock, packets: newPackets, isAccumulated: isAccumulation };
  } else {
    const finalMatId = (m.id && !m.id.startsWith('ST')) ? m.id : `M${Math.floor(1000 + Math.random() * 9000)}`;
    const finalItemCode = (m.id && m.id.startsWith('ST')) ? m.id : (m.itemCode || null);
    await pool.execute(
      `INSERT INTO materials (id, name, category, stock, unit, cost, threshold, color, location, packets, poNumber, invoiceNo, imageUrl, vendorName, brand, itemCode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        finalMatId,
        m.name || 'Accessory Material',
        m.category || 'Accessory',
        Number(m.stock) || 0,
        m.unit || 'Pcs',
        Number(m.cost) || 0,
        Number(m.threshold) || 50,
        m.color || 'Default',
        m.location || 'Main Store',
        Number(m.packets) || 1,
        m.poNumber || 'N/A',
        m.invoiceNo || 'N/A',
        m.imageUrl || '',
        m.vendorName || '',
        m.brand || null,
        finalItemCode
      ]
    );
    return { ...m, id: finalMatId, itemCode: finalItemCode, isAccumulated: false };
  }
};

export const deleteMaterial = async (id) => {
  await pool.execute('DELETE FROM materials WHERE id=?', [id]);
  try {
    await pool.execute('DELETE FROM weight_capture WHERE materialCode=?', [id]);
  } catch (_) { }
};

// ── Approval Requests ─────────────────────────────────────────────────────────

export const getAllApprovalRequests = async () => {
  const [rows] = await pool.execute('SELECT * FROM approval_requests ORDER BY date DESC');
  return rows.map(r => ({ ...r, items: r.items ? JSON.parse(r.items) : [], isReissue: !!r.isReissue }));
};

export const createApprovalRequest = async (req) => {
  const itemsJson = req.items ? JSON.stringify(req.items) : '[]';
  // For design_verification, supersede/remove any older pending request for the same Lot so only the latest shows
  if (req.type === 'design_verification' && req.lotId) {
    await pool.execute(
      `DELETE FROM approval_requests WHERE type = 'design_verification' AND status = 'pending' AND LOWER(TRIM(lotId)) = LOWER(TRIM(?))`,
      [req.lotId]
    ).catch(() => { });
  }
  await pool.execute(
    `INSERT INTO approval_requests
      (id,type,status,requesterName,requesterRole,date,lotId,pieces,personName,isReissue,items,materialId,materialName,reason)
     VALUES (?,?,'pending',?,?,?,?,?,?,?,?,?,?,?)`,
    [req.id, req.type, req.requesterName || '', req.requesterRole || '', req.date || '',
    req.lotId || '', req.pieces || 0, req.personName || '', req.isReissue ? 1 : 0,
      itemsJson, req.materialId || '', req.materialName || '', req.reason || '']
  );
};

export const updateApprovalRequestStatus = async (id, status, extra = {}) => {
  const normStatus = (status || '').toLowerCase();
  await pool.execute(
    'UPDATE approval_requests SET status=?, rejectionReason=?, resolvedDate=? WHERE id=?',
    [normStatus, extra.rejectionReason || '', extra.resolvedDate || '', id]
  );

  // Automatically connect approval_requests to weight_capture, materials inventory, and purchase_orders
  try {
    const [reqRows] = await pool.execute('SELECT * FROM approval_requests WHERE id = ?', [id]);
    if (reqRows.length > 0) {
      const ar = reqRows[0];
      const isTypeInward = ar.type === 'inward_approval' || (ar.type && ar.type.toLowerCase().includes('inward'));

      let parsedItems = [];
      try {
        parsedItems = typeof ar.items === 'string' ? JSON.parse(ar.items) : (ar.items || []);
      } catch (_) { }

      const firstItem = Array.isArray(parsedItems) && parsedItems.length > 0 ? parsedItems[0] : {};
      const targetPo = (firstItem.poNumber || ar.lotId || '').trim();
      const targetMatCode = (firstItem.materialCode || ar.materialId || '').trim();

      if (isTypeInward || targetPo || targetMatCode) {
        // Find matching weight_capture records that are Pending Approval
        let captureQuery = 'SELECT * FROM weight_capture WHERE (approvalStatus = "Pending Approval" OR approvalStatus IS NULL)';
        const params = [];
        if (targetPo && targetMatCode) {
          captureQuery += ' AND (LOWER(poNumber) = LOWER(?) OR LOWER(materialCode) = LOWER(?))';
          params.push(targetPo, targetMatCode);
        } else if (targetPo) {
          captureQuery += ' AND LOWER(poNumber) = LOWER(?)';
          params.push(targetPo);
        } else if (targetMatCode) {
          captureQuery += ' AND LOWER(materialCode) = LOWER(?)';
          params.push(targetMatCode);
        }

        const [matchingCaps] = await pool.execute(captureQuery, params);

        for (const cap of matchingCaps) {
          if (normStatus === 'approved') {
            await approveInwardCapture(cap.id, extra.resolvedBy || ar.requesterName || 'Admin', extra.rejectionReason || 'Approved via Queue');
          } else if (normStatus === 'rejected') {
            await rejectInwardCapture(cap.id, extra.resolvedBy || ar.requesterName || 'Admin', extra.rejectionReason || 'Rejected via Queue');
          }
        }

        // Always recalculate PO status for purchase_orders
        if (targetPo) {
          await updatePOCompletionStatus(targetPo);
        }
      }
    }
  } catch (syncErr) {
    console.error('[DB] Failed to sync approval_request status to weight_capture/purchase_orders:', syncErr.message);
  }
};

// ── Purchase Orders ───────────────────────────────────────────────────────────

export const updatePOCompletionStatus = async (poNumber) => {
  if (!poNumber) return null;
  const cleanPo = String(poNumber).trim();
  if (!cleanPo) return null;

  try {
    const [poRows] = await pool.execute('SELECT * FROM purchase_orders WHERE LOWER(poNumber) = ?', [cleanPo.toLowerCase()]);
    if (poRows.length === 0) return null;
    const po = poRows[0];

    let items = [];
    try {
      items = typeof po.items === 'string' ? JSON.parse(po.items) : (po.items || []);
    } catch (_) {
      items = [];
    }

    const totalOrdered = items.reduce((sum, itm) => sum + (parseFloat(itm.qty || itm.quantity || 0) || 0), 0);

    const [recvRows] = await pool.execute(
      `SELECT 
        SUM(CASE WHEN approvalStatus = 'Approved' OR approvalStatus IS NULL THEN pieces ELSE 0 END) as approvedPieces,
        SUM(CASE WHEN approvalStatus = 'Pending Approval' THEN pieces ELSE 0 END) as pendingPieces,
        SUM(CASE WHEN approvalStatus = 'Pending Approval' THEN 1 ELSE 0 END) as pendingCount
       FROM weight_capture WHERE LOWER(poNumber) = ?`,
      [cleanPo.toLowerCase()]
    );
    const approvedReceived = Number(recvRows[0]?.approvedPieces) || 0;
    const pendingPieces = Number(recvRows[0]?.pendingPieces) || 0;
    const pendingCount = Number(recvRows[0]?.pendingCount) || 0;

    let newStatus = po.status || 'Sent to Vendor';
    if (pendingCount > 0) {
      newStatus = 'Pending Approval';
    } else if (totalOrdered > 0) {
      if (approvedReceived >= totalOrdered) {
        newStatus = 'Completed';
      } else if (approvedReceived > 0) {
        newStatus = 'Partially Received';
      } else {
        newStatus = 'Sent to Vendor';
      }
    } else if (approvedReceived > 0) {
      newStatus = 'Completed';
    } else {
      newStatus = 'Sent to Vendor';
    }

    if (newStatus !== po.status) {
      await pool.execute('UPDATE purchase_orders SET status=? WHERE id=?', [newStatus, po.id]);
    }
    return { poNumber: cleanPo, totalOrdered, approvedReceived, pendingPieces, status: newStatus };
  } catch (err) {
    console.error('[DB] updatePOCompletionStatus error:', err.message);
    return null;
  }
};

export const getAllPOs = async (options = {}) => {
  const limit = parseInt(options?.limit, 10);
  const offset = Math.max(0, parseInt(options?.offset, 10) || 0);
  const poSql = (!isNaN(limit) && limit > 0)
    ? `SELECT * FROM purchase_orders ORDER BY date DESC LIMIT ${Math.min(limit, 5000)} OFFSET ${offset}`
    : 'SELECT * FROM purchase_orders ORDER BY date DESC';

  const [[rows], capturesResult, scanRowsResult, scanAppRowsResult] = await Promise.all([
    pool.execute(poSql),
    pool.execute(
      `SELECT poNumber, approvalStatus, SUM(pieces) as totalPieces, COUNT(*) as count,
              GROUP_CONCAT(DISTINCT NULLIF(TRIM(invoiceNo), '') SEPARATOR '||') as invoiceNos
       FROM weight_capture
       WHERE poNumber IS NOT NULL AND poNumber != ""
       GROUP BY poNumber, approvalStatus`
    ).catch(() => [[]]),
    pool.execute(
      `SELECT lot_number, scan_type, person_name, scanned_at
       FROM scans
       WHERE lot_number IS NOT NULL AND TRIM(lot_number) != ''
       ORDER BY scanned_at ASC, id ASC`
    ).catch(() => [[]]),
    pool.execute('SELECT * FROM scan_app').catch(() => [[]])
  ]);

  let captureMap = new Map();
  let scanMap = new Map();
  try {
    const [captures] = capturesResult;
    captures.forEach(c => {
      if (c.poNumber) {
        const raw = String(c.poNumber).trim().toLowerCase();
        const clean = raw.replace(/^po-?/i, '');
        const isApproved = c.approvalStatus === 'Approved' || !c.approvalStatus;
        const isRejected = c.approvalStatus === 'Rejected';
        const isPending = c.approvalStatus === 'Pending Approval';
        const pcs = Number(c.totalPieces) || 0;

        const invList = String(c.invoiceNos || '').split('||').map(s => s.trim()).filter(Boolean);

        [raw, clean, 'po-' + clean].forEach(k => {
          if (!captureMap.has(k)) captureMap.set(k, { approved: 0, rejected: 0, pending: 0, invoiceNos: new Set() });
          const cur = captureMap.get(k);
          if (isApproved) cur.approved += pcs;
          if (isRejected) cur.rejected += pcs;
          if (isPending) cur.pending += pcs;
          invList.forEach(inv => cur.invoiceNos.add(inv));
        });
      }
    });
  } catch (_) { }

  try {
    const [scanRows] = scanRowsResult;
    const [scanAppRows] = scanAppRowsResult;
    const allScanInputs = [];
    (Array.isArray(scanRows) ? scanRows : []).forEach(sc => {
      allScanInputs.push({
        ref: sc.lot_number,
        st: sc.scan_type,
        person: sc.person_name,
        ts: sc.scanned_at
      });
    });
    (Array.isArray(scanAppRows) ? scanAppRows : []).forEach(sa => {
      const ref = sa.po_no || sa.po_number || sa.poNumber || sa.reference_no || sa.rgp_no || sa.rgpNo || sa.lot_number || sa.lotNo || '';
      const ts = sa.received_time || sa.received_at || sa.updated_at || sa.update_at || sa.scanned_at || sa.created_at || '';
      const person = sa.person_name || sa.scanned_by || sa.user_name || sa.supervisor_name || sa.closed_by || '';
      const st = sa.scan_type || sa.stage || sa.current_stage || sa.status || '';
      if (st || person) {
        allScanInputs.push({ ref, st, person: person || 'Done', ts });
      }
      if (sa.gate_entry_scanned || sa.gate_scanned || sa.scanner_1_status === 'Done' || sa.scanner_1 === true || sa.scanner_1 === 1) {
        allScanInputs.push({
          ref,
          st: 'gate_entry',
          person: sa.gate_entry_person || sa.gate_person || (typeof sa.gate_scanned === 'string' && sa.gate_scanned.trim() ? sa.gate_scanned : '') || person || 'Done',
          ts: sa.gate_entry_at || sa.gate_scanned_at || ts
        });
      }
      if (sa.material_in_scanned || sa.material_out_scanned || sa.material_scanned || sa.scanner_2_status === 'Done' || sa.scanner_2 === true || sa.scanner_2 === 1) {
        allScanInputs.push({
          ref,
          st: 'material_in',
          person: sa.material_in_person || sa.material_person || (typeof sa.material_scanned === 'string' && sa.material_scanned.trim() ? sa.material_scanned : '') || person || 'Done',
          ts: sa.material_in_at || sa.material_scanned_at || ts
        });
      }
      if (sa.store_scanned || sa.supervisor_scanned || sa.scanner_3_status === 'Done' || sa.scanner_3 === true || sa.scanner_3 === 1) {
        allScanInputs.push({
          ref,
          st: 'store_scan',
          person: sa.store_person || sa.supervisor_name || sa.closed_by || (typeof sa.store_scanned === 'string' && sa.store_scanned.trim() ? sa.store_scanned : '') || person || 'Done',
          ts: sa.store_at || sa.store_scanned_at || sa.closed_at || ts
        });
      }
    });

    allScanInputs.forEach(sc => {
      const rawRef = String(sc.ref || '').trim().toLowerCase();
      if (!rawRef) return;
      const cleanRef = rawRef.replace(/^po-?/i, '');
      const st = String(sc.st || '').toLowerCase().trim();
      const person = String(sc.person || '').trim() || 'Done';
      const scannedAt = sc.ts ? String(sc.ts) : '';

      [rawRef, cleanRef, 'po-' + cleanRef].forEach(k => {
        if (!scanMap.has(k)) {
          scanMap.set(k, {
            gate_scanned: '', gate_scanned_at: '',
            material_scanned: '', material_scanned_at: '',
            store_scanned: '', store_scanned_at: ''
          });
        }
        const entry = scanMap.get(k);
        if (st === 'gate_entry' || st === 'gate' || st === 'gate_in' || st === 'po_gate_in' || st.includes('gate_entry') || st.includes('gate entry') || st.includes('stage 1')) {
          entry.gate_scanned = person;
          entry.gate_scanned_at = scannedAt || entry.gate_scanned_at;
        } else if (st === 'material_in' || st === 'material_received' || st === 'receive' || st === 'po_received' || st.includes('material_in') || st.includes('material received') || st.includes('stage 2')) {
          entry.material_scanned = person;
          entry.material_scanned_at = scannedAt || entry.material_scanned_at;
        } else if (st === 'store_scan' || st === 'store' || st === 'store_entry' || st === 'store_scanner' || st === 'po_store_scanned' || st.includes('store') || st.includes('supervisor') || st.includes('stage 3') || st.includes('stage 4') || st.includes('closed')) {
          entry.store_scanned = person;
          entry.store_scanned_at = scannedAt || entry.store_scanned_at;
        }
      });
    });
  } catch (_) { }

  return rows.map(r => {
    let items = [];
    try {
      items = r.items ? (typeof r.items === 'string' ? JSON.parse(r.items) : r.items) : [];
    } catch (_) {
      items = [];
    }

    const totalOrdered = items.reduce((sum, itm) => sum + (parseFloat(itm.qty || itm.quantity || 0) || 0), 0);
    const rawPo = (r.poNumber || '').trim().toLowerCase();
    const cleanPo = rawPo.replace(/^po-?/i, '');
    const capInfo = captureMap.get(rawPo) || captureMap.get(cleanPo) || captureMap.get('po-' + cleanPo) || { approved: 0, rejected: 0, pending: 0 };
    const totalReceived = capInfo.approved;

    let computedStatus = r.status || 'Sent to Vendor';
    if (capInfo.pending > 0) {
      computedStatus = 'Pending Approval';
    } else if (capInfo.rejected > 0 && capInfo.approved === 0) {
      computedStatus = 'Rejected';
    } else if (totalOrdered > 0) {
      if (totalReceived >= totalOrdered) {
        computedStatus = 'Completed';
      } else if (totalReceived > 0) {
        computedStatus = 'Partially Received';
      }
    } else if (totalReceived > 0) {
      computedStatus = 'Completed';
    }

    const sup = r.supervisorName || r.Supervisor || r.supervisor || r.supervisor_name || '';
    const scanFallback = scanMap.get(rawPo) || scanMap.get(cleanPo) || scanMap.get('po-' + cleanPo) || {};
    const gateScanned = String(r.gate_scanned || scanFallback.gate_scanned || '').trim();
    const gateScannedAt = String(r.gate_scanned_at || scanFallback.gate_scanned_at || '').trim();
    const materialScanned = String(r.material_scanned || scanFallback.material_scanned || '').trim();
    const materialScannedAt = String(r.material_scanned_at || scanFallback.material_scanned_at || '').trim();
    const storeScanned = String(r.store_scanned || scanFallback.store_scanned || '').trim();
    const storeScannedAt = String(r.store_scanned_at || scanFallback.store_scanned_at || '').trim();

    return {
      ...r,
      supervisorName: sup,
      supervisor: sup,
      items,
      totalOrdered,
      totalReceived,
      invoiceNos: Array.from(capInfo.invoiceNos || []),
      gate_scanned: gateScanned,
      gate_scanned_at: gateScannedAt,
      material_scanned: materialScanned,
      material_scanned_at: materialScannedAt,
      store_scanned: storeScanned,
      store_scanned_at: storeScannedAt,
      status: computedStatus
    };
  });
};

const normalizePoLotToken = (val) =>
  String(val || '')
    .trim()
    .replace(/^(lot\s*#?|#)/i, '')
    .trim()
    .toLowerCase();

const normalizePoMaterialToken = (val) =>
  String(val || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();

const splitPoLotTokens = (val) =>
  String(val || '')
    .split(',')
    .map(normalizePoLotToken)
    .filter(Boolean);

const loadPoLotMaterialEntries = async () => {
  const [poRows] = await pool.execute(
    `SELECT id, poNumber, lotNo, lot_nos, designName, items, status, date
     FROM purchase_orders
     WHERE LOWER(COALESCE(status, '')) != 'cancelled'
     ORDER BY date DESC`
  );
  let designRows = [];
  try {
    const [dRows] = await pool.execute('SELECT id, name, lotNo2 FROM designs');
    designRows = Array.isArray(dRows) ? dRows : [];
  } catch (_) {
    designRows = [];
  }

  const designNameToLot = new Map();
  designRows.forEach(d => {
    const dId = normalizePoLotToken(d.id);
    const dName = normalizePoMaterialToken(d.name);
    if (dName && dId) designNameToLot.set(dName, dId);
    const dLot2 = normalizePoLotToken(d.lotNo2);
    if (dName && dLot2 && !designNameToLot.has(dName)) designNameToLot.set(dName, dLot2);
  });

  const entries = [];
  (Array.isArray(poRows) ? poRows : []).forEach(po => {
    const poNum = String(po.poNumber || '').trim();
    if (!poNum) return;

    const headerLots = new Set();
    splitPoLotTokens(po.lotNo).forEach(t => headerLots.add(t));
    const rawDesignName = String(po.designName || '').trim();
    if (/^(lot\s*#?|#)/i.test(rawDesignName) || /^\d+[a-z0-9-]*$/i.test(rawDesignName)) {
      splitPoLotTokens(rawDesignName).forEach(t => headerLots.add(t));
    }
    const mappedDesignLot = designNameToLot.get(normalizePoMaterialToken(rawDesignName));
    if (mappedDesignLot) headerLots.add(mappedDesignLot);

    let items = [];
    try {
      items = po.items ? (typeof po.items === 'string' ? JSON.parse(po.items) : po.items) : [];
    } catch (_) {
      items = [];
    }

    (Array.isArray(items) ? items : []).forEach(itm => {
      const rawDesc = String(itm?.name || itm?.description || itm?.item || '').trim();
      const normDesc = normalizePoMaterialToken(rawDesc);
      const rawItemCat = String(itm?.department || itm?.dept || '').trim();
      const normItemCat = normalizePoMaterialToken(rawItemCat);
      const rawShade = String(itm?.shade || itm?.color || '').trim();
      const normShade = rawShade.toLowerCase().replace(/\s+/g, ' ');
      if (!normDesc && !normItemCat) return;
      const itemLots = splitPoLotTokens(itm?.lotNo || itm?.lotNumber || '');
      const effectiveLots = itemLots.length > 0 ? itemLots : Array.from(headerLots);
      effectiveLots.forEach(lotKey => {
        if (!lotKey) return;
        entries.push({
          lotKey,
          normMat: normDesc,
          normItemCat,
          normShade,
          normItemCat,
          materialName: rawDesc || rawItemCat,
          itemCategory: rawItemCat,
          poNumber: poNum,
          vendorName: po.vendorName || '',
          date: po.date || '',
          status: po.status || ''
        });
      });
    });
  });

  return entries;
};

const loadPoLotApprovalEntries = async () => {
  try {
    const [rows] = await pool.execute(
      `SELECT id, status, requesterName, requesterRole, personName, date, lotId, materialId, materialName, reason, items
       FROM approval_requests
       WHERE type = 'po_lot_approval' AND status IN ('approved', 'pending')
       ORDER BY id DESC`
    );
    return (rows || []).map(r => {
      const lotKey = String(r.lotId || '').trim().replace(/^(lot\s*#?|#)/i, '').trim().toLowerCase();
      const normMat = normalizePoMaterialToken(r.materialName || '');
      let parsedItems = [];
      try {
        parsedItems = r.items ? (typeof r.items === 'string' ? JSON.parse(r.items) : r.items) : [];
      } catch (_) {
        parsedItems = [];
      }
      return {
        id: r.id,
        status: String(r.status || '').toLowerCase(),
        lotKey,
        normMat,
        requesterName: r.requesterName || '',
        requesterRole: r.requesterRole || '',
        personName: r.personName || '',
        date: r.date || '',
        materialId: r.materialId || '',
        materialName: r.materialName || '',
        reason: r.reason || '',
        items: Array.isArray(parsedItems) ? parsedItems : []
      };
    });
  } catch (_) {
    return [];
  }
};

export const checkLotPoEligibility = async (lotNo, materialName = '', options = {}) => {
  const cleanLot = String(lotNo || '').trim().replace(/^(lot\s*#?|#)/i, '').trim();
  const cleanMat = String(materialName || '').trim().replace(/\s+/g, ' ');
  const excludePoNorm = String(options?.excludePoNumber || '').trim().toLowerCase();

  if (!cleanLot) {
    return {
      lotNo: '',
      materialName: cleanMat,
      alreadyCreated: false,
      existingPoCount: 0,
      existingPoNumbers: [],
      lotCreatedMaterials: [],
      matchingEntries: [],
      isAllowed: true,
      needsApproval: false
    };
  }

  const lowerLot = cleanLot.toLowerCase();
  const lowerMat = cleanMat.toLowerCase();
  const entries = await loadPoLotMaterialEntries();

  const lotEntries = entries.filter(e =>
    e.lotKey === lowerLot && (!excludePoNorm || e.poNumber.toLowerCase() !== excludePoNorm)
  );
  const lotPoNumbers = Array.from(new Set(lotEntries.map(e => e.poNumber).filter(Boolean)));
  const lotCreatedMaterials = [];
  const seenPair = new Set();
  lotEntries.forEach(e => {
    const key = `${e.poNumber.toLowerCase()}||${e.normItemCat}||${e.normMat}`;
    if (seenPair.has(key)) return;
    seenPair.add(key);
    lotCreatedMaterials.push({
      poNumber: e.poNumber,
      materialName: e.itemCategory && e.materialName && e.itemCategory.toLowerCase() !== e.materialName.toLowerCase()
        ? `${e.itemCategory} (${e.materialName})`
        : (e.materialName || e.itemCategory),
      itemCategory: e.itemCategory || '',
      vendorName: e.vendorName,
      date: e.date,
      status: e.status
    });
  });

  if (lowerMat) {
    const normTargetMat = normalizePoMaterialToken(cleanMat);
    const matched = lotEntries.filter(e =>
      (e.normMat && e.normMat === lowerMat) ||
      (e.normItemCat && e.normItemCat === lowerMat) ||
      (normTargetMat && ((e.normMat && e.normMat === normTargetMat) || (e.normItemCat && e.normItemCat === normTargetMat)))
    );
    const matchedPoNumbers = Array.from(new Set(matched.map(e => e.poNumber).filter(Boolean)));
    const hasDuplicatePo = matchedPoNumbers.length > 0;

    const approvalEntries = await loadPoLotApprovalEntries();
    const matchingApprovals = approvalEntries.filter(a =>
      a.lotKey === lowerLot &&
      (a.normMat === normTargetMat || a.normMat === lowerMat)
    );
    const approvedEntry = matchingApprovals.find(a => a.status === 'approved');
    const pendingEntry = matchingApprovals.find(a => a.status === 'pending');

    const alreadyCreated = hasDuplicatePo && !approvedEntry;
    return {
      lotNo: cleanLot,
      materialName: cleanMat,
      alreadyCreated,
      approvedOverride: Boolean(hasDuplicatePo && approvedEntry),
      approvalStatus: approvedEntry ? 'approved' : (pendingEntry ? 'pending' : null),
      pendingApprovalRequest: pendingEntry || null,
      existingPoCount: matchedPoNumbers.length,
      existingPoNumbers: matchedPoNumbers,
      lotExistingPoCount: lotPoNumbers.length,
      lotExistingPoNumbers: lotPoNumbers,
      lotCreatedMaterials,
      matchingEntries: matched,
      isAllowed: !alreadyCreated,
      needsApproval: alreadyCreated
    };
  }

  return {
    lotNo: cleanLot,
    materialName: '',
    alreadyCreated: false,
    existingPoCount: lotPoNumbers.length,
    existingPoNumbers: lotPoNumbers,
    lotExistingPoCount: lotPoNumbers.length,
    lotExistingPoNumbers: lotPoNumbers,
    lotCreatedMaterials,
    matchingEntries: [],
    isAllowed: true,
    needsApproval: false
  };
};

export const checkPoItemsEligibility = async (po) => {
  if (!po) return { isAllowed: true, duplicates: [] };
  const poNumNorm = String(po.poNumber || '').trim().toLowerCase();
  const headerLots = new Set([
    ...splitPoLotTokens(po.lotNo || ''),
    ...(String(po.designName || '').match(/^(?:lot\s*#?|#)/i) ? splitPoLotTokens(po.designName) : [])
  ]);

  let items = [];
  try {
    items = po.items ? (typeof po.items === 'string' ? JSON.parse(po.items) : po.items) : [];
  } catch (_) {
    items = [];
  }

  const pairsToCheck = [];
  const seenLocal = new Set();
  (Array.isArray(items) ? items : []).forEach(itm => {
    const rawDesc = String(itm?.name || itm?.description || itm?.item || '').trim();
    const normDesc = normalizePoMaterialToken(rawDesc);
    const rawItemCat = String(itm?.department || itm?.dept || '').trim();
    const normItemCat = normalizePoMaterialToken(rawItemCat);
    const rawShade = String(itm?.shade || itm?.color || '').trim();
    const normShade = rawShade.toLowerCase().replace(/\s+/g, ' ');
    if (!normDesc && !normItemCat) return;
    const itemLots = splitPoLotTokens(itm?.lotNo || itm?.lotNumber || '');
    const effLots = itemLots.length > 0 ? itemLots : Array.from(headerLots);
    effLots.forEach(lotKey => {
      if (!lotKey) return;
      const key = `${lotKey}||${normItemCat}||${normDesc}||${normShade}`;
      if (seenLocal.has(key)) return;
      seenLocal.add(key);
      pairsToCheck.push({
        lotKey,
        normDesc,
        normItemCat,
        normShade,
        label: rawShade ? `${rawItemCat || rawDesc} [${rawShade}]` : (rawItemCat || rawDesc)
      });
    });
  });

  if (pairsToCheck.length === 0) return { isAllowed: true, duplicates: [] };

  const entries = await loadPoLotMaterialEntries();
  const approvalEntries = await loadPoLotApprovalEntries();
  const approvedOverrides = approvalEntries.filter(a => a.status === 'approved');
  const duplicates = [];
  pairsToCheck.forEach(pair => {
    const hasApprovedOverride = approvedOverrides.some(a =>
      a.lotKey === pair.lotKey &&
      (
        (pair.normItemCat && a.normMat === pair.normItemCat) ||
        (pair.normDesc && a.normMat === pair.normDesc)
      )
    );
    if (hasApprovedOverride) return;

    const matches = entries.filter(e =>
      e.lotKey === pair.lotKey &&
      (!poNumNorm || e.poNumber.toLowerCase() !== poNumNorm) &&
      String(e.normShade || '') === pair.normShade &&
      (
        (pair.normItemCat && e.normItemCat && e.normItemCat === pair.normItemCat) ||
        (pair.normDesc && e.normDesc && e.normDesc === pair.normDesc)
      )
    );
    if (matches.length > 0) {
      duplicates.push({
        lotNo: pair.lotKey,
        materialName: pair.label,
        existingPoNumbers: Array.from(new Set(matches.map(m => m.poNumber)))
      });
    }
  });

  return {
    isAllowed: duplicates.length === 0,
    duplicates
  };
};

export const getAcceptedOrders = async () => {
  const all = await getAllPOs();
  let captures = [];
  try {
    const [rows] = await pool.execute(
      "SELECT * FROM weight_capture WHERE approvalStatus = 'Approved' OR approvalStatus IS NULL ORDER BY id ASC"
    );
    captures = rows;
  } catch (_) { }

  const cleanPo = str => String(str || '').trim().toLowerCase().replace(/^po-?/i, '');

  return all
    .filter(po => {
      const isAcc = po.status === 'Completed' || po.status === 'Accepted' || (po.totalOrdered > 0 && po.totalReceived >= po.totalOrdered) || (po.totalReceived > 0 && po.status !== 'Rejected' && po.status !== 'Pending Approval');
      return isAcc;
    })
    .map(po => {
      const norm = cleanPo(po.poNumber);
      const poCaptures = captures.filter(c => cleanPo(c.poNumber) === norm);
      return {
        ...po,
        acceptedCaptures: poCaptures,
        acceptedBills: poCaptures.map(c => ({
          id: c.id,
          invoiceNo: c.invoiceNo || c.billNo || 'N/A',
          materialName: c.materialName || c.category || 'Trim Item',
          pieces: Number(c.pieces) || 0,
          packets: Number(c.packets) || 1,
          location: c.storeLocation || 'Main Store',
          date: c.capturedAt ? new Date(c.capturedAt).toLocaleDateString('en-GB') : (c.date || 'N/A'),
          approvedBy: c.approvedBy || 'Admin',
          approvedAt: c.approvedAt || c.capturedAt || 'N/A'
        }))
      };
    });
};

export const createPO = async (po) => {
  const itemsJson = po.items ? (typeof po.items === 'string' ? po.items : JSON.stringify(po.items)) : '[]';
  let cleanPo = (po.poNumber || '').trim();

  // If no PO number provided, generate next year-based PO/YYYY/N
  if (!cleanPo) {
    cleanPo = await getNextGeneralPoNumber(po.date);
  }

  // Check if a record with this exact poNumber already exists to prevent duplicate rows
  const [existing] = await pool.execute('SELECT id FROM purchase_orders WHERE LOWER(poNumber) = LOWER(?)', [cleanPo]);

  let finalId = po.id;
  if (existing.length > 0) {
    finalId = existing[0].id;
  } else if (!po.id || String(po.id).startsWith('PO')) {
    try {
      const [rows] = await pool.execute('SELECT id FROM purchase_orders');
      const ids = rows.map(r => parseInt(r.id, 10)).filter(n => !isNaN(n));
      const maxId = ids.length > 0 ? Math.max(...ids) : 11000;
      finalId = String(Math.max(maxId, 11000) + 1);
    } catch (err) {
      console.warn("Failed to generate sequential PO ID:", err.message);
      finalId = cleanPo.replace(/^PO-?/i, '') || String(Date.now());
    }
  }

  const supName = (po.supervisorName || po.supervisor || po.Supervisor || po.supervisor_name || '').trim();
  const cleanLotNo = String(po.lotNo || '').trim();
  const inStockTotal = Number(po.in_stock_total ?? po.inStockTotal) || 0;
  const virtualAllotTotal = Number(po.virtual_allotment_total ?? po.virtualAllotmentTotal) || 0;
  const balanceTotal = Number(po.balance_total ?? po.balanceTotal) || 0;
  const lotNosStr = String(po.lot_nos ?? po.lotNos ?? cleanLotNo ?? '').trim();
  const rawBalanceJson = po.balance_sheet_json ?? po.balanceSheetSnapshot ?? po.balanceSheetJson ?? null;
  const balanceSheetJsonStr = rawBalanceJson
    ? (typeof rawBalanceJson === 'string' ? rawBalanceJson : JSON.stringify(rawBalanceJson))
    : null;

  try {
    await pool.execute(
      `INSERT INTO purchase_orders
        (id,poNumber,vendorName,designName,designCategory,lotNo,
         items,subtotal,taxRate,tax,total,date,deliveryDate,status,
         requisitionRaisedBy,preparedBy,approvedBy,remarks,supervisorName,
         in_stock_total,virtual_allotment_total,balance_total,lot_nos,balance_sheet_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE
         vendorName = VALUES(vendorName),
         designName = VALUES(designName),
         designCategory = VALUES(designCategory),
         lotNo = VALUES(lotNo),
         items = VALUES(items),
         subtotal = VALUES(subtotal),
         taxRate = VALUES(taxRate),
         tax = VALUES(tax),
         total = VALUES(total),
         date = VALUES(date),
         deliveryDate = VALUES(deliveryDate),
         status = VALUES(status),
         requisitionRaisedBy = VALUES(requisitionRaisedBy),
         preparedBy = VALUES(preparedBy),
         approvedBy = VALUES(approvedBy),
         remarks = VALUES(remarks),
         supervisorName = VALUES(supervisorName),
         in_stock_total = VALUES(in_stock_total),
         virtual_allotment_total = VALUES(virtual_allotment_total),
         balance_total = VALUES(balance_total),
         lot_nos = VALUES(lot_nos),
         balance_sheet_json = VALUES(balance_sheet_json)`,
      [finalId, cleanPo, po.vendorName || '',
        po.designName || '', po.designCategory || '', cleanLotNo, itemsJson,
        po.subtotal || 0, po.taxRate || 18, po.tax || 0, po.total || 0,
        po.date || '', po.deliveryDate || '', po.status || 'Draft',
        po.requisitionRaisedBy || '', po.preparedBy || '', po.approvedBy || '',
        po.remarks || '', supName,
        inStockTotal, virtualAllotTotal, balanceTotal, lotNosStr, balanceSheetJsonStr]
    );
  } catch (repErr) {
    try {
      await pool.execute(
        `REPLACE INTO purchase_orders
          (id,poNumber,vendorName,designName,designCategory,
           items,subtotal,taxRate,tax,total,date,deliveryDate,status,
           requisitionRaisedBy,preparedBy,approvedBy,remarks)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [finalId, cleanPo, po.vendorName || '',
          po.designName || '', po.designCategory || '', itemsJson,
          po.subtotal || 0, po.taxRate || 18, po.tax || 0, po.total || 0,
          po.date || '', po.deliveryDate || '', po.status || 'Draft',
          po.requisitionRaisedBy || '', po.preparedBy || '', po.approvedBy || '',
          po.remarks || '']
      );
    } catch (_) {
      await pool.execute(
        `REPLACE INTO purchase_orders
          (id,poNumber,vendorName,designName,designCategory,
           items,subtotal,taxRate,tax,total,date,deliveryDate,status,
           requisitionRaisedBy,preparedBy,approvedBy)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [finalId, cleanPo, po.vendorName || '',
          po.designName || '', po.designCategory || '', itemsJson,
          po.subtotal || 0, po.taxRate || 18, po.tax || 0, po.total || 0,
          po.date || '', po.deliveryDate || '', po.status || 'Draft',
          po.requisitionRaisedBy || '', po.preparedBy || '', po.approvedBy || '']
      );
    }
  }

  return { ...po, id: finalId, poNumber: cleanPo, supervisorName: supName, supervisor: supName };
};

export const updatePOStatus = async (id, status) => {
  await pool.execute('UPDATE purchase_orders SET status=? WHERE id=?', [status, id]);
};

export const updatePOSignatures = async (idOrPo, { requisitionRaisedBy, preparedBy, approvedBy, supervisorName }) => {
  const cleanStr = String(idOrPo || '').trim();
  const lowerStr = cleanStr.toLowerCase();
  const digitsOnly = cleanStr.replace(/\D/g, '');
  const sup = (supervisorName || '').trim();
  try {
    await pool.execute(
      `UPDATE purchase_orders 
       SET requisitionRaisedBy=?, preparedBy=?, approvedBy=?, supervisorName=? 
       WHERE id=? OR LOWER(poNumber)=? OR poNumber LIKE ? OR poNumber LIKE ?`,
      [
        requisitionRaisedBy || '',
        preparedBy || '',
        approvedBy || '',
        sup,
        cleanStr,
        lowerStr,
        `%${lowerStr}%`,
        digitsOnly ? `%${digitsOnly}%` : lowerStr
      ]
    );
  } catch (_) {
    await pool.execute(
      `UPDATE purchase_orders 
       SET requisitionRaisedBy=?, preparedBy=?, approvedBy=? 
       WHERE id=? OR LOWER(poNumber)=? OR poNumber LIKE ? OR poNumber LIKE ?`,
      [
        requisitionRaisedBy || '',
        preparedBy || '',
        approvedBy || '',
        cleanStr,
        lowerStr,
        `%${lowerStr}%`,
        digitsOnly ? `%${digitsOnly}%` : lowerStr
      ]
    );
  }
  return { success: true };
};

export const updatePOScans = async (idOrPo, scansPayload = {}) => {
  const cleanStr = String(idOrPo || '').trim();
  const lowerStr = cleanStr.toLowerCase();
  const digitsOnly = cleanStr.replace(/\D/g, '');
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

  const [existingRows] = await pool.execute(
    `SELECT * FROM purchase_orders WHERE id = ? OR LOWER(poNumber) = ? OR poNumber LIKE ? LIMIT 1`,
    [cleanStr, lowerStr, digitsOnly ? `%${digitsOnly}%` : lowerStr]
  );
  const existing = existingRows[0];
  if (!existing) {
    throw new Error('Purchase order not found');
  }

  const gateVal = scansPayload.gate_scanned !== undefined ? String(scansPayload.gate_scanned || '').trim() : (existing.gate_scanned || '');
  const gateAtVal = scansPayload.gate_scanned_at !== undefined
    ? String(scansPayload.gate_scanned_at || '').trim()
    : (gateVal && gateVal !== (existing.gate_scanned || '') ? now : (gateVal ? (existing.gate_scanned_at || now) : ''));

  const matVal = scansPayload.material_scanned !== undefined ? String(scansPayload.material_scanned || '').trim() : (existing.material_scanned || '');
  const matAtVal = scansPayload.material_scanned_at !== undefined
    ? String(scansPayload.material_scanned_at || '').trim()
    : (matVal && matVal !== (existing.material_scanned || '') ? now : (matVal ? (existing.material_scanned_at || now) : ''));

  const storeVal = scansPayload.store_scanned !== undefined ? String(scansPayload.store_scanned || '').trim() : (existing.store_scanned || '');
  const storeAtVal = scansPayload.store_scanned_at !== undefined
    ? String(scansPayload.store_scanned_at || '').trim()
    : (storeVal && storeVal !== (existing.store_scanned || '') ? now : (storeVal ? (existing.store_scanned_at || now) : ''));

  await pool.execute(
    `UPDATE purchase_orders
     SET gate_scanned = ?, gate_scanned_at = ?,
         material_scanned = ?, material_scanned_at = ?,
         store_scanned = ?, store_scanned_at = ?
     WHERE id = ?`,
    [gateVal, gateAtVal, matVal, matAtVal, storeVal, storeAtVal, existing.id]
  );

  // Also log newly added scan stages into scans audit log
  const poRef = existing.poNumber || cleanStr;
  const vendor = existing.vendorName || 'PO Scan Update';
  const stageLogPairs = [
    ['gate_entry', gateVal, existing.gate_scanned],
    ['material_in', matVal, existing.material_scanned],
    ['store_scan', storeVal, existing.store_scanned]
  ];
  for (const [scanType, nextName, prevName] of stageLogPairs) {
    if (nextName && nextName !== String(prevName || '').trim()) {
      await pool.execute(
        `INSERT INTO scans (lot_number, scan_type, person_name, material_name, quantity, supplier_name)
         VALUES (?, ?, ?, 'PO Scan Update', 0, ?)`,
        [poRef, scanType, nextName, vendor]
      ).catch(() => { });
      await recordScanAppEntry({
        lot_number: poRef,
        scan_type: scanType,
        person_name: nextName,
        material_name: 'PO Scan Update',
        quantity: 0,
        supplier_name: vendor
      }).catch(() => { });
    }
  }

  return {
    success: true,
    po: {
      ...existing,
      gate_scanned: gateVal,
      gate_scanned_at: gateAtVal,
      material_scanned: matVal,
      material_scanned_at: matAtVal,
      store_scanned: storeVal,
      store_scanned_at: storeAtVal
    }
  };
};

export const getPOByNumberOrId = async (poIdentifier) => {
  const [rows] = await pool.execute(
    'SELECT * FROM purchase_orders WHERE poNumber = ? OR id = ?',
    [poIdentifier, poIdentifier]
  );
  if (rows[0]) {
    const po = rows[0];
    let items = [];
    try {
      items = po.items ? (typeof po.items === 'string' ? JSON.parse(po.items) : po.items) : [];
    } catch (_) {
      items = [];
    }
    const totalOrdered = items.reduce((sum, itm) => sum + (parseFloat(itm.qty || itm.quantity || 0) || 0), 0);

    let totalReceived = 0;
    try {
      const [recvRows] = await pool.execute(
        'SELECT SUM(pieces) as totalPieces FROM weight_capture WHERE LOWER(poNumber) = ?',
        [(po.poNumber || '').toLowerCase()]
      );
      totalReceived = Number(recvRows[0]?.totalPieces) || 0;
    } catch (_) { }

    let computedStatus = po.status || 'Sent to Vendor';
    if (totalOrdered > 0) {
      if (totalReceived >= totalOrdered) {
        computedStatus = 'Completed';
      } else if (totalReceived > 0) {
        computedStatus = 'Partially Received';
      }
    } else if (totalReceived > 0) {
      computedStatus = 'Completed';
    }

    const sup = po.supervisorName || po.Supervisor || po.supervisor || po.supervisor_name || '';

    return {
      ...po,
      items,
      totalOrdered,
      totalReceived,
      status: computedStatus,
      supervisorName: sup,
      supervisor: sup
    };
  }
  return null;
};


// ── Vendors ───────────────────────────────────────────────────────────────────

export const getAllVendors = async () => {
  const [rows] = await pool.execute('SELECT * FROM vendors');
  return rows;
};

export const createVendor = async (v) => {
  await pool.execute(
    'REPLACE INTO vendors (id,name,email,address,materialsJoined) VALUES (?,?,?,?,?)',
    [v.id, v.name, v.email || '', v.address || '', v.materialsJoined || '']
  );
};

export const deleteVendor = async (id) => {
  await pool.execute('DELETE FROM vendors WHERE id=?', [id]);
};

// ── Settings ──────────────────────────────────────────────────────────────────

export const getSetting = async (key) => {
  const [rows] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key=?', [key]);
  if (!rows[0]) return null;
  const parsed = JSON.parse(rows[0].setting_value);
  if (key === 'designers_list' && Array.isArray(parsed)) {
    const cleaned = parsed.filter(d => !['sarah connor', 'michael scott'].includes(String(d).toLowerCase().trim()));
    return cleaned.length > 0 ? (cleaned.includes('Admin') ? cleaned : ['Admin', ...cleaned]) : ['Admin'];
  }
  return parsed;
};

export const setSetting = async (key, value) => {
  const newStr = JSON.stringify(value);
  try {
    const [rows] = await pool.execute('SELECT setting_value FROM settings WHERE setting_key=?', [key]);
    if (rows[0] && rows[0].setting_value === newStr) {
      // Setting value is already identical; skip redundant DB writes and sync logs
      return;
    }
  } catch (_) { }

  await pool.execute(
    'REPLACE INTO settings (setting_key,setting_value) VALUES (?,?)',
    [key, newStr]
  );

  // If warehouse_racks is updated, automatically sync to warehouse_locations table
  if (key === 'warehouse_racks' && Array.isArray(value)) {
    try {
      if (value.length > 0) {
        await bulkSaveWarehouseLocations(value);
        console.log(`[DB] Successfully synced and updated ${value.length} racks in warehouse_locations table.`);
      }
    } catch (locSyncErr) {
      console.error('[DB] Failed to sync warehouse_locations on setting update:', locSyncErr.message);
    }
  }
};

// ── Issue Logs ────────────────────────────────────────────────────────────────

export const getAllIssueLogs = async (options = {}) => {
  const limit = parseInt(options?.limit, 10);
  const offset = Math.max(0, parseInt(options?.offset, 10) || 0);
  const sql = (!isNaN(limit) && limit > 0)
    ? `SELECT * FROM issue_logs ORDER BY date DESC LIMIT ${Math.min(limit, 5000)} OFFSET ${offset}`
    : 'SELECT * FROM issue_logs ORDER BY date DESC';
  const [rows] = await pool.execute(sql);
  return rows.map(r => {
    let mats = [];
    if (r.materials) {
      try { mats = typeof r.materials === 'string' ? JSON.parse(r.materials) : r.materials; } catch (_) { mats = []; }
    }
    return {
      ...r,
      materials: mats,
      isReissue: !!r.isReissue,
      isReturn: !!r.isReturn,
      remarks: r.remarks || ''
    };
  });
};

export const createIssueLog = async (log, dbConn = pool) => {
  const materialsJson = log.materials ? JSON.stringify(log.materials) : '[]';
  try {
    await dbConn.execute(
      `INSERT INTO issue_logs (id,lotId,isReissue,isReturn,category,volume,personName,receiverName,receiverDept,date,materials,remarks)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE lotId=VALUES(lotId), date=VALUES(date), personName=VALUES(personName), receiverName=VALUES(receiverName), receiverDept=VALUES(receiverDept), materials=VALUES(materials), remarks=VALUES(remarks)`,
      [log.id, log.lotId || '', log.isReissue ? 1 : 0, log.isReturn ? 1 : 0,
      log.category || '', log.volume || 0, log.personName || '', log.receiverName || '', log.receiverDept || '', log.date || '', materialsJson, log.remarks || '']
    );
  } catch (err) {
    await dbConn.execute(
      `INSERT INTO issue_logs (id,lotId,isReissue,isReturn,category,volume,personName,receiverName,receiverDept,date,materials)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON DUPLICATE KEY UPDATE lotId=VALUES(lotId), date=VALUES(date), personName=VALUES(personName), receiverName=VALUES(receiverName), receiverDept=VALUES(receiverDept), materials=VALUES(materials)`,
      [log.id, log.lotId || '', log.isReissue ? 1 : 0, log.isReturn ? 1 : 0,
      log.category || '', log.volume || 0, log.personName || '', log.receiverName || '', log.receiverDept || '', log.date || '', materialsJson]
    );
  }
};

export const getCuttingHeaderOnlyByLot = async (lotNo) => {
  const cleanLot = String(lotNo || '').trim();
  let [headers] = await pool.execute('SELECT * FROM cutting_header WHERE Lot_Number = ? ORDER BY Cutting_Qty DESC, id DESC LIMIT 1', [cleanLot]);
  if (headers.length === 0) {
    [headers] = await pool.execute('SELECT * FROM cutting_header WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?)) ORDER BY Cutting_Qty DESC, id DESC LIMIT 1', [cleanLot]);
  }
  if (headers.length === 0) return null;
  const header = headers[0];
  return {
    header,
    rows: [],
    cuttingQty: Number(header.Cutting_Qty) || 0,
    updatedAt: header.updated_at || header.Saved_At || null,
    source: 'Cutting Header DB'
  };
};

export const getCuttingMatrixByLot = async (lotNo) => {
  const cleanLot = String(lotNo || '').trim();
  // Indexed lookup on cutting_header(Lot_Number) — fetch all matching headers in case duplicates exist
  let [headers] = await pool.execute('SELECT * FROM cutting_header WHERE Lot_Number = ? ORDER BY Cutting_Qty DESC, id DESC', [cleanLot]);
  if (headers.length === 0) {
    [headers] = await pool.execute('SELECT * FROM cutting_header WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?)) ORDER BY Cutting_Qty DESC, id DESC', [cleanLot]);
  }
  if (headers.length === 0) return null;

  let header = headers[0];
  let matrixRows = [];

  if (headers.length === 1) {
    [matrixRows] = await pool.execute('SELECT * FROM cuttings_matrix WHERE header_id = ?', [header.id]);
  } else {
    // Multiple header rows exist for the same Lot_Number (e.g. 1851 & 1852): pick the one with real highest matrix total
    const headerIds = headers.map(h => h.id);
    const placeholders = headerIds.map(() => '?').join(', ');
    const [allMatrixRows] = await pool.execute(`SELECT * FROM cuttings_matrix WHERE header_id IN (${placeholders})`, headerIds);
    const rowsByHeader = new Map();
    for (const r of allMatrixRows) {
      if (!rowsByHeader.has(r.header_id)) rowsByHeader.set(r.header_id, []);
      rowsByHeader.get(r.header_id).push(r);
    }
    let bestScore = -1;
    for (const h of headers) {
      const hRows = rowsByHeader.get(h.id) || [];
      const hSum = hRows.reduce((s, r) => s + (Number(r.Total_Pcs) || 0), 0);
      const score = hSum > 0 ? hSum : (Number(h.Cutting_Qty) || 0);
      if (score > bestScore) {
        bestScore = score;
        header = h;
        matrixRows = hRows;
      }
    }
  }

  let parsedRows = matrixRows.map(row => {
    let sizes = {};
    if (row.size_payload) {
      try {
        sizes = typeof row.size_payload === 'string' ? JSON.parse(row.size_payload) : row.size_payload;
      } catch (_) { }
    }
    if (!sizes || Object.keys(sizes).length === 0) {
      if (row.M !== null && row.M !== undefined) sizes['M'] = row.M;
      if (row.L !== null && row.L !== undefined) sizes['L'] = row.L;
      if (row.XL !== null && row.XL !== undefined) sizes['XL'] = row.XL;
      if (row.XXL !== null && row.XXL !== undefined) sizes['XXL'] = row.XXL;
    }

    return {
      color: row.Color || '',
      cuttingTable: row.Cutting_Table,
      sizes: sizes,
      totalPcs: row.Total_Pcs || 0
    };
  });

  // If no detailed matrix rows exist in cuttings_matrix table, generate them from Challan History or Shades & Sizes
  if (parsedRows.length === 0 && (header.Challan_History || header.Shades || header.Sizes || header.Cutting_Qty)) {
    const tableNo = parseInt(header.HeaderCols, 10) || 6;
    const standardSizes = ['M', 'L', 'XL', 'XXL'];

    // 1. Try to extract item breakdowns from challanHistory JSON
    let breakdownItems = [];
    if (header.Challan_History) {
      try {
        const parsedHistory = typeof header.Challan_History === 'string' ? JSON.parse(header.Challan_History) : header.Challan_History;
        if (Array.isArray(parsedHistory)) {
          for (const entry of parsedHistory) {
            if (entry && Array.isArray(entry.items) && entry.items.length > 0) {
              breakdownItems = entry.items.map(it => ({
                color: it.shade || it.color || '',
                qty: parseInt(it.qty || it.quantity || 0, 10)
              })).filter(it => it.color && it.qty > 0);
              if (breakdownItems.length > 0) break;
            }
          }
        }
      } catch (e) { }
    }

    // 2. If no items from challanHistory, parse from shadesStr
    if (breakdownItems.length === 0) {
      const rawShades = (header.Shades || 'Standard')
        .split(/[,/;\r\n]+/)
        .map(s => s.trim())
        .filter(s => s.length > 0 && !s.toLowerCase().includes('total'));

      const parsedShades = rawShades.map(s => {
        const qtyMatch = s.match(/\[(\d+)\]|\((\d+)\)/);
        const count = qtyMatch ? parseInt(qtyMatch[1] || qtyMatch[2], 10) : 1;
        return { color: s, count };
      });

      const uniqueShades = parsedShades.filter(s => s.color.length > 0);
      if (uniqueShades.length === 0) uniqueShades.push({ color: 'As Per Spec', count: 1 });

      const total = parseInt(header.Cutting_Qty, 10) || 0;
      if (total > 0) {
        const totalRatio = uniqueShades.reduce((sum, s) => sum + s.count, 0) || uniqueShades.length;

        breakdownItems = uniqueShades.map(s => ({
          color: s.color,
          qty: Math.max(1, Math.round(total * (s.count / totalRatio)))
        }));
      }
    }

    if (breakdownItems.length > 0) {

      const rawSizes = (header.Sizes || 'M, L, XL, XXL')
        .split(/[,/;\r\n]+/)
        .map(s => s.trim().toUpperCase())
        .filter(s => s.length > 0);

      const activeSizes = rawSizes.length > 0 ? rawSizes : standardSizes;

      let sizeWeights = {};
      const sizeKeys = activeSizes.join(',');
      if (sizeKeys === 'M,L,XL') {
        sizeWeights = { 'M': 2, 'L': 2, 'XL': 1 };
      } else if (sizeKeys === 'S,M,L,XL') {
        sizeWeights = { 'S': 1, 'M': 2, 'L': 2, 'XL': 1 };
      } else {
        activeSizes.forEach(sz => { sizeWeights[sz] = 1; });
      }
      const totalWeight = activeSizes.reduce((sum, sz) => sum + (sizeWeights[sz] || 1), 0);

      parsedRows = breakdownItems.map(bItem => {
        const sizeMap = {};
        const itemQty = bItem.qty;

        if (activeSizes.length === 1) {
          sizeMap[activeSizes[0]] = itemQty;
        } else {
          let distributedSum = 0;
          activeSizes.forEach((sz, sIdx) => {
            if (sIdx === activeSizes.length - 1) {
              sizeMap[sz] = Math.max(0, itemQty - distributedSum);
            } else {
              const w = sizeWeights[sz] || 1;
              const szQty = Math.round(itemQty * (w / totalWeight));
              sizeMap[sz] = szQty;
              distributedSum += szQty;
            }
          });
        }

        if (activeSizes.every(sz => standardSizes.includes(sz))) {
          standardSizes.forEach(sz => {
            if (sizeMap[sz] === undefined) sizeMap[sz] = 0;
          });
        }

        return {
          color: bItem.color,
          cuttingTable: tableNo,
          sizes: sizeMap,
          totalPcs: itemQty
        };
      });
    }
  }

  // Query latest doori payload for this lot
  let dooriPayload = null;
  try {
    const [dooriRows] = await pool.execute(
      'SELECT dori_payload FROM doori WHERE LOWER(Lot_Number) = LOWER(?) ORDER BY version DESC LIMIT 1',
      [lotNo]
    );
    if (dooriRows.length > 0) {
      dooriPayload = dooriRows[0].dori_payload || null;
    }
  } catch (err) {
    console.warn('Failed to query latest doori_payload:', err.message);
  }

  return {
    lotNumber: header.Lot_Number,
    style: header.Style || '',
    fabric: header.Fabric || '',
    garmentType: header.Garment_Type || '',
    brand: header.Brand || '',
    partyName: header.Party_Name || '',
    cuttingQty: header.Cutting_Qty || 0,
    shades: header.Shades || '',
    sizes: header.Sizes || '',
    dateOfIssue: header.Date_of_Issue || '',
    jobOrderDate: header.JobOrder_Date || '',
    header: header,
    zipPayload: header.zip_payload || null,
    doriPayload: dooriPayload,
    rows: parsedRows
  };
};

export const createHistoryEntry = async (lotId, action, actorName, details = '') => {
  const timestamp = new Date().toLocaleDateString('en-GB') + ' ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  await pool.execute(
    'INSERT INTO design_history (lotId, action, actorName, timestamp, details) VALUES (?, ?, ?, ?, ?)',
    [lotId, action, actorName, timestamp, details]
  );
};

export const getAllHistory = async () => {
  const [rows] = await pool.execute('SELECT * FROM design_history ORDER BY id DESC');
  return rows;
};

let activityLogTableEnsured = false;
async function ensureActivityLogTable() {
  if (activityLogTableEnsured) return;
  await pool.execute(`CREATE TABLE IF NOT EXISTS system_activity_logs (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    panel       VARCHAR(120) NOT NULL,
    tab         VARCHAR(120) DEFAULT '',
    action      VARCHAR(80) NOT NULL,
    entityType  VARCHAR(80) DEFAULT '',
    entityId    VARCHAR(150) DEFAULT '',
    actorName   VARCHAR(120) DEFAULT 'System',
    actorRole   VARCHAR(60) DEFAULT '',
    details     TEXT,
    changesJson LONGTEXT,
    ipAddress   VARCHAR(64) DEFAULT '',
    createdAt   TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_sal_panel (panel),
    INDEX idx_sal_action (action),
    INDEX idx_sal_actor (actorName),
    INDEX idx_sal_created (createdAt)
  )`).catch(() => { });
  activityLogTableEnsured = true;
}

export const logSystemActivity = async ({
  panel = 'System',
  tab = '',
  action = 'UPDATED',
  entityType = '',
  entityId = '',
  actorName = 'System',
  actorRole = '',
  details = '',
  changesJson = null,
  ipAddress = ''
} = {}) => {
  try {
    await ensureActivityLogTable();
    const serializedChanges = changesJson == null
      ? null
      : (typeof changesJson === 'string' ? changesJson : JSON.stringify(changesJson));
    await pool.execute(
      `INSERT INTO system_activity_logs
        (panel, tab, action, entityType, entityId, actorName, actorRole, details, changesJson, ipAddress)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        String(panel || 'System').slice(0, 120),
        String(tab || '').slice(0, 120),
        String(action || 'UPDATED').toUpperCase().slice(0, 80),
        String(entityType || '').slice(0, 80),
        String(entityId || '').slice(0, 150),
        String(actorName || 'System').slice(0, 120),
        String(actorRole || '').slice(0, 60),
        String(details || ''),
        serializedChanges,
        String(ipAddress || '').slice(0, 64)
      ]
    );
  } catch (err) {
    console.warn('logSystemActivity warning:', err.message);
  }
};

export const getSystemActivityLogs = async ({ panel, action, actor, search, limit = 500 } = {}) => {
  await ensureActivityLogTable();
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
  const where = [];
  const params = [];

  if (panel && panel !== 'all') {
    where.push('panel = ?');
    params.push(panel);
  }
  if (action && action !== 'all') {
    where.push('UPPER(action) = UPPER(?)');
    params.push(action);
  }
  if (actor && actor !== 'all') {
    where.push('LOWER(actorName) LIKE ?');
    params.push(`%${String(actor).toLowerCase()}%`);
  }
  if (search && String(search).trim()) {
    const q = `%${String(search).trim().toLowerCase()}%`;
    where.push('(LOWER(panel) LIKE ? OR LOWER(tab) LIKE ? OR LOWER(action) LIKE ? OR LOWER(entityId) LIKE ? OR LOWER(actorName) LIKE ? OR LOWER(details) LIKE ?)');
    params.push(q, q, q, q, q, q);
  }

  const sql = `SELECT * FROM system_activity_logs${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${safeLimit}`;
  const [rows] = await pool.execute(sql, params);
  return rows;
};

// ── PO Number counter (atomic, stored in settings) ──────────────────────────
export const getNextPoNumber = async (type, options = {}) => {
  // Without Lot sequences: elastic-w/o-1, bone-w/o-1, tape-w/o-1, other-w/o-1 (strict sequential auto-increment)
  if (type === 'elastic_wo' || type === 'elastic-wo' || type === 'elastic_w_o') {
    const prefix = 'elastic-w/o-';
    const conn = await pool.getConnection();
    try {
      const [rows1] = await conn.execute("SELECT id FROM issue_logs WHERE LOWER(id) LIKE 'elastic-w/o-%'");
      let [rows2] = [[]];
      try {
        [rows2] = await conn.execute("SELECT slip_no as id FROM elastic_issue WHERE LOWER(slip_no) LIKE 'elastic-w/o-%'");
      } catch (_) { }
      let max = 0;
      for (const r of [...rows1, ...rows2]) {
        const s = String(r.id || '').toLowerCase();
        if (s.startsWith(prefix)) {
          const n = parseInt(s.replace(prefix, ''), 10);
          if (!isNaN(n) && n > max) max = n;
        }
      }
      const next = max + 1;
      try {
        await conn.execute("INSERT INTO settings (setting_key, setting_value) VALUES ('elastic_wo_counter', ?) ON DUPLICATE KEY UPDATE setting_value = ?", [String(max), String(max)]);
      } catch (_) { }
      return `${prefix}${next}`;
    } finally {
      conn.release();
    }
  }

  if (type === 'bone_wo' || type === 'bone-wo') {
    const prefix = 'bone-w/o-';
    const conn = await pool.getConnection();
    try {
      const [rows1] = await conn.execute("SELECT id FROM issue_logs WHERE LOWER(id) LIKE 'bone-w/o-%'");
      let [rows2] = [[]];
      try {
        [rows2] = await conn.execute("SELECT slip_no as id FROM bone_issue WHERE LOWER(slip_no) LIKE 'bone-w/o-%'");
      } catch (_) { }
      let max = 0;
      for (const r of [...rows1, ...rows2]) {
        const s = String(r.id || '').toLowerCase();
        if (s.startsWith(prefix)) {
          const n = parseInt(s.replace(prefix, ''), 10);
          if (!isNaN(n) && n > max) max = n;
        }
      }
      const next = max + 1;
      try {
        await conn.execute("INSERT INTO settings (setting_key, setting_value) VALUES ('bone_wo_counter', ?) ON DUPLICATE KEY UPDATE setting_value = ?", [String(max), String(max)]);
      } catch (_) { }
      return `${prefix}${next}`;
    } finally {
      conn.release();
    }
  }

  if (type === 'tape_wo' || type === 'tape-wo') {
    const prefix = 'tape-w/o-';
    const conn = await pool.getConnection();
    try {
      const [rows1] = await conn.execute("SELECT id FROM issue_logs WHERE LOWER(id) LIKE 'tape-w/o-%'");
      let max = 0;
      for (const r of rows1) {
        const s = String(r.id || '').toLowerCase();
        if (s.startsWith(prefix)) {
          const n = parseInt(s.replace(prefix, ''), 10);
          if (!isNaN(n) && n > max) max = n;
        }
      }
      const next = max + 1;
      try {
        await conn.execute("INSERT INTO settings (setting_key, setting_value) VALUES ('tape_wo_counter', ?) ON DUPLICATE KEY UPDATE setting_value = ?", [String(max), String(max)]);
      } catch (_) { }
      return `${prefix}${next}`;
    } finally {
      conn.release();
    }
  }

  if (type === 'other_wo' || type === 'other-wo') {
    const prefix = 'other-w/o-';
    const conn = await pool.getConnection();
    try {
      const [rows1] = await conn.execute("SELECT id FROM issue_logs WHERE LOWER(id) LIKE 'other-w/o-%'");
      let max = 0;
      for (const r of rows1) {
        const s = String(r.id || '').toLowerCase();
        if (s.startsWith(prefix)) {
          const n = parseInt(s.replace(prefix, ''), 10);
          if (!isNaN(n) && n > max) max = n;
        }
      }
      const next = max + 1;
      return `${prefix}${next}`;
    } finally {
      conn.release();
    }
  }

  // type = 'zip' → returns 'ZIP-PO-0001' | type = 'doori' → returns 'DORI-PO-15001' | type = 'bone'/'bone_issue' → returns 'BONE-ISSUE-0001' | type = 'elastic'/'elastic_issue' → returns 'ELASTIC-ISSUE-0001'
  const key = type === 'zip' ? 'zip_po_counter' : (type === 'bone' || type === 'bone_issue') ? 'bone_issue_counter' : (type === 'elastic' || type === 'elastic_issue') ? 'elastic_issue_counter' : 'doori_po_counter';
  const prefix = type === 'zip' ? 'ZIP-PO' : (type === 'bone' || type === 'bone_issue') ? 'BONE-ISSUE' : (type === 'elastic' || type === 'elastic_issue') ? 'ELASTIC-ISSUE' : 'DORI-PO';
  const minBase = key === 'doori_po_counter' ? 15000 : 0;

  // Use a transaction to safely increment (or read-only peek when options.peek is true)
  const conn = await pool.getConnection();
  try {
    if (options?.peek) {
      const [[row]] = await conn.execute('SELECT setting_value FROM settings WHERE setting_key = ?', [key]);
      const currentVal = parseInt(row?.setting_value || '0', 10) || 0;
      const next = Math.max(currentVal, minBase) + 1;
      return `${prefix}-${String(next).padStart(4, '0')}`;
    }

    await conn.beginTransaction();
    await conn.execute('SELECT setting_value FROM settings WHERE setting_key = ? FOR UPDATE', [key]);
    const [[row]] = await conn.execute('SELECT setting_value FROM settings WHERE setting_key = ?', [key]);
    const currentVal = parseInt(row?.setting_value || '0', 10) || 0;
    const next = Math.max(currentVal, minBase) + 1;
    await conn.execute(
      'INSERT INTO settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?',
      [key, String(next), String(next)]
    );
    await conn.commit();
    // Format: ZIP-PO-0001 (padded to at least 4 digits; DORI-PO starts at 15001)
    return `${prefix}-${String(next).padStart(4, '0')}`;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
};

export const parsePoYear = (yearOrDate) => {
  if (typeof yearOrDate === 'number' && yearOrDate >= 2000 && yearOrDate <= 2100) {
    return yearOrDate;
  }
  const s = String(yearOrDate || '').trim();
  if (/^\d{4}$/.test(s)) {
    const y = parseInt(s, 10);
    if (y >= 2000 && y <= 2100) return y;
  }
  const isoMatch = s.match(/^(\d{4})[-/]/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    if (y >= 2000 && y <= 2100) return y;
  }
  const dmyMatch = s.match(/[-/](\d{4})(?:\s|$)/);
  if (dmyMatch) {
    const y = parseInt(dmyMatch[1], 10);
    if (y >= 2000 && y <= 2100) return y;
  }
  return new Date().getFullYear();
};

export const getNextGeneralPoNumber = async (yearOrDate = null) => {
  const targetYear = parsePoYear(yearOrDate);
  try {
    const [rows] = await pool.execute('SELECT poNumber FROM purchase_orders');

    let maxSeq = 0;
    for (const r of rows) {
      if (!r.poNumber) continue;
      const match = String(r.poNumber).trim().match(/^PO\/(\d{4})\/(\d+)$/i);
      if (match) {
        const y = parseInt(match[1], 10);
        const seq = parseInt(match[2], 10);
        if (y === targetYear && seq > maxSeq) {
          maxSeq = seq;
        }
      }
    }

    return `PO/${targetYear}/${maxSeq + 1}`;
  } catch (err) {
    console.error('Error generating next PO number:', err);
    return `PO/${targetYear}/1`;
  }
};

let scanAppTableEnsured = false;
async function ensureScanAppTable() {
  if (scanAppTableEnsured) return;
  await pool.execute(`CREATE TABLE IF NOT EXISTS scan_app (
    id             INT PRIMARY KEY AUTO_INCREMENT,
    reference_no   VARCHAR(150) NOT NULL,
    module_type    VARCHAR(50) DEFAULT 'GENERAL',
    scan_type      VARCHAR(100) NOT NULL,
    person_name    VARCHAR(255) DEFAULT '',
    material_name  VARCHAR(255) DEFAULT '',
    quantity       DOUBLE DEFAULT 0,
    supplier_name  VARCHAR(255) DEFAULT '',
    status         VARCHAR(50) DEFAULT 'Scanned',
    scanned_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`).catch(() => { });
  scanAppTableEnsured = true;
}

function detectScanModuleType(referenceNo, scanType, materialName) {
  const ref = String(referenceNo || '').trim().toUpperCase();
  const st = String(scanType || '').trim().toLowerCase();
  const mat = String(materialName || '').trim().toLowerCase();
  if (st.startsWith('rgp') || ref.startsWith('RGP-')) return 'RGP';
  if (ref.startsWith('ZIP-PO-') || mat.includes('zip')) return 'ZIP';
  if (ref.startsWith('DORI-PO-') || mat.includes('dori')) return 'DORI';
  if (ref.startsWith('PO-') || ref.startsWith('PO/') || st.includes('store')) return 'PO';
  return 'GENERAL';
}

export const recordScanAppEntry = async (scan) => {
  await ensureScanAppTable();
  const refNo = String(scan.lot_number || '').trim() || 'N/A';
  const scanType = String(scan.scan_type || '').trim() || 'unknown';
  const personName = String(scan.person_name || '').trim();
  const materialName = String(scan.material_name || '').trim();
  const qty = Number(scan.quantity) || 0;
  const supplierName = String(scan.supplier_name || '').trim();
  const moduleType = detectScanModuleType(refNo, scanType, materialName);

  const [existingRows] = await pool.execute(
    'SELECT id FROM scan_app WHERE LOWER(TRIM(reference_no)) = LOWER(TRIM(?)) AND LOWER(TRIM(scan_type)) = LOWER(TRIM(?)) LIMIT 1',
    [refNo, scanType]
  );
  if (existingRows && existingRows.length > 0) {
    await pool.execute(
      `UPDATE scan_app
       SET module_type = ?, person_name = ?, material_name = ?, quantity = ?, supplier_name = ?, status = 'Updated', updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [moduleType, personName, materialName, qty, supplierName, existingRows[0].id]
    );
  } else {
    await pool.execute(
      `INSERT INTO scan_app (reference_no, module_type, scan_type, person_name, material_name, quantity, supplier_name, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Scanned')`,
      [refNo, moduleType, scanType, personName, materialName, qty, supplierName]
    );
  }
};

export const getAllScanAppEntries = async (options = {}) => {
  await ensureScanAppTable();
  const [rawRows] = await pool.execute('SELECT * FROM scan_app');
  let scanRows = [];
  let rgpRows = [];
  let poRows = [];
  try {
    const [s] = await pool.execute('SELECT id, lot_number, scan_type, person_name, material_name, quantity, supplier_name, scanned_at FROM scans ORDER BY scanned_at DESC LIMIT 1000');
    scanRows = Array.isArray(s) ? s : [];
  } catch (_) { }
  try {
    const [r] = await pool.execute('SELECT rgp_no, lot_number, material_name, total_qty, vendor_name, status, material_out_scanned, material_out_scanned_at, material_return_scanned, material_return_scanned_at, gate_entry_scanned, gate_entry_scanned_at, created_at FROM rgp ORDER BY id DESC LIMIT 500');
    rgpRows = Array.isArray(r) ? r : [];
  } catch (_) { }
  try {
    const [p] = await pool.execute('SELECT poNumber, vendorName, status, items, gate_scanned, gate_scanned_at, material_scanned, material_scanned_at, store_scanned, store_scanned_at, date FROM purchase_orders ORDER BY id DESC LIMIT 500');
    poRows = Array.isArray(p) ? p : [];
  } catch (_) { }

  const getTs = (sa) => sa.received_time || sa.received_at || sa.updated_at || sa.update_at || sa.scanned_at || sa.created_at || sa.timestamp || null;
  const pickLatestTs = (a, b) => {
    const tA = new Date(a || 0).getTime() || 0;
    const tB = new Date(b || 0).getTime() || 0;
    return tB >= tA ? (b || a || null) : (a || b || null);
  };

  const classifyScanner = (scanType = '') => {
    const t = String(scanType || '').trim().toLowerCase();
    if (t.includes('gate_entry') || t === 'gate' || t.includes('gate entry') || t.includes('stage 1')) return 1;
    if (t.includes('material_in') || t.includes('material_out') || t.includes('material_received') || t.includes('material') || t.includes('stage 2')) return 2;
    if (t.includes('store') || t.includes('supervisor') || t.includes('rgp_return') || t.includes('return') || t.includes('supplier') || t.includes('stage 3') || t.includes('stage 4') || t.includes('closed')) return 3;
    return 0;
  };

  const byRef = new Map();
  const ensureEntry = (refNo, defaults = {}) => {
    const cleanRef = String(refNo || '').trim();
    if (!cleanRef) return null;
    const key = cleanRef.toLowerCase();
    if (!byRef.has(key)) {
      byRef.set(key, {
        id: defaults.id || cleanRef,
        po_no: cleanRef,
        reference_no: cleanRef,
        module_type: defaults.module_type || (cleanRef.toUpperCase().startsWith('RGP-') ? 'RGP' : cleanRef.toUpperCase().startsWith('PO-') ? 'PO' : 'SCAN'),
        material_name: defaults.material_name || '',
        supplier_name: defaults.supplier_name || '',
        quantity: Number(defaults.quantity) || 0,
        received_quantity: Number(defaults.received_quantity) || 0,
        person_name: defaults.person_name || '',
        scan_type: defaults.scan_type || '',
        scanner_1: { label: 'Gate Entry', done: false, person: '', time: null },
        scanner_2: { label: 'Material In/Out', done: false, person: '', time: null },
        scanner_3: { label: 'Store / Return', done: false, person: '', time: null },
        received_status: 'Pending',
        received_time: null,
        updated_at: null,
        scanned_at: null,
        status: defaults.status || '',
        source: defaults.source || 'scan_app',
        raw_scans: []
      });
    }
    return byRef.get(key);
  };

  const markScanner = (entry, slot, person, ts, rawLabel) => {
    if (!entry || ![1, 2, 3].includes(slot)) return;
    const key = `scanner_${slot}`;
    entry[key].done = true;
    if (person && !entry[key].person) entry[key].person = String(person).trim();
    if (ts) entry[key].time = pickLatestTs(entry[key].time, ts);
    if (ts) {
      entry.updated_at = pickLatestTs(entry.updated_at, ts);
      entry.received_time = pickLatestTs(entry.received_time, ts);
      if (!entry.scanned_at) entry.scanned_at = ts;
    }
    if (person && !entry.person_name) entry.person_name = String(person).trim();
    if (rawLabel) entry.scan_type = rawLabel;
  };

  // 1. Primary source: scan_app rows (supports single-row-per-PO with 3 scanner cols OR multi-row stage logs)
  for (const sa of (Array.isArray(rawRows) ? rawRows : [])) {
    const refNo = sa.po_no || sa.po_number || sa.poNumber || sa.reference_no || sa.rgp_no || sa.rgpNo || sa.lot_number || sa.lotNo || '';
    const entry = ensureEntry(refNo, {
      id: `app-${sa.id ?? refNo}`,
      module_type: sa.module_type || '',
      material_name: sa.material_name || '',
      supplier_name: sa.supplier_name || '',
      quantity: sa.quantity || sa.total_qty || 0,
      received_quantity: sa.received_quantity || sa.received_qty || 0,
      status: sa.status || sa.received_status || sa.partial_or_full || '',
      source: 'scan_app'
    });
    if (!entry) continue;
    const ts = getTs(sa);
    const person = sa.person_name || sa.scanned_by || sa.user_name || sa.supervisor_name || sa.closed_by || '';
    const st = sa.scan_type || sa.stage || sa.current_stage || sa.status || '';
    if (sa.material_name && !entry.material_name) entry.material_name = sa.material_name;
    if (sa.supplier_name && !entry.supplier_name) entry.supplier_name = sa.supplier_name;
    if (Number(sa.quantity || sa.total_qty) > entry.quantity) entry.quantity = Number(sa.quantity || sa.total_qty);
    if (Number(sa.received_quantity || sa.received_qty) > entry.received_quantity) entry.received_quantity = Number(sa.received_quantity || sa.received_qty);
    if (sa.status || sa.received_status || sa.partial_or_full) entry.status = sa.received_status || sa.partial_or_full || sa.status;

    const slot = classifyScanner(st);
    if (slot) markScanner(entry, slot, person, ts, st);

    // Direct multi-scanner columns if the external mobile app writes 1 row per PO
    if (sa.gate_entry_scanned || sa.gate_scanned || sa.scanner_1_status === 'Done' || sa.scanner_1 === true || sa.scanner_1 === 1) {
      markScanner(entry, 1, sa.gate_entry_person || sa.gate_person || person, sa.gate_entry_at || sa.gate_scanned_at || ts, 'gate_entry');
    }
    if (sa.material_in_scanned || sa.material_out_scanned || sa.material_scanned || sa.scanner_2_status === 'Done' || sa.scanner_2 === true || sa.scanner_2 === 1) {
      markScanner(entry, 2, sa.material_in_person || sa.material_person || person, sa.material_in_at || sa.material_out_scanned_at || sa.material_scanned_at || ts, 'material_in');
    }
    if (sa.store_scanned || sa.supervisor_scanned || sa.material_return_scanned || sa.scanner_3_status === 'Done' || sa.scanner_3 === true || sa.scanner_3 === 1) {
      markScanner(entry, 3, sa.store_person || sa.supervisor_name || sa.closed_by || person, sa.store_at || sa.material_return_scanned_at || sa.closed_at || ts, 'store_scan');
    }

    if (ts) {
      entry.updated_at = pickLatestTs(entry.updated_at, ts);
      entry.received_time = pickLatestTs(entry.received_time, ts);
    }
    entry.raw_scans.push({ scan_type: st || 'App Update', person_name: person, quantity: Number(sa.quantity) || 0, scanned_at: ts });
  }

  // 2. Merge scans table checkpoints so all 3 scanners are reflected per PO / RGP / Lot
  for (const s of scanRows) {
    const refNo = s.lot_number || '';
    const entry = ensureEntry(refNo, {
      id: `scan-${s.id}`,
      material_name: s.material_name || '',
      supplier_name: s.supplier_name || '',
      quantity: s.quantity || 0,
      source: 'scans'
    });
    if (!entry) continue;
    if (s.material_name && !entry.material_name) entry.material_name = s.material_name;
    if (s.supplier_name && !entry.supplier_name) entry.supplier_name = s.supplier_name;
    if (Number(s.quantity) > entry.quantity) entry.quantity = Number(s.quantity);
    if (Number(s.quantity) > entry.received_quantity && classifyScanner(s.scan_type) >= 2) {
      entry.received_quantity = Number(s.quantity);
    }
    const slot = classifyScanner(s.scan_type);
    if (slot) markScanner(entry, slot, s.person_name, s.scanned_at, s.scan_type);
    entry.raw_scans.push({ scan_type: s.scan_type, person_name: s.person_name, quantity: Number(s.quantity) || 0, scanned_at: s.scanned_at });
  }

  // 3. Merge RGP 3-scanner columns
  for (const r of rgpRows) {
    const hasAnyScan = r.material_out_scanned || r.material_return_scanned || r.gate_entry_scanned || byRef.has(String(r.rgp_no || '').trim().toLowerCase());
    if (!hasAnyScan) continue;
    const entry = ensureEntry(r.rgp_no, {
      id: `rgp-${r.rgp_no}`,
      module_type: 'RGP',
      material_name: r.material_name || '',
      supplier_name: r.vendor_name || '',
      quantity: r.total_qty || 0,
      status: r.status || '',
      source: 'rgp'
    });
    if (!entry) continue;
    if (r.gate_entry_scanned) markScanner(entry, 1, entry.scanner_1.person || 'Gate', r.gate_entry_scanned_at || r.created_at, 'gate_entry');
    if (r.material_out_scanned) markScanner(entry, 2, entry.scanner_2.person || 'Outward', r.material_out_scanned_at || r.created_at, 'rgp_entry');
    if (r.material_return_scanned || String(r.status || '').toLowerCase() === 'returned') {
      markScanner(entry, 3, entry.scanner_3.person || 'Returned', r.material_return_scanned_at || r.created_at, 'rgp_return');
    }
  }

  // 4. Merge PO 3-scanner columns
  for (const p of poRows) {
    const poNum = p.poNumber || '';
    const hasAnyScan = Boolean(
      (p.gate_scanned && String(p.gate_scanned).trim()) ||
      (p.material_scanned && String(p.material_scanned).trim()) ||
      (p.store_scanned && String(p.store_scanned).trim()) ||
      byRef.has(String(poNum).trim().toLowerCase())
    );
    if (!hasAnyScan) continue;
    let items = [];
    try {
      items = p.items ? (typeof p.items === 'string' ? JSON.parse(p.items) : p.items) : [];
    } catch (_) { }
    const totalOrdered = Array.isArray(items) ? items.reduce((s, it) => s + (parseFloat(it?.qty || it?.quantity || 0) || 0), 0) : 0;
    const entry = ensureEntry(poNum, {
      id: `po-${poNum}`,
      module_type: 'PO',
      supplier_name: p.vendorName || '',
      quantity: totalOrdered,
      status: p.status || '',
      source: 'purchase_orders'
    });
    if (!entry) continue;
    if (totalOrdered > entry.quantity) entry.quantity = totalOrdered;
    if (p.gate_scanned && String(p.gate_scanned).trim()) markScanner(entry, 1, p.gate_scanned, p.gate_scanned_at || p.date, 'gate_entry');
    if (p.material_scanned && String(p.material_scanned).trim()) markScanner(entry, 2, p.material_scanned, p.material_scanned_at || p.date, 'material_in');
    if (p.store_scanned && String(p.store_scanned).trim()) markScanner(entry, 3, p.store_scanned, p.store_scanned_at || p.date, 'store_scan');
  }

  // Compute Partial / Full Received status & Received Time
  const rows = Array.from(byRef.values()).map(entry => {
    const doneCount = [entry.scanner_1.done, entry.scanner_2.done, entry.scanner_3.done].filter(Boolean).length;
    const statusLower = String(entry.status || '').toLowerCase();
    let receivedStatus = 'Pending';
    if (
      statusLower.includes('full') ||
      statusLower.includes('closed') ||
      statusLower.includes('completed') ||
      statusLower === 'returned' ||
      doneCount === 3 ||
      (entry.quantity > 0 && entry.received_quantity >= entry.quantity)
    ) {
      receivedStatus = 'Full Received';
    } else if (
      statusLower.includes('partial') ||
      doneCount > 0 ||
      entry.received_quantity > 0
    ) {
      receivedStatus = 'Partial';
    }
    const receivedTime = entry.scanner_3.time || entry.scanner_2.time || entry.received_time || entry.updated_at || entry.scanner_1.time || null;
    return {
      ...entry,
      scanners_done: doneCount,
      received_status: receivedStatus,
      received_time: receivedTime,
      updated_at: entry.updated_at || receivedTime
    };
  });

  rows.sort((a, b) => {
    const tB = new Date(b.received_time || b.updated_at || 0).getTime() || 0;
    const tA = new Date(a.received_time || a.updated_at || 0).getTime() || 0;
    return tB - tA;
  });

  const limit = parseInt(options?.limit, 10);
  const offset = Math.max(0, parseInt(options?.offset, 10) || 0);
  if (!isNaN(limit) && limit > 0) {
    return rows.slice(offset, offset + Math.min(limit, 5000));
  }
  return rows;
};

let scannerDetailsAppReady = false;
export const ensureScannerDetailsAppTable = async () => {
  if (scannerDetailsAppReady) return;
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS scanner_details_app (
      id INT AUTO_INCREMENT PRIMARY KEY,
      po_no VARCHAR(150) DEFAULT '',
      reference_no VARCHAR(150) DEFAULT '',
      lot_number VARCHAR(150) DEFAULT '',
      module_type VARCHAR(50) DEFAULT 'APP',
      scan_type VARCHAR(100) DEFAULT '',
      person_name VARCHAR(255) DEFAULT '',
      material_name VARCHAR(255) DEFAULT '',
      quantity DECIMAL(14,2) DEFAULT 0,
      received_quantity DECIMAL(14,2) DEFAULT 0,
      supplier_name VARCHAR(255) DEFAULT '',
      scanner_1 VARCHAR(255) DEFAULT '',
      scanner_2 VARCHAR(255) DEFAULT '',
      scanner_3 VARCHAR(255) DEFAULT '',
      received_status VARCHAR(100) DEFAULT '',
      status VARCHAR(100) DEFAULT '',
      remarks TEXT,
      scanned_at TIMESTAMP NULL DEFAULT NULL,
      received_time TIMESTAMP NULL DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  scannerDetailsAppReady = true;
};

export const getAllScannerDetailsApp = async (options = {}) => {
  try {
    await ensureScannerDetailsAppTable();
  } catch (err) {
    console.warn('ensureScannerDetailsAppTable warning:', err.message);
  }
  let rawRows = [];
  try {
    const [rowsResult] = await pool.execute('SELECT * FROM scanner_details_app');
    rawRows = Array.isArray(rowsResult) ? rowsResult : [];
  } catch (err) {
    if (err?.code === 'ER_NO_SUCH_TABLE') {
      return [];
    }
    throw err;
  }
  const rows = [...rawRows];
  const getRowTs = (r) =>
    r.updated_at || r.update_at || r.received_time || r.received_at || r.scanned_at || r.created_at || r.timestamp || 0;
  rows.sort((a, b) => {
    const tB = new Date(getRowTs(b) || 0).getTime() || 0;
    const tA = new Date(getRowTs(a) || 0).getTime() || 0;
    return (tB - tA) || ((Number(b.id) || 0) - (Number(a.id) || 0));
  });
  const limit = parseInt(options?.limit, 10);
  const offset = Math.max(0, parseInt(options?.offset, 10) || 0);
  if (!isNaN(limit) && limit > 0) {
    return rows.slice(offset, offset + Math.min(limit, 5000));
  }
  return rows;
};

// ── Scanner Log entries ───────────────────────────────────────────────────────
export const createScanEntry = async (scan) => {
  // 1. Always insert into scans table & upsert scan_app table (RGP, PO, Zip, Dori)
  await pool.execute(
    `INSERT INTO scans (lot_number, scan_type, person_name, material_name, quantity, supplier_name, rgp_payload)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      scan.lot_number || '',
      scan.scan_type || '',
      scan.person_name || '',
      scan.material_name || '',
      Number(scan.quantity) || 0,
      scan.supplier_name || '',
      scan.rgp_payload || null
    ]
  );
  await recordScanAppEntry(scan).catch((err) => {
    console.warn('[scan_app] Mirror warning:', err.message);
  });

  // 2. Mirror scan data into doori + zip + purchase_orders tables based on scan_type
  // Match specific PO Number FIRST so multiple POs under the same lot track independently;
  // fall back to Lot_Number only when no row matches po_number (legacy lot-only scans).
  const lotNo = String(scan.lot_number || '').trim();
  const now = new Date().toISOString().replace('T', ' ').substring(0, 19);

  if (scan.scan_type === 'gate_entry') {
    const [dooriPoRes] = await pool.execute(
      `UPDATE doori SET
         Gate_Entry_Person = ?,
         Gate_Entry_Date   = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.person_name, now, lotNo]
    );
    const [zipPoRes] = await pool.execute(
      `UPDATE zip SET
         Gate_Entry_Person = ?,
         Gate_Entry_Date   = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.person_name, now, lotNo]
    ).catch(() => [{ affectedRows: 0 }]);

    if ((dooriPoRes?.affectedRows || 0) === 0 && (zipPoRes?.affectedRows || 0) === 0) {
      await pool.execute(
        `UPDATE doori SET
           Gate_Entry_Person = ?,
           Gate_Entry_Date   = ?
         WHERE LOWER(Lot_Number) = LOWER(?)`,
        [scan.person_name, now, lotNo]
      );
      await pool.execute(
        `UPDATE zip SET
           Gate_Entry_Person = ?,
           Gate_Entry_Date   = ?
         WHERE id = (SELECT max_id FROM (SELECT MAX(id) as max_id FROM zip WHERE LOWER(Lot_Number) = LOWER(?)) AS sub)`,
        [scan.person_name, now, lotNo]
      ).catch(() => { });
    }
    // Update purchase_orders table if lotNo matches a PO number or ID
    await pool.execute(
      `UPDATE purchase_orders SET
         gate_scanned    = ?,
         gate_scanned_at = ?
       WHERE LOWER(TRIM(poNumber)) = LOWER(TRIM(?)) OR LOWER(TRIM(id)) = LOWER(TRIM(?))`,
      [scan.person_name, now, lotNo, lotNo]
    ).catch(() => { });
    // Update rgp gate_entry_scanned if lotNo matches an RGP number
    await pool.execute(
      `UPDATE rgp SET
         gate_entry_scanned    = ?,
         gate_entry_scanned_at = ?
       WHERE LOWER(TRIM(rgpNo)) = LOWER(TRIM(?))`,
      [scan.person_name, now, lotNo]
    ).catch(() => { });

  } else if (scan.scan_type === 'material_in') {
    const [dooriPoRes] = await pool.execute(
      `UPDATE doori SET
         Material_Received_By   = ?,
         Material_Received_Date = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.person_name, now, lotNo]
    );
    const [zipPoRes] = await pool.execute(
      `UPDATE zip SET
         Material_Received_By   = ?,
         Material_Received_Date = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.person_name, now, lotNo]
    ).catch(() => [{ affectedRows: 0 }]);

    if ((dooriPoRes?.affectedRows || 0) === 0 && (zipPoRes?.affectedRows || 0) === 0) {
      await pool.execute(
        `UPDATE doori SET
           Material_Received_By   = ?,
           Material_Received_Date = ?
         WHERE LOWER(Lot_Number) = LOWER(?)`,
        [scan.person_name, now, lotNo]
      );
      await pool.execute(
        `UPDATE zip SET
           Material_Received_By   = ?,
           Material_Received_Date = ?
         WHERE id = (SELECT max_id FROM (SELECT MAX(id) as max_id FROM zip WHERE LOWER(Lot_Number) = LOWER(?)) AS sub)`,
        [scan.person_name, now, lotNo]
      ).catch(() => { });
    }
    // Update purchase_orders table if lotNo matches a PO number or ID
    await pool.execute(
      `UPDATE purchase_orders SET
         material_scanned    = ?,
         material_scanned_at = ?
       WHERE LOWER(TRIM(poNumber)) = LOWER(TRIM(?)) OR LOWER(TRIM(id)) = LOWER(TRIM(?))`,
      [scan.person_name, now, lotNo, lotNo]
    ).catch(() => { });

  } else if (scan.scan_type === 'store_scan' || scan.scan_type === 'store_entry') {
    // Update purchase_orders store_scanned details when Store Scanner QR is scanned
    await pool.execute(
      `UPDATE purchase_orders SET
         store_scanned    = ?,
         store_scanned_at = ?
       WHERE LOWER(TRIM(poNumber)) = LOWER(TRIM(?)) OR LOWER(TRIM(id)) = LOWER(TRIM(?))`,
      [scan.person_name, now, lotNo, lotNo]
    ).catch(() => { });

  } else if (scan.scan_type === 'supplier_entry') {
    const [dooriPoRes] = await pool.execute(
      `UPDATE doori SET
         Supplier_Name         = COALESCE(NULLIF(?, ''), Supplier_Name),
         Supplier_Entry_Person = ?,
         Material_Entry_Date   = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.supplier_name, scan.person_name, now, lotNo]
    );
    const [zipPoRes] = await pool.execute(
      `UPDATE zip SET
         Supplier_Name         = COALESCE(NULLIF(?, ''), Supplier_Name),
         Supplier_Entry_Person = ?,
         Material_Entry_Date   = ?
       WHERE LOWER(TRIM(po_number)) = LOWER(?)`,
      [scan.supplier_name, scan.person_name, now, lotNo]
    ).catch(() => [{ affectedRows: 0 }]);

    if ((dooriPoRes?.affectedRows || 0) === 0 && (zipPoRes?.affectedRows || 0) === 0) {
      await pool.execute(
        `UPDATE doori SET
           Supplier_Name         = COALESCE(NULLIF(?, ''), Supplier_Name),
           Supplier_Entry_Person = ?,
           Material_Entry_Date   = ?
         WHERE LOWER(Lot_Number) = LOWER(?)`,
        [scan.supplier_name, scan.person_name, now, lotNo]
      );
      await pool.execute(
        `UPDATE zip SET
           Supplier_Name         = COALESCE(NULLIF(?, ''), Supplier_Name),
           Supplier_Entry_Person = ?,
           Material_Entry_Date   = ?
         WHERE id = (SELECT max_id FROM (SELECT MAX(id) as max_id FROM zip WHERE LOWER(Lot_Number) = LOWER(?)) AS sub)`,
        [scan.supplier_name, scan.person_name, now, lotNo]
      ).catch(() => { });
    }
  } else if (scan.scan_type === 'rgp_entry') {
    // Outward gate pass issue (Material Out)
    await pool.execute(
      `UPDATE rgp SET status = 'Dispatched', material_out_scanned = ?, material_out_scanned_at = ? WHERE LOWER(TRIM(rgpNo)) = LOWER(?)`,
      [scan.person_name || '', now, lotNo]
    ).catch(() => { });
  } else if (scan.scan_type === 'rgp_return') {
    // Inward gate pass return (Material Return)
    await pool.execute(
      `UPDATE rgp SET status = 'Returned', material_return_scanned = ?, material_return_scanned_at = ? WHERE LOWER(TRIM(rgpNo)) = LOWER(?)`,
      [scan.person_name || '', now, lotNo]
    ).catch(() => { });
  }
};

export const getDooriByLotOrPo = async (query) => {
  const q = String(query || '').trim();
  const [rows] = await pool.execute(
    'SELECT * FROM doori WHERE LOWER(Lot_Number) = LOWER(?) OR LOWER(po_number) = LOWER(?) ORDER BY id DESC LIMIT 1',
    [q, q]
  );
  return rows[0] || null;
};

export const getZipByLotOrPo = async (query) => {
  const q = String(query || '').trim();
  // 1. Check zip table
  const [zipRows] = await pool.execute(
    'SELECT * FROM zip WHERE LOWER(Lot_Number) = LOWER(?) OR LOWER(po_number) = LOWER(?) ORDER BY id DESC LIMIT 1',
    [q, q]
  );
  if (zipRows.length > 0) return zipRows[0];

  // 2. Check cutting_header table
  const [chRows] = await pool.execute(
    'SELECT * FROM cutting_header WHERE LOWER(Lot_Number) = LOWER(?) ORDER BY id DESC LIMIT 1',
    [q]
  );
  return chRows[0] || null;
};

export const getAllScans = async () => {
  await ensureScanAppTable();
  const [[scanRows], [scanAppRows]] = await Promise.all([
    pool.execute('SELECT * FROM scans ORDER BY scanned_at DESC, id DESC'),
    pool.execute('SELECT * FROM scan_app').catch(() => [[]])
  ]);

  const getAppTs = (sa) => sa?.updated_at || sa?.update_at || sa?.scanned_at || sa?.created_at || sa?.timestamp || null;
  const sortedAppRows = (Array.isArray(scanAppRows) ? [...scanAppRows] : []).sort((a, b) => {
    const tB = new Date(getAppTs(b) || 0).getTime() || 0;
    const tA = new Date(getAppTs(a) || 0).getTime() || 0;
    return tB - tA;
  });

  const appMap = new Map();
  sortedAppRows.forEach(sa => {
    const ref = String(sa.reference_no || sa.rgp_no || sa.rgpNo || sa.po_number || sa.poNumber || sa.lot_number || sa.lotNo || '').trim();
    const st = String(sa.scan_type || sa.stage || sa.current_stage || sa.status || '').trim();
    if (!ref) return;
    const key = `${ref.toLowerCase()}::${st.toLowerCase()}`;
    if (!appMap.has(key)) appMap.set(key, sa);
  });

  const seenKeys = new Set();
  const merged = (Array.isArray(scanRows) ? scanRows : []).map(s => {
    const ref = String(s.lot_number || '').trim();
    const st = String(s.scan_type || '').trim();
    const key = `${ref.toLowerCase()}::${st.toLowerCase()}`;
    seenKeys.add(key);
    const sa = appMap.get(key);
    return {
      ...s,
      person_name: (sa?.person_name || sa?.scanned_by || sa?.user_name || s.person_name || ''),
      material_name: (sa?.material_name || s.material_name || ''),
      quantity: (sa?.quantity !== undefined && sa?.quantity !== null ? sa.quantity : s.quantity),
      supplier_name: (sa?.supplier_name || s.supplier_name || ''),
      updated_at: getAppTs(sa) || s.scanned_at,
      module_type: sa?.module_type || ''
    };
  });

  // Include records inserted directly into scan_app by external scanner apps
  appMap.forEach((sa, key) => {
    if (!seenKeys.has(key)) {
      const ref = String(sa.reference_no || sa.po_number || sa.lot_number || sa.rgp_no || '').trim();
      const st = String(sa.scan_type || sa.stage || '').trim();
      const ts = getAppTs(sa);
      merged.push({
        id: `scan_app_${sa.id ?? key}`,
        lot_number: ref,
        scan_type: st,
        person_name: sa.person_name || sa.scanned_by || sa.user_name || '',
        material_name: sa.material_name || '',
        quantity: Number(sa.quantity) || 0,
        supplier_name: sa.supplier_name || '',
        scanned_at: sa.scanned_at || ts,
        updated_at: ts,
        module_type: sa.module_type || ''
      });
    }
  });

  merged.sort((a, b) => {
    const tB = new Date(b.updated_at || b.scanned_at || 0).getTime() || 0;
    const tA = new Date(a.updated_at || a.scanned_at || 0).getTime() || 0;
    return tB - tA;
  });
  return merged;
};

export const getAllCuttingHeaders = async () => {
  const [rows] = await pool.execute('SELECT * FROM cutting_header ORDER BY id DESC');
  rows.sort((a, b) => {
    const tB = (b.Saved_At ? new Date(b.Saved_At).getTime() : 0) || (b.Date_of_Issue ? new Date(b.Date_of_Issue).getTime() : 0) || Number(b.id) || 0;
    const tA = (a.Saved_At ? new Date(a.Saved_At).getTime() : 0) || (a.Date_of_Issue ? new Date(a.Date_of_Issue).getTime() : 0) || Number(a.id) || 0;
    return (tB - tA) || (Number(b.id) - Number(a.id));
  });
  return rows;
};

export const getSearchableCuttingHeaders = async () => {
  const [rows] = await pool.execute('SELECT id, Lot_Number, Garment_Type, Style, Brand, Cutting_Qty FROM cutting_header ORDER BY id DESC');
  return rows;
};

export const getAllDooriOrders = async () => {
  const [rows] = await pool.execute(`
    SELECT 
      d.id,
      d.Lot_Number,
      d.version,
      COALESCE(NULLIF(d.Garment_Type, ''), NULLIF(ch.Garment_Type, ''), NULLIF(ds.category, ''), '') as Garment_Type,
      COALESCE(NULLIF(d.Style, ''), NULLIF(ch.Style, ''), NULLIF(ds.style, ''), '') as Style,
      COALESCE(NULLIF(d.Fabric, ''), NULLIF(ch.Fabric, ''), NULLIF(ds.fabricType, ''), '') as Fabric,
      COALESCE(NULLIF(d.Total_Pieces, 0), NULLIF(ch.Cutting_Qty, 0), NULLIF(ch.Stitching_Issue_Qty, 0), 0) as Total_Pieces,
      d.Issue_Date,
      d.Timestamp,
      d.Supervisor,
      d.Dori_Selections,
      d.Selected_Placements,
      d.Placement_Quantities,
      d.Placement_Dori_Types,
      d.Total_Cost,
      d.po_number,
      d.Gate_Entry_Person,
      d.Gate_Entry_Date,
      d.Material_Received_By,
      d.Material_Received_Date,
      d.Supplier_Name,
      d.Supplier_Entry_Person,
      d.Material_Entry_Date,
      d.dori_payload,
      COALESCE(NULLIF(ch.Garment_Type, ''), NULLIF(ds.category, ''), NULLIF(d.Garment_Type, ''), '') as ch_garment,
      COALESCE(NULLIF(ch.Style, ''), NULLIF(ds.style, ''), NULLIF(d.Style, ''), '') as ch_style,
      COALESCE(NULLIF(ch.Fabric, ''), NULLIF(ds.fabricType, ''), NULLIF(d.Fabric, ''), '') as ch_fabric,
      COALESCE(NULLIF(ch.Party_Name, ''), NULLIF(ds.brand, ''), '') as Brand,
      COALESCE(NULLIF(ch.Cutting_Qty, 0), NULLIF(ch.Stitching_Issue_Qty, 0), NULLIF(d.Total_Pieces, 0), 0) as Total_Pieces_CH
    FROM doori d
    LEFT JOIN cutting_header ch ON LOWER(TRIM(d.Lot_Number)) = LOWER(TRIM(ch.Lot_Number))
    LEFT JOIN designs ds ON LOWER(TRIM(d.Lot_Number)) = LOWER(TRIM(ds.id))
    ORDER BY d.Lot_Number ASC, d.version ASC
  `);
  return rows;
};



export const getAllZipOrders = async () => {
  const [rows] = await pool.execute(`
    SELECT
      z.id,
      z.Lot_Number,
      z.version,
      COALESCE(NULLIF(z.Garment_Type, ''), NULLIF(ch.Garment_Type, ''), NULLIF(ds.category, ''), '') as Garment_Type,
      COALESCE(NULLIF(z.Style, ''), NULLIF(ch.Style, ''), NULLIF(ds.style, ''), '') as Style,
      COALESCE(NULLIF(z.Fabric, ''), NULLIF(ch.Fabric, ''), NULLIF(ds.fabricType, ''), '') as Fabric,
      COALESCE(NULLIF(z.Total_Pieces, 0), NULLIF(ch.Cutting_Qty, 0), NULLIF(ch.Stitching_Issue_Qty, 0), 0) as Total_Pieces,
      z.Issue_Date,
      z.Supervisor,
      z.Priority,
      z.Selected_Placements,
      z.Placement_Quantities,
      z.Placement_Zip_Types,
      z.Zip_Selections,
      z.Zip_Quality_Data,
      z.Total_Cost,
      z.po_number,
      z.Gate_Entry_Person,
      z.Gate_Entry_Date,
      z.Material_Received_By,
      z.Material_Received_Date,
      z.Supplier_Name,
      z.Supplier_Entry_Person,
      z.Material_Entry_Date,
      z.Saved_At,
      z.zip_payload,
      COALESCE(NULLIF(ch.Garment_Type, ''), NULLIF(ds.category, ''), NULLIF(z.Garment_Type, ''), '') as ch_garment,
      COALESCE(NULLIF(ch.Style, ''), NULLIF(ds.style, ''), NULLIF(z.Style, ''), '') as ch_style,
      COALESCE(NULLIF(ch.Fabric, ''), NULLIF(ds.fabricType, ''), NULLIF(z.Fabric, ''), '') as ch_fabric,
      COALESCE(NULLIF(ch.Party_Name, ''), NULLIF(ds.brand, ''), '') as Brand,
      COALESCE(NULLIF(ch.Cutting_Qty, 0), NULLIF(ch.Stitching_Issue_Qty, 0), NULLIF(z.Total_Pieces, 0), 0) as Total_Pieces_CH
    FROM zip z
    LEFT JOIN cutting_header ch ON LOWER(TRIM(z.Lot_Number)) = LOWER(TRIM(ch.Lot_Number))
    LEFT JOIN designs ds ON LOWER(TRIM(z.Lot_Number)) = LOWER(TRIM(ds.id))
    ORDER BY z.Lot_Number ASC, z.version ASC
  `);
  return rows;
};


export const updateCuttingHeaderPayload = async (lotNo, payload, extraFields = {}) => {
  // 1. Update the JSON payload column in cutting_header
  await pool.execute(
    'UPDATE cutting_header SET zip_payload = ? WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))',
    [payload, lotNo]
  );

  // 2. Also upsert structured data into the dedicated zip table
  try {
    const parsed = typeof payload === 'string' ? JSON.parse(payload) : payload;
    await upsertZipOrder(lotNo, parsed, payload, extraFields);
  } catch (e) {
    console.warn('[DB] Could not upsert zip table:', e.message);
  }
};

export const upsertZipOrder = async (lotNo, data, rawPayload, extraFields = {}) => {
  // Resolve garment info from cutting_header or designs
  const [cutting] = await pool.execute('SELECT * FROM cutting_header WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))', [lotNo]);
  const cutRow = cutting[0] || {};
  const [designs] = await pool.execute('SELECT * FROM designs WHERE LOWER(TRIM(id)) = LOWER(TRIM(?))', [lotNo]);
  const designRow = designs[0] || {};

  const selPlacements = JSON.stringify(data.selectedPlacements || []);
  const plQty = JSON.stringify(data.placementQuantities || {});
  const plZipTypes = JSON.stringify(data.placementZipTypes || {});
  const zipSel = JSON.stringify(data.zipSelections || {});
  const zipQuality = JSON.stringify(data.zipQualityData || []);

  const garmentType = data.garmentType || extraFields.Garment_Type || extraFields.garmentType || cutRow.Garment_Type || designRow.category || '';
  const style = data.style || extraFields.Style || extraFields.style || cutRow.Style || designRow.style || '';
  const fabric = data.fabric || extraFields.Fabric || extraFields.fabric || cutRow.Fabric || designRow.fabricType || '';
  const totalPieces = parseInt(data.totalPieces || extraFields.Total_Pieces || extraFields.totalPieces || cutRow.Cutting_Qty || cutRow.Stitching_Issue_Qty || designRow.targetPieces) || 0;
  const supplierName = data.supplier || extraFields.Supplier_Name || extraFields.supplier || '';
  const payloadStr = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload || data);

  // Count how many orders already exist for this lot to compute the next version number
  const [[{ existingCount }]] = await pool.execute(
    'SELECT COUNT(*) as existingCount FROM zip WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))',
    [lotNo]
  );
  const nextVersion = parseInt(existingCount) + 1;

  // ALWAYS INSERT a new row — same lot gets a new id and an incremented version number.
  // Version 1 = first order, Version 2 = second order for same lot, etc.
  await pool.execute(
    `INSERT INTO zip (
       Lot_Number, version, Garment_Type, Style, Fabric, Total_Pieces, Issue_Date, Supervisor, Priority,
       Selected_Placements, Placement_Quantities, Placement_Zip_Types, Zip_Selections, Zip_Quality_Data,
       Total_Cost, po_number, zip_payload, Supplier_Name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      lotNo,
      nextVersion,
      garmentType,
      style,
      fabric,
      totalPieces,
      data.issueDate || cutRow.Date_of_Issue || '',
      data.supervisor || cutRow.Supervisor || '',
      data.priority || 'Normal',
      selPlacements,
      plQty,
      plZipTypes,
      zipSel,
      zipQuality,
      parseFloat(data.totalCost || 0),
      data.poNumber || '',
      payloadStr,
      supplierName
    ]
  );
};

export const updateDooriPayload = async (lotNo, data) => {
  const totalCost = parseFloat(data.Total_Cost || 0);
  const poNumber = data.po_number || '';

  // Get cutting_header for garment info and fallback supervisor/date
  const [cutting] = await pool.execute('SELECT * FROM cutting_header WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))', [lotNo]);
  const cutRow = cutting[0] || {};
  const [designs] = await pool.execute('SELECT * FROM designs WHERE LOWER(TRIM(id)) = LOWER(TRIM(?))', [lotNo]);
  const designRow = designs[0] || {};

  let doriPayloadObj = {};
  try {
    doriPayloadObj = typeof data.dori_payload === 'string' ? JSON.parse(data.dori_payload) : (data.dori_payload || {});
  } catch (_) { }

  const supervisor = data.Supervisor || data.supervisor || doriPayloadObj.supervisor || cutRow.Supervisor || '';
  const supplierName = data.Supplier_Name || data.supplier || doriPayloadObj.supplier || '';
  const issueDate = data.Issue_Date || data.issueDate || doriPayloadObj.issueDate || cutRow.Date_of_Issue || cutRow.JobOrder_Date || '';
  const garmentType = data.Garment_Type || data.garmentType || doriPayloadObj.garmentType || cutRow.Garment_Type || designRow.category || '';
  const style = data.Style || data.style || doriPayloadObj.style || cutRow.Style || designRow.style || '';
  const fabric = data.Fabric || data.fabric || doriPayloadObj.fabric || cutRow.Fabric || designRow.fabricType || '';
  const totalPieces = parseInt(data.Total_Pieces || data.totalPieces || doriPayloadObj.totalPieces || doriPayloadObj.pieces || cutRow.Cutting_Qty || cutRow.Stitching_Issue_Qty || designRow.targetPieces) || 0;

  // Count how many doori orders already exist for this lot to compute next version
  const [[{ existingCount }]] = await pool.execute(
    'SELECT COUNT(*) as existingCount FROM doori WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))',
    [lotNo]
  );
  const nextVersion = parseInt(existingCount) + 1;

  // ALWAYS INSERT a new row — same lot gets a new id and incremented version.
  // Version 1 = first order, Version 2 = re-created order, etc. Old data is NEVER modified.
  await pool.execute(
    `INSERT INTO doori (
       Lot_Number, version, Garment_Type, Style, Fabric, Total_Pieces, Issue_Date, Supervisor,
       dori_payload, Dori_Selections, Selected_Placements, Placement_Quantities, Placement_Dori_Types,
       Total_Cost, po_number, Supplier_Name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      lotNo,
      nextVersion,
      garmentType,
      style,
      fabric,
      totalPieces,
      issueDate,
      supervisor,
      data.dori_payload,
      data.Dori_Selections,
      data.Selected_Placements,
      data.Placement_Quantities,
      data.Placement_Dori_Types,
      totalCost,
      poNumber,
      supplierName
    ]
  );
};



export const resetLotOperationalData = async (lotNo) => {
  const lotNoLower = lotNo.trim().toLowerCase();

  // 1. Delete scans
  await pool.execute('DELETE FROM scans WHERE LOWER(lot_number) = ?', [lotNoLower]);

  // 2. Delete doori payload/order
  await pool.execute('DELETE FROM doori WHERE LOWER(Lot_Number) = ?', [lotNoLower]);

  // 3. Delete cutting header (Zip PO) and matrix rows
  await pool.execute('DELETE FROM cuttings_matrix WHERE LOWER(Lot_No) = ?', [lotNoLower]);
  await pool.execute('DELETE FROM cutting_header WHERE LOWER(Lot_Number) = ?', [lotNoLower]);

  // 4. Delete issue logs
  await pool.execute('DELETE FROM issue_logs WHERE LOWER(lotId) = ?', [lotNoLower]);

  // 5. Delete approval requests
  await pool.execute('DELETE FROM approval_requests WHERE LOWER(lotId) = ?', [lotNoLower]);

  // 6. Delete design history log
  await pool.execute('DELETE FROM design_history WHERE LOWER(lot_number) = ?', [lotNoLower]);

  // 7. Delete purchase orders that contain this lot
  await pool.execute('DELETE FROM purchase_orders WHERE items LIKE ?', [`%"lotNumber":"${lotNo}"%`]);
  await pool.execute('DELETE FROM purchase_orders WHERE items LIKE ?', [`%"lotNumber":"${lotNoLower}"%`]);
};

export const duplicateCuttingHeader = async (oldLotNo, newLotNo) => {
  // Check if target already exists
  const [existing] = await pool.execute('SELECT 1 FROM cutting_header WHERE Lot_Number = ?', [newLotNo]);
  if (existing.length > 0) return;

  // Get old row
  const [rows] = await pool.execute('SELECT * FROM cutting_header WHERE Lot_Number = ?', [oldLotNo]);
  if (rows.length === 0) return;

  const oldRow = rows[0];

  // Insert new row cloning old values but with new lot number and empty zip_payload
  const {
    Fabric, Garment_Type, Style, Sizes, Shades, Saved_At, Date_of_Issue, Supervisor,
    Image_Url, Party_Name, Brand, Season, Direct_Stitching, Challan_History, Zip_Order_Date,
    Zip_Received_Date, WIP_Status, Completed_Status, MWK, JobOrder_Date, Manpower,
    Cutting_Qty, Stitching_Issue_Qty, Priority, Sticker
  } = oldRow;

  const [result] = await pool.execute(
    `INSERT INTO cutting_header (
      Lot_Number, Fabric, Garment_Type, Style, Sizes, Shades, Saved_At, Date_of_Issue, Supervisor,
      Image_Url, Party_Name, Brand, Season, Direct_Stitching, Challan_History, Zip_Order_Date,
      Zip_Received_Date, WIP_Status, Completed_Status, MWK, JobOrder_Date, Manpower,
      Cutting_Qty, Stitching_Issue_Qty, Priority, Sticker, zip_payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [
      newLotNo, Fabric, Garment_Type, Style, Sizes, Shades, Saved_At, Date_of_Issue, Supervisor,
      Image_Url, Party_Name, Brand, Season, Direct_Stitching, Challan_History, Zip_Order_Date,
      Zip_Received_Date, WIP_Status, Completed_Status, MWK, JobOrder_Date, Manpower,
      Cutting_Qty, Stitching_Issue_Qty, Priority, Sticker
    ]
  );

  const newHeaderId = result.insertId;

  // Also duplicate cuttings_matrix rows!
  const [matrixRows] = await pool.execute('SELECT * FROM cuttings_matrix WHERE Lot_No = ?', [oldLotNo]);
  for (const mRow of matrixRows) {
    await pool.execute(
      `INSERT INTO cuttings_matrix (
        header_id, Lot_No, Color, Cutting_Table, M, L, XL, XXL, Total_Pcs
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newHeaderId, newLotNo, mRow.Color, mRow.Cutting_Table, mRow.M, mRow.L, mRow.XL, mRow.XXL, mRow.Total_Pcs
      ]
    );
  }
};

export const recordMaterialTransfer = async (t) => {
  await pool.execute(
    `INSERT INTO material_transfers (materialCode, materialName, fromLocation, toLocation, quantity, transferType, operator)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [t.materialCode, t.materialName, t.fromLocation, t.toLocation, t.quantity || 1, t.transferType || 'packet', t.operator || 'Admin']
  );
};

export const getMaterialTransfers = async () => {
  const [rows] = await pool.execute(`
    SELECT t.*, COALESCE(m.itemCode, ic.item_code, t.materialCode) AS itemCode 
    FROM material_transfers t 
    LEFT JOIN materials m ON t.materialCode = m.id 
    LEFT JOIN item_codes ic ON t.materialCode = ic.mt_code 
    ORDER BY t.transferredAt DESC
  `);
  return rows;
};

export const createRgp = async (rgp) => {
  const newEntries = Array.isArray(rgp.entries) ? rgp.entries : [];
  const isDyeing = String(rgp.rgpNo || '').toUpperCase().startsWith('RGP/DYEING/') || String(rgp.rgpType || '').toUpperCase() === 'DYEING';
  if (isDyeing && newEntries.length > 0) {
    const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const [existingRows] = await pool.execute(
      "SELECT rgpNo, date, entries FROM rgp WHERE rgpType = 'DYEING' OR rgpNo LIKE 'RGP/DYEING/%'"
    );
    const existingMap = new Map();
    for (const row of existingRows) {
      if (String(row.rgpNo) === String(rgp.rgpNo)) continue;
      let parsed = [];
      try {
        parsed = typeof row.entries === 'string' ? JSON.parse(row.entries) : (row.entries || []);
      } catch (_) {
        parsed = [];
      }
      if (Array.isArray(parsed)) {
        for (const ent of parsed) {
          const lot = norm(ent.lotNo ?? ent.lot_no ?? ent.lot);
          const item = norm(ent.itemName ?? ent.item_name ?? ent.description ?? ent.item);
          if (lot && item && !existingMap.has(`${lot}___${item}`)) {
            existingMap.set(`${lot}___${item}`, { rgpNo: row.rgpNo, date: row.date });
          }
        }
      }
    }
    for (const ent of newEntries) {
      const lot = norm(ent.lotNo ?? ent.lot_no ?? ent.lot);
      const item = norm(ent.itemName ?? ent.item_name ?? ent.description ?? ent.item);
      if (lot && item && existingMap.has(`${lot}___${item}`)) {
        const match = existingMap.get(`${lot}___${item}`);
        const err = new Error(`Lot ${ent.lotNo} + ${ent.itemName || ent.description} already created in ${match.rgpNo} (${match.date})`);
        err.statusCode = 409;
        throw err;
      }
    }
  }

  const entriesJson = rgp.entries ? JSON.stringify(rgp.entries) : '[]';
  await pool.execute(
    `INSERT INTO rgp 
      (rgpNo, date, vendor, rgpType, department, purpose, expectedReturnDate, vehicleNo, preparedBy, authorizedBy, remarks, entries)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
      date=VALUES(date), vendor=VALUES(vendor), rgpType=VALUES(rgpType), department=VALUES(department), 
      purpose=VALUES(purpose), expectedReturnDate=VALUES(expectedReturnDate), vehicleNo=VALUES(vehicleNo), 
      preparedBy=VALUES(preparedBy), authorizedBy=VALUES(authorizedBy), remarks=VALUES(remarks), entries=VALUES(entries)`,
    [
      rgp.rgpNo, rgp.date, rgp.vendor, rgp.rgpType, rgp.department || '', rgp.purpose || '',
      rgp.expectedReturnDate || '', rgp.vehicleNo || '', rgp.preparedBy || '', rgp.authorizedBy || '',
      rgp.remarks || '', entriesJson
    ]
  );
};

export const getRgpByNo = async (rgpNo) => {
  const [rows] = await pool.execute(
    'SELECT * FROM rgp WHERE rgpNo = ?',
    [rgpNo]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  let entries = [];
  if (r.entries) {
    try {
      entries = typeof r.entries === 'string' ? JSON.parse(r.entries) : r.entries;
    } catch (_) {
      entries = [];
    }
  }
  return { ...r, entries };
};

export const getAllRgps = async () => {
  const [rows] = await pool.execute('SELECT * FROM rgp ORDER BY id DESC');
  return rows.map(r => {
    let entries = [];
    if (r.entries) {
      try {
        entries = typeof r.entries === 'string' ? JSON.parse(r.entries) : r.entries;
      } catch (_) {
        entries = [];
      }
    }
    return { ...r, entries };
  });
};

let rgpDyeingIssueTableReady = false;
const ensureRgpDyeingIssueTable = async () => {
  if (rgpDyeingIssueTableReady) return;
  await pool.execute(`CREATE TABLE IF NOT EXISTS rgp_dyeing_issue (
    id          INT PRIMARY KEY AUTO_INCREMENT,
    slipId      VARCHAR(100) NOT NULL UNIQUE,
    rgpNo       VARCHAR(100) NOT NULL,
    lotNo       VARCHAR(255) DEFAULT '',
    itemName    VARCHAR(500) DEFAULT '',
    vendor      VARCHAR(255) DEFAULT '',
    receiverName VARCHAR(255) NOT NULL,
    department  VARCHAR(100) DEFAULT '',
    qty         DECIMAL(12, 2) NOT NULL DEFAULT 0,
    totalRgpQty DECIMAL(12, 2) DEFAULT 0,
    date        VARCHAR(100) NOT NULL,
    remarks     TEXT,
    issuedBy    VARCHAR(255) DEFAULT '',
    createdAt   TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);
  rgpDyeingIssueTableReady = true;
};

export const createRgpDyeingIssue = async (issue) => {
  await ensureRgpDyeingIssueTable();
  await pool.execute(
    `INSERT INTO rgp_dyeing_issue
      (slipId, rgpNo, lotNo, itemName, vendor, receiverName, department, qty, totalRgpQty, date, remarks, issuedBy)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
      rgpNo=VALUES(rgpNo), lotNo=VALUES(lotNo), itemName=VALUES(itemName), vendor=VALUES(vendor),
      receiverName=VALUES(receiverName), department=VALUES(department), qty=VALUES(qty),
      totalRgpQty=VALUES(totalRgpQty), date=VALUES(date), remarks=VALUES(remarks), issuedBy=VALUES(issuedBy)`,
    [
      issue.slipId, issue.rgpNo, issue.lotNo || '', issue.itemName || '', issue.vendor || '',
      issue.receiverName, issue.department || '', Number(issue.qty) || 0, Number(issue.totalRgpQty) || 0,
      issue.date, issue.remarks || '', issue.issuedBy || ''
    ]
  );
};

export const getAllRgpDyeingIssues = async () => {
  await ensureRgpDyeingIssueTable();
  const [rows] = await pool.execute('SELECT * FROM rgp_dyeing_issue ORDER BY id DESC');
  if (rows.length === 0) {
    // One-time migration from settings.rgp_dyeing_issue_logs if any exist
    try {
      const [[sRow]] = await pool.execute(
        "SELECT setting_value FROM settings WHERE setting_key = 'rgp_dyeing_issue_logs' LIMIT 1"
      );
      if (sRow?.setting_value) {
        const parsed = typeof sRow.setting_value === 'string' ? JSON.parse(sRow.setting_value) : sRow.setting_value;
        if (Array.isArray(parsed) && parsed.length > 0) {
          for (const item of [...parsed].reverse()) {
            if (item?.slipId && item?.rgpNo && item?.receiverName) {
              await createRgpDyeingIssue(item).catch(() => {});
            }
          }
          const [migrated] = await pool.execute('SELECT * FROM rgp_dyeing_issue ORDER BY id DESC');
          return migrated;
        }
      }
    } catch (_) {}
  }
  return rows;
};

export const ensureCuttingSchema = async () => {
  try {
    await pool.execute(`CREATE TABLE IF NOT EXISTS cutting_header (
      id INT AUTO_INCREMENT PRIMARY KEY,
      Lot_Number VARCHAR(255),
      StartRow INT,
      NumRows INT,
      HeaderCols INT,
      Fabric VARCHAR(255),
      Garment_Type VARCHAR(255),
      Style VARCHAR(255),
      Sizes VARCHAR(255),
      Shades TEXT,
      Saved_At VARCHAR(255),
      Date_of_Issue VARCHAR(255),
      Supervisor VARCHAR(255),
      Image_Url TEXT,
      Party_Name VARCHAR(255),
      Brand VARCHAR(255),
      Season VARCHAR(255),
      Direct_Stitching VARCHAR(255),
      Challan_History TEXT,
      Zip_Order_Date VARCHAR(255),
      Zip_Received_Date VARCHAR(255),
      WIP_Status TEXT,
      Completed_Status TEXT,
      MWK VARCHAR(255),
      JobOrder_Date VARCHAR(255),
      Manpower INT,
      Cutting_Qty INT,
      Stitching_Issue_Qty INT,
      Priority VARCHAR(255),
      Sticker VARCHAR(255),
      zip_payload LONGTEXT
    )`);

    await pool.execute(`CREATE TABLE IF NOT EXISTS cuttings_matrix (
      id INT AUTO_INCREMENT PRIMARY KEY,
      header_id INT,
      Lot_No VARCHAR(100),
      Color VARCHAR(100),
      Cutting_Table INT,
      M INT,
      L INT,
      XL INT,
      XXL INT,
      Total_Pcs INT
    )`);
  } catch (_) { }
};

export const getUndesignedCuttingLots = async () => {
  await ensureCuttingSchema();
  try {
    const [rows] = await pool.execute(`
      SELECT ch.* 
      FROM cutting_header ch
      WHERE ch.Lot_Number IS NOT NULL 
        AND TRIM(ch.Lot_Number) != ''
        AND NOT EXISTS (
          SELECT 1 FROM designs d 
          WHERE LOWER(TRIM(d.id)) = LOWER(TRIM(ch.Lot_Number))
             OR LOWER(TRIM(COALESCE(d.lotNo2, ''))) = LOWER(TRIM(ch.Lot_Number))
             OR LOWER(TRIM(COALESCE(d.name, ''))) = LOWER(TRIM(ch.Lot_Number))
        )
      ORDER BY ch.id DESC
    `);

    // Strict Cutoff: Only return lots on or after 1 June 2026
    const CUTOFF_DATE = new Date('2026-06-01T00:00:00.000Z');

    const parseTimestamp = (val) => {
      if (!val) return 0;
      const t = new Date(val).getTime();
      if (!isNaN(t) && t > 0) return t;
      const dmy = String(val).match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
      if (dmy) {
        const d = new Date(parseInt(dmy[3], 10), parseInt(dmy[2], 10) - 1, parseInt(dmy[1], 10)).getTime();
        if (!isNaN(d)) return d;
      }
      return 0;
    };

    const filtered = rows.filter(row => {
      const dateCandidates = [row.Saved_At, row.Date_of_Issue, row.JobOrder_Date, row.Zip_Order_Date];
      for (const raw of dateCandidates) {
        if (!raw || typeof raw !== 'string') continue;
        const str = raw.trim();
        if (!str) continue;
        const d = new Date(str);
        if (!isNaN(d.getTime()) && d.getFullYear() > 2000) {
          return d >= CUTOFF_DATE;
        }
        const dmyMatch = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
        if (dmyMatch) {
          const day = parseInt(dmyMatch[1], 10);
          const month = parseInt(dmyMatch[2], 10) - 1;
          const year = parseInt(dmyMatch[3], 10);
          const parsed = new Date(year, month, day);
          if (!isNaN(parsed.getTime())) return parsed >= CUTOFF_DATE;
        }
      }
      return true;
    });

    // Sort strictly by Saved_At timestamp DESC, falling back to Date_of_Issue and id
    filtered.sort((a, b) => {
      const tB = parseTimestamp(b.Saved_At) || parseTimestamp(b.Date_of_Issue) || (Number(b.id) || 0);
      const tA = parseTimestamp(a.Saved_At) || parseTimestamp(a.Date_of_Issue) || (Number(a.id) || 0);
      return (tB - tA) || (Number(b.id) - Number(a.id));
    });

    return filtered;
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') {
      await ensureCuttingSchema();
      return [];
    }
    throw err;
  }
};

// ── Material Inward Eligibility & Tolerance Checker ─────────────────────────

export const checkInwardEligibility = async ({ poNumber = '', materialName = '', supplier = '', invoiceNo = '', incomingQty = 0 }) => {
  let orderedQty = 0;
  let poFound = false;
  let poDetails = null;

  const cleanPo = (poNumber || '').trim();
  const cleanMat = (materialName || '').trim().toLowerCase();
  const cleanSup = (supplier || '').trim().toLowerCase();
  const cleanInv = (invoiceNo || '').trim().toLowerCase();

  // 1. Look up PO details if poNumber provided
  if (cleanPo) {
    const [poRows] = await pool.execute('SELECT * FROM purchase_orders WHERE LOWER(poNumber) = ?', [cleanPo.toLowerCase()]);
    if (poRows.length > 0) {
      poFound = true;
      poDetails = poRows[0];
      let items = [];
      if (Array.isArray(poDetails.items)) {
        items = poDetails.items;
      } else if (typeof poDetails.items === 'string') {
        try { items = JSON.parse(poDetails.items); } catch (_) { items = []; }
      }

      // Find matching item in PO
      for (const itm of items) {
        const itmName = (itm.name || itm.description || itm.item || '').toLowerCase().trim();
        const itmQty = parseFloat(itm.qty || itm.quantity || 0);
        if (!cleanMat || itmName.includes(cleanMat) || cleanMat.includes(itmName)) {
          orderedQty += itmQty;
        }
      }
      if (orderedQty === 0 && items.length > 0) {
        orderedQty = items.reduce((sum, itm) => sum + (parseFloat(itm.qty || itm.quantity || 0) || 0), 0);
      }
    }
  }

  // 2. Check already received quantity for this PO and material
  let receivedQty = 0;
  if (cleanPo) {
    const [recvRows] = await pool.execute(
      `SELECT SUM(pieces) as totalPieces FROM weight_capture WHERE LOWER(poNumber) = ?`,
      [cleanPo.toLowerCase()]
    );
    receivedQty = Number(recvRows[0]?.totalPieces) || 0;
  }

  const remainingQty = poFound ? Math.max(0, orderedQty - receivedQty) : null;

  // 3. Check for Duplicate Invoice / Bill No from same Supplier
  let isDuplicateInvoice = false;
  let duplicateRecords = [];
  if (cleanSup && cleanInv) {
    const [dupRows] = await pool.execute(
      `SELECT id, materialCode, materialName, poNumber, invoiceNo, supplier, pieces, capturedAt 
       FROM weight_capture 
       WHERE LOWER(supplier) = ? AND LOWER(invoiceNo) = ?`,
      [cleanSup, cleanInv]
    );
    if (dupRows.length > 0) {
      isDuplicateInvoice = true;
      duplicateRecords = dupRows;
    }
  }

  // 4. Check 3% Quantity Tolerance Rule
  let isExcess = false;
  let excessPercent = 0;
  const numIncoming = Number(incomingQty) || 0;

  if (poFound && orderedQty > 0 && remainingQty !== null) {
    // 3% excess rule: exceeds remaining required quantity by > 3%
    const toleranceLimit = remainingQty * 1.03;
    if (numIncoming > toleranceLimit) {
      isExcess = true;
      const diff = numIncoming - remainingQty;
      excessPercent = remainingQty > 0 ? parseFloat(((diff / remainingQty) * 100).toFixed(1)) : 100;
    }
  }

  const reasons = [];
  if (isDuplicateInvoice) {
    reasons.push(`Duplicate Bill No: Invoice "${invoiceNo}" from supplier "${supplier}" was already entered in database.`);
  }
  if (isExcess) {
    reasons.push(`Excess Quantity: Incoming ${numIncoming.toLocaleString()} pcs exceeds remaining needed ${remainingQty?.toLocaleString() || 0} pcs by ${excessPercent}% (> 3% tolerance).`);
  }

  const requiresApproval = isDuplicateInvoice || isExcess;

  return {
    poFound,
    orderedQty,
    receivedQty,
    remainingQty,
    isDuplicateInvoice,
    duplicateRecords,
    isExcess,
    requiresApproval,
    reasons
  };
};

function parseIssueTimestamp(dateStr) {
  if (!dateStr) return 0;
  const str = String(dateStr).trim();

  // Try direct parse first if ISO or standard date format
  const direct = Date.parse(str);
  if (!isNaN(direct) && (/T|Z/.test(str) || /[A-Za-z]{3}\s+\d/.test(str))) {
    return direct;
  }

  // Handle DD/MM/YYYY or DD-MM-YYYY or YYYY-MM-DD with optional time and AM/PM
  const match = str.match(/^(\d{1,4})[/-](\d{1,2})[/-](\d{1,4})(?:[,\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(?:\s*(am|pm))?)?/i);
  if (match) {
    let [, p1, p2, p3, hrStr, minStr, secStr, ampm] = match;
    let year, month, day;
    if (p1.length === 4) {
      // YYYY-MM-DD
      year = parseInt(p1, 10);
      month = parseInt(p2, 10);
      day = parseInt(p3, 10);
    } else {
      // DD/MM/YYYY or MM/DD/YYYY
      year = parseInt(p3, 10);
      let d = parseInt(p1, 10);
      let m = parseInt(p2, 10);
      day = d;
      month = m;
      if (m > 12 && d <= 12) {
        day = m;
        month = d;
      }
    }

    let hr = hrStr ? parseInt(hrStr, 10) : 0;
    const min = minStr ? parseInt(minStr, 10) : 0;
    const sec = secStr ? parseInt(secStr, 10) : 0;

    if (ampm) {
      const isPm = ampm.toLowerCase() === 'pm';
      if (isPm && hr < 12) hr += 12;
      if (!isPm && hr === 12) hr = 0;
    }

    const dt = new Date(year, month - 1, day, hr, min, sec);
    if (!isNaN(dt.getTime())) return dt.getTime();
  }

  const fallback = Date.parse(str);
  return isNaN(fallback) ? 0 : fallback;
}

export const getMaterialTraceability = async (query = '', itemCode = '', id = '') => {
  const q = String(query || '').trim().toLowerCase();
  const reqCode = String(itemCode || '').trim().toLowerCase();
  const reqId = String(id || '').trim().toLowerCase();

  // 1. Fetch materials safely (filter in SQL when explicit code/id is provided)
  let allMaterials = [];
  try {
    if (reqCode || reqId) {
      const c1 = reqCode || reqId;
      const c2 = reqId || reqCode;
      const [mRows] = await pool.execute(
        'SELECT * FROM materials WHERE LOWER(TRIM(id)) IN (?, ?) OR LOWER(TRIM(itemCode)) IN (?, ?) ORDER BY name ASC',
        [c1, c2, c1, c2]
      );
      allMaterials = mRows;
    }
    if (allMaterials.length === 0) {
      const [mRows] = await pool.execute('SELECT * FROM materials ORDER BY name ASC');
      allMaterials = mRows;
    }
  } catch (err) {
    console.error('Error fetching materials in getMaterialTraceability:', err.message);
  }

  // 2. Fetch weight_captures safely (exclude heavy imageUrl blobs from traceability ledger)
  let allCaptures = [];
  try {
    const [cRows] = await pool.execute(
      `SELECT id, materialCode, itemCode, materialName, brand, rate, unit, category, supplier,
              lotNo, poNumber, invoiceNo, storeLocation, storeIncharge,
              grossWeightKg, tareWeightKg, netWeightKg, weightPerPieceG, sampleQty, sampleWeightKg,
              pieces, packets, barcodeId, status, approvalStatus, entryMode, remarks, capturedAt
       FROM weight_capture ORDER BY id DESC`
    );
    allCaptures = cRows;
  } catch (_) { }

  // 3. Fetch issue_logs, extra_material_issues, bone_issue, and elastic_issue
  let issueLogs = [];
  try {
    const [iRows] = await pool.execute('SELECT * FROM issue_logs ORDER BY id DESC');
    issueLogs = iRows;
  } catch (_) { }

  let extraIssues = [];
  try {
    const [eRows] = await pool.execute('SELECT * FROM extra_material_issues ORDER BY id DESC');
    extraIssues = eRows;
  } catch (_) { }

  let boneIssues = [];
  try {
    const [bRows] = await pool.execute('SELECT * FROM bone_issue ORDER BY id DESC');
    boneIssues = bRows;
  } catch (_) { }

  let elasticIssues = [];
  try {
    const [elRows] = await pool.execute('SELECT * FROM elastic_issue ORDER BY id DESC');
    elasticIssues = elRows;
  } catch (_) { }

  // 4. Fetch material_transfers
  let transfers = [];
  try {
    const [tRows] = await pool.execute('SELECT * FROM material_transfers ORDER BY id DESC');
    transfers = tRows;
  } catch (_) { }

  // 5. Fetch scanner_logs
  let scanLogs = [];
  try {
    const [sRows] = await pool.execute('SELECT * FROM scanner_logs ORDER BY id DESC');
    scanLogs = sRows;
  } catch (_) { }

  // 6. Fetch cutting_header for Lot metadata
  let cuttingLots = {};
  try {
    const [cRows] = await pool.execute('SELECT Lot_Number, Fabric, Garment_Type, Style, Party_Name, Supervisor FROM cutting_header');
    cRows.forEach(c => {
      cuttingLots[String(c.Lot_Number).trim()] = c;
    });
  } catch (_) { }

  // 7. Fetch item_codes to bridge modern ST Item Codes with legacy MT / M codes
  let itemCodeRows = [];
  try {
    const [ic] = await pool.execute('SELECT item_code, mt_code, item_name, brand FROM item_codes');
    itemCodeRows = ic;
  } catch (_) { }

  // Filter materials matching query / itemCode / id
  const targetClean = (reqCode || reqId || q).trim().toLowerCase();
  const targetNum = targetClean.replace(/\D/g, '');

  let matchedMaterials = allMaterials.filter(m => {
    const mId = String(m.id || '').trim().toLowerCase();
    const mName = String(m.name || '').trim().toLowerCase();
    const mCat = String(m.category || '').trim().toLowerCase();
    const mCol = String(m.color || '').trim().toLowerCase();
    const mLoc = String(m.location || '').trim().toLowerCase();
    const mCode = String(m.itemCode || m.item_code || m.code || '').trim().toLowerCase();
    const mNum = mId.replace(/\D/g, '');

    // Match by explicit Item Code
    if (reqCode && (mCode === reqCode || mId === reqCode)) return true;
    if (reqId && (mId === reqId || mCode === reqId)) return true;

    // Match by query as Item Code or ID
    if (q) {
      if (mCode === q || mId === q) return true;
      if (mCode.includes(q) || mId.includes(q)) return true;
      if (targetNum && targetNum.length >= 3 && (mNum === targetNum || mCode.includes(targetNum))) return true;
      return mName.includes(q) || mCat.includes(q) || mCol.includes(q) || mLoc.includes(q);
    }

    return true;
  });

  // If strict filter yielded nothing, try flexible name match
  if (matchedMaterials.length === 0 && q) {
    const cleanQ = q.replace(/polybeg/g, 'polybag').replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
    matchedMaterials = allMaterials.filter(m => {
      const mNameClean = String(m.name || '').toLowerCase().replace(/polybeg/g, 'polybag').replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
      return mNameClean.includes(cleanQ) || cleanQ.includes(mNameClean);
    });
  }

  // Synthesize fallback if still empty so modal never crashes
  if (matchedMaterials.length === 0 && (q || reqId || reqCode)) {
    matchedMaterials = [{
      id: reqId || reqCode || q.toUpperCase(),
      name: q || reqId || reqCode,
      category: 'Accessory',
      stock: 0,
      unit: 'Pcs',
      location: 'Main Store',
      itemCode: reqCode || (q.toUpperCase().startsWith('ST') ? q.toUpperCase() : '') || reqId || q.toUpperCase()
    }];
  }

  // Build complete trace for each matched material
  const traceabilityRecords = matchedMaterials.map(m => {
    const matCode = String(m.itemCode || m.item_code || m.code || '').trim().toLowerCase();
    const matId = String(m.id || '').trim().toLowerCase();
    const matName = String(m.name || '').trim().toLowerCase();

    // The official Item Code (prefer ST code)
    const effectiveItemCode = (matCode && matCode !== 'n/a' && matCode !== '') ? matCode : (matId.startsWith('st') ? matId : '');

    // Collect all legacy MT and M IDs associated with this Item Code
    const legacyAliases = new Set();
    if (matId && matId !== 'n/a') {
      legacyAliases.add(matId);
      if (matId.startsWith('mt')) legacyAliases.add(matId.replace(/^mt/, 'm'));
      if (matId.startsWith('m') && !matId.startsWith('mt')) legacyAliases.add(matId.replace(/^m/, 'mt'));
    }

    // Look for mappings in item_codes table
    itemCodeRows.forEach(ic => {
      const icCode = String(ic.item_code || '').trim().toLowerCase();
      const icMt = String(ic.mt_code || '').trim().toLowerCase();
      if (effectiveItemCode && icCode === effectiveItemCode) {
        if (icMt) {
          legacyAliases.add(icMt);
          if (icMt.startsWith('mt')) legacyAliases.add(icMt.replace(/^mt/, 'm'));
          if (icMt.startsWith('m') && !icMt.startsWith('mt')) legacyAliases.add(icMt.replace(/^m/, 'mt'));
        }
      }
      if (matId && (icMt === matId || icCode === matId)) {
        if (icMt) {
          legacyAliases.add(icMt);
          if (icMt.startsWith('mt')) legacyAliases.add(icMt.replace(/^mt/, 'm'));
        }
        if (icCode) legacyAliases.add(icCode);
      }
    });

    // Also collect all material IDs in allMaterials that share the same itemCode
    if (effectiveItemCode) {
      allMaterials.forEach(otherM => {
        const otherCode = String(otherM.itemCode || otherM.item_code || otherM.code || '').trim().toLowerCase();
        if (otherCode === effectiveItemCode) {
          if (otherM.id) {
            const oId = String(otherM.id).trim().toLowerCase();
            legacyAliases.add(oId);
            if (oId.startsWith('mt')) legacyAliases.add(oId.replace(/^mt/, 'm'));
            if (oId.startsWith('m') && !oId.startsWith('mt')) legacyAliases.add(oId.replace(/^m/, 'mt'));
          }
        }
      });
    }

    // Number extraction for numeric code matching (e.g. '1325' for MT1325 / M1325)
    const legacyNums = new Set();
    legacyAliases.forEach(a => {
      const n = a.replace(/\D/g, '');
      if (n.length >= 3) legacyNums.add(n);
    });

    // Normalizer helper for names (e.g. polybeg -> polybag, remove punctuation)
    const norm = (s) => String(s || '').toLowerCase()
      .replace(/polybeg/g, 'polybag')
      .replace(/[\/\*x\-_]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const normMatName = norm(matName);

    const isMatch = (candId, candName, candCode) => {
      const cId = String(candId || '').trim().toLowerCase();
      const cName = String(candName || '').trim().toLowerCase();
      const cCode = String(candCode || '').trim().toLowerCase();

      // 1. Direct Item Code Match (Exact match)
      if (effectiveItemCode) {
        const eCode = effectiveItemCode.toLowerCase();
        if (cCode === eCode || cId === eCode) return true;
      }

      // 2. Legacy MT / M Code Match (Exact match against aliases)
      if (cId && legacyAliases.has(cId)) return true;
      if (cCode && legacyAliases.has(cCode)) return true;

      // 3. Exact Material Name Match (Normalized case-insensitive equality)
      const normCName = norm(cName);
      if (normMatName && normCName && normMatName === normCName) return true;
      if (matName && cName && matName.trim().toLowerCase() === cName.trim().toLowerCase()) return true;

      return false;
    };

    // Related captures (Inward entries)
    const relatedCaptures = allCaptures.filter(c => {
      const cCode = String(c.materialCode || '').trim().toLowerCase();
      const cName = String(c.materialName || '').trim().toLowerCase();
      const cBarcode = String(c.barcodeId || '').trim().toLowerCase();
      const cItemCode = String(c.itemCode || '').trim().toLowerCase();
      return isMatch(cCode, cName, cItemCode) ||
        (cBarcode && (cBarcode.includes(matId) || (effectiveItemCode && cBarcode.includes(effectiveItemCode))));
    });

    const relatedIssues = [];

    // 1. From issue_logs (BOM and Without BOM floor issues)
    issueLogs.forEach(log => {
      let matItems = [];
      try {
        matItems = typeof log.materials === 'string' ? JSON.parse(log.materials) : (log.materials || []);
      } catch (_) {
        matItems = [];
      }

      const matchingItems = matItems.filter(it =>
        isMatch(it.materialId, it.name || it.materialName, it.itemCode || it.code || it.materialCode, it.bomItemName || it.bom_item_name)
      );

      matchingItems.forEach(it => {
        const lotInfo = cuttingLots[String(log.lotId).trim()] || {};
        const dateStr = log.date || 'N/A';
        const timestamp = parseIssueTimestamp(dateStr);
        relatedIssues.push({
          issueId: log.id,
          lotId: log.lotId || 'Floor Issue',
          isReissue: Boolean(log.isReissue),
          isReturn: Boolean(log.isReturn),
          qtyIssued: Number(it.qty || it.totalRequired || 0) || 0,
          unit: it.unit || m.unit || 'pcs',
          bomItemName: it.bomItemName || log.category || 'Accessory',
          personName: log.personName || 'Store Staff',
          receiverName: log.receiverName || '',
          receiverDept: log.receiverDept || '',
          date: dateStr,
          timestamp,
          fabric: lotInfo.Fabric || 'Standard',
          garmentType: lotInfo.Garment_Type || log.category || 'Garment',
          style: lotInfo.Style || 'Standard',
          supervisor: lotInfo.Supervisor || log.receiverName || log.personName || 'Production Supervisor',
          issueType: log.category || (log.id && String(log.id).startsWith('WO-') ? 'Without BOM Issue' : 'Material Issue'),
          remarks: log.remarks || ''
        });
      });
    });

    // 2. From extra_material_issues (Extra Issue Requisitions)
    extraIssues.forEach(emi => {
      let matched = isMatch(emi.material_id, emi.material_name, emi.material_id, emi.bom_item_name);
      let extraQty = Number(emi.extra_qty || 0);

      if (!matched && emi.items_payload) {
        try {
          const payloadItems = typeof emi.items_payload === 'string' ? JSON.parse(emi.items_payload) : emi.items_payload;
          if (Array.isArray(payloadItems)) {
            const pi = payloadItems.find(p => isMatch(p.materialId, p.materialName, p.itemCode || p.materialCode, p.bomItemName || p.bom_item_name));
            if (pi) {
              matched = true;
              extraQty = Number(pi.totalRequired || pi.extraQty || extraQty);
            }
          }
        } catch (_) { }
      }

      if (matched && extraQty > 0) {
        const lotInfo = cuttingLots[String(emi.lot_id).trim()] || {};
        const dateStr = emi.issue_date || (emi.created_at ? new Date(emi.created_at).toLocaleString('en-IN') : 'N/A');
        const timestamp = parseIssueTimestamp(dateStr) || (emi.created_at ? new Date(emi.created_at).getTime() : 0);
        relatedIssues.push({
          issueId: emi.voucher_id || `EMI-${emi.id}`,
          lotId: emi.lot_id || 'Floor Issue',
          isReissue: true,
          isReturn: false,
          qtyIssued: extraQty,
          unit: emi.unit || m.unit || 'pcs',
          bomItemName: emi.bom_item_name || 'Extra Material',
          personName: emi.issuer_name || 'Store Staff',
          receiverName: emi.receiver_name || '',
          receiverDept: emi.receiver_dept || '',
          date: dateStr,
          timestamp,
          fabric: lotInfo.Fabric || emi.style || 'Standard',
          garmentType: lotInfo.Garment_Type || emi.category || 'Garment',
          style: emi.style || lotInfo.Style || 'Standard',
          supervisor: lotInfo.Supervisor || emi.receiver_name || 'Production Supervisor',
          issueType: 'Extra Material Issue',
          remarks: emi.reason ? `${emi.reason}${emi.remarks ? ` - ${emi.remarks}` : ''}` : (emi.remarks || '')
        });
      }
    });

    // 3. From bone_issue (Bone / Piping issues)
    boneIssues.forEach(bi => {
      let biItems = [];
      try {
        const payload = typeof bi.payload === 'string' ? JSON.parse(bi.payload) : (bi.payload || {});
        biItems = payload.deductedItems || [];
      } catch (_) { }

      const matchingBi = biItems.filter(it => isMatch(it.materialId || bi.material_code, it.materialName || it.name || bi.material_name, it.materialId || bi.material_code, it.bomItemName || 'Bone / Piping'));
      matchingBi.forEach(it => {
        const dateStr = bi.issue_date ? String(bi.issue_date) : (bi.created_at ? new Date(bi.created_at).toLocaleDateString() : 'N/A');
        const timestamp = parseIssueTimestamp(dateStr) || (bi.created_at ? new Date(bi.created_at).getTime() : 0);
        relatedIssues.push({
          issueId: bi.slip_no || `BONE-${bi.id}`,
          lotId: bi.lot_no || 'Floor Issue',
          isReissue: false,
          isReturn: false,
          qtyIssued: Number(it.totalRequired || bi.quantity || bi.rolls || 1),
          unit: it.unit || 'Roll',
          bomItemName: 'Bone / Piping',
          personName: bi.issuer_name || 'Store Staff',
          receiverName: bi.receiver_name || '',
          receiverDept: 'Stitching Floor',
          date: dateStr,
          timestamp,
          fabric: bi.fabric || 'Standard',
          garmentType: bi.garment_type || 'Lower / Tracksuit',
          style: bi.style || 'Standard',
          supervisor: bi.receiver_name || 'Supervisor',
          issueType: 'Bone Issue',
          remarks: bi.remarks || ''
        });
      });
    });

    // 4. From elastic_issue (Elastic & Tape issues)
    elasticIssues.forEach(eli => {
      let matched = isMatch(eli.selectedOtherMaterialId, eli.otherMaterialName, eli.otherItemCode);
      let eliQty = Number(eli.total_elastic_mtr || eli.total_tape_mtr || eli.quantity || eli.rolls || 0);
      let itemName = eli.otherMaterialName || (eli.total_tape_mtr > 0 ? 'Tape Issue' : 'Elastic Issue');
      let itemUnit = eli.otherUnit || (eli.total_tape_mtr > 0 || eli.total_elastic_mtr > 0 ? 'Meters' : (eli.rolls ? 'Rolls' : (m.unit || 'pcs')));

      if (!matched && eli.payload) {
        try {
          const p = typeof eli.payload === 'string' ? JSON.parse(eli.payload) : eli.payload;
          const items = Array.isArray(p.otherItems) ? p.otherItems : (Array.isArray(p.items) ? p.items : (Array.isArray(p.deductedItems) ? p.deductedItems : []));
          const found = items.find(it => isMatch(it.materialId || it.id, it.materialName || it.name, it.itemCode || it.otherItemCode || it.code));
          if (found) {
            matched = true;
            eliQty = Number(found.totalRequired || found.qty || found.totalMtr || eliQty);
            if (found.name || found.materialName) itemName = found.name || found.materialName;
            if (found.unit) itemUnit = found.unit;
          }
        } catch (_) { }
      }

      if (matched && eliQty > 0) {
        const lotInfo = cuttingLots[String(eli.lot_no).trim()] || {};
        const dateStr = eli.issue_date ? String(eli.issue_date) : (eli.created_at ? new Date(eli.created_at).toLocaleString('en-GB') : 'N/A');
        const timestamp = parseIssueTimestamp(dateStr) || (eli.created_at ? new Date(eli.created_at).getTime() : 0);
        relatedIssues.push({
          issueId: eli.slip_no || `EL-${eli.id}`,
          lotId: eli.lot_no || 'Floor Issue',
          isReissue: false,
          isReturn: false,
          qtyIssued: eliQty,
          unit: itemUnit,
          bomItemName: itemName,
          personName: eli.issuer_name || 'Store Staff',
          receiverName: eli.receiver_name || '',
          receiverDept: 'Stitching Floor',
          date: dateStr,
          timestamp,
          fabric: eli.fabric || lotInfo.Fabric || 'Standard',
          garmentType: eli.garment_type || lotInfo.Garment_Type || 'Garment',
          style: eli.style || lotInfo.Style || 'Standard',
          supervisor: eli.supervisor_name || lotInfo.Supervisor || eli.receiver_name || 'Supervisor',
          issueType: eli.total_tape_mtr > 0 ? 'Tape Issue' : 'Elastic Issue',
          remarks: eli.remarks || ''
        });
      }
    });

    // Sort strictly LATEST FIRST: newest date/timestamp on top
    relatedIssues.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    // Related transfers
    const relatedTransfers = transfers.filter(t => {
      const tCode = String(t.materialCode || t.materialId || '').trim().toLowerCase();
      const tItemCode = String(t.itemCode || '').trim().toLowerCase();
      const tName = String(t.materialName || '').trim().toLowerCase();
      return isMatch(tCode, tName, tItemCode) || isMatch(tItemCode, tName, tCode) ||
        tCode === matId.toLowerCase() || tName.includes(matName) || matName.includes(tName);
    });

    // Related scanner logs
    const relatedScans = scanLogs.filter(s => {
      const sBar = String(s.barcode || '').trim().toLowerCase();
      return sBar.includes(matId.toLowerCase()) || relatedCaptures.some(c => String(c.barcodeId || '').toLowerCase() === sBar);
    });

    // Totals
    const totalInwardPieces = relatedCaptures
      .filter(c => c.approvalStatus === 'Approved' || !c.approvalStatus)
      .reduce((sum, c) => sum + (Number(c.pieces) || 0), 0);
    const totalInwardPackets = relatedCaptures
      .filter(c => c.approvalStatus === 'Approved' || !c.approvalStatus)
      .reduce((sum, c) => sum + (Number(c.packets) || 1), 0);
    const totalIssuedPieces = relatedIssues
      .filter(i => !i.isReturn)
      .reduce((sum, i) => sum + i.qtyIssued, 0);
    const totalReturnedPieces = relatedIssues
      .filter(i => i.isReturn)
      .reduce((sum, i) => sum + i.qtyIssued, 0);

    // Compute Packet-Level Breakdown with Barcodes
    const totalPackets = Math.max(1, Number(m.packets) || totalInwardPackets || 1);
    const primaryBarcodeBase = matId;
    const packetList = [];
    const pcsPerPkt = totalPackets > 0 ? Math.round((Number(m.stock) || 0) / totalPackets) : (Number(m.stock) || 0);

    for (let pIdx = 1; pIdx <= totalPackets; pIdx++) {
      const packetBarcode = matId;
      packetList.push({
        packetNo: pIdx,
        totalPackets,
        barcode: packetBarcode,
        location: m.location || 'Main Store',
        pieces: pcsPerPkt,
        status: (Number(m.stock) || 0) > 0 ? 'In Stock' : 'Consumed'
      });
    }

    return {
      material: m,
      totalInwardPieces,
      totalInwardPackets,
      totalIssuedPieces,
      totalReturnedPieces,
      currentStock: Number(m.stock) || 0,
      packetsCount: totalPackets,
      primaryBarcode: primaryBarcodeBase,
      captures: relatedCaptures,
      issues: relatedIssues,
      transfers: relatedTransfers,
      scans: relatedScans,
      packets: packetList
    };
  });

  return traceabilityRecords;
};

// ── Extra Material Issues Operations ──────────────────────────────────────────

export const createExtraMaterialIssue = async (data, dbConn = pool) => {
  const voucherId = data.voucherId || data.voucher_id || `EMI-${Date.now().toString().slice(-6)}`;
  const lotId = String(data.lotId || data.lot_id || '').trim();
  const style = data.style || '';
  const brand = data.brand || '';
  const category = data.category || '';
  const season = data.season || '';
  const pieces = Number(data.pieces || data.volume || 0);
  const issuerName = data.personName || data.issuer_name || data.issuerName || '';
  const receiverName = data.receiverName || data.receiver_name || '';
  const receiverDept = data.receiverDept || data.receiver_dept || '';
  const issueDate = data.issueDate || data.issue_date || data.date || (new Date().toLocaleDateString('en-GB') + ' ' + new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
  const status = data.status || 'Issued';
  const approvedBy = data.approvedBy || data.approved_by || '';
  const approvedAt = data.approvedAt || data.approved_at || '';
  const rejectionReason = data.rejectionReason || data.rejection_reason || '';

  const items = Array.isArray(data.items) ? data.items : [data];
  const itemsJson = JSON.stringify(items);
  const insertedIds = [];

  for (const it of items) {
    const materialId = it.materialId || it.material_id || '';
    const materialName = it.materialName || it.material_name || it.name || '';
    const bomItemName = it.bomItemName || it.bom_item_name || '';
    const bomItemDetail = it.bomItemDetail || it.bom_item_detail || '';
    const unit = it.unit || 'Pcs';
    const baseQty = Number(it.baseQty || it.base_qty || it.previouslyIssued || it.previouslyIssuedQty || 0);
    const extraQty = Number(it.totalRequired || it.extraQty || it.extra_qty || it.quantity || it.qty || 0);
    const extraPercentage = Number(it.issuePercentage || it.percentage || it.extraPercentage || it.extra_percentage || 0);
    const maxAllowedQty = Number(it.maxAllowedQty || it.max_allowed_qty || (baseQty * 0.01) || 0);
    const excessQty = Number(it.excessQty || it.excess_qty || Math.max(0, extraQty - maxAllowedQty) || 0);
    const reason = it.reason || it.extraReason || it.extra_reason || 'Cutting Wastage / Excess Loss';
    const remarks = it.remarks || it.extraRemarks || it.extra_remarks || '';
    const exceedsLimit = (it.exceedsLimit || it.exceeds_limit || extraPercentage > 1.0) ? 1 : 0;

    const [res] = await dbConn.execute(
      `INSERT INTO extra_material_issues (
        voucher_id, lot_id, style, brand, category, season, pieces,
        issuer_name, receiver_name, receiver_dept,
        material_id, material_name, bom_item_name, bom_item_detail, unit,
        base_qty, extra_qty, extra_percentage, max_allowed_qty, excess_qty,
        reason, remarks, status, is_reissue, exceeds_limit,
        approved_by, approved_at, rejection_reason, issue_date, items_payload
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        voucherId, lotId, style, brand, category, season, pieces,
        issuerName, receiverName, receiverDept,
        materialId, materialName, bomItemName, bomItemDetail, unit,
        baseQty, extraQty, extraPercentage, maxAllowedQty, excessQty,
        reason, remarks, status, 1, exceedsLimit,
        approvedBy, approvedAt, rejectionReason, issueDate, itemsJson
      ]
    );
    insertedIds.push(res.insertId);
  }

  return { voucherId, insertedCount: insertedIds.length, insertedIds };
};

export const getAllExtraMaterialIssues = async (lotId = null) => {
  let query = 'SELECT * FROM extra_material_issues';
  const params = [];

  if (lotId) {
    query += ' WHERE LOWER(lot_id) = LOWER(?)';
    params.push(String(lotId).trim());
  }

  query += ' ORDER BY id DESC';
  const [rows] = await pool.execute(query, params);

  return rows.map(r => {
    let parsedPayload = [];
    try {
      parsedPayload = r.items_payload ? JSON.parse(r.items_payload) : [];
    } catch (_) {
      parsedPayload = [];
    }
    return {
      ...r,
      items: parsedPayload
    };
  });
};

export const deleteExtraMaterialIssue = async (id) => {
  await pool.execute('DELETE FROM extra_material_issues WHERE id = ?', [id]);
  return true;
};

// ── Bone Issue Operations (Dedicated Table) ──────────────────────────────────

export const createBoneIssue = async (data, dbConn = pool) => {
  const slipNo = (data.slipNo || data.slip_no || '').trim();
  const lotNo = String(data.lotNo || data.lot_no || (slipNo.toLowerCase().includes('-w/o-') || data.isWithoutLot ? 'W/O LOT' : '')).trim();
  const rolls = Math.max(1, parseInt(data.rolls, 10) || 1);
  const issuerName = (data.issuerName || data.issuer_name || '').trim();
  const receiverName = (data.receiverName || data.receiver_name || '').trim();
  const issueDate = data.issueDate || data.issue_date || data.date || new Date().toISOString().split('T')[0];
  const style = data.style || '';
  const brand = data.brand || '';
  const garmentType = data.garmentType || data.garment_type || '';
  const fabric = data.fabric || '';
  const quantity = parseInt(data.quantity || 0, 10) || 0;
  const shade = data.shade || '';
  const size = data.size || '';
  const remarks = data.remarks || '';
  const payload = typeof data.payload === 'string' ? data.payload : JSON.stringify(data);

  if (!slipNo || !lotNo) {
    throw new Error('slipNo and lotNo are required for Bone Issue.');
  }

  const [result] = await dbConn.execute(
    `INSERT INTO bone_issue (
      slip_no, lot_no, rolls, issuer_name, receiver_name, issue_date,
      style, brand, garment_type, fabric, quantity, shade, size, remarks, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      lot_no = VALUES(lot_no),
      rolls = VALUES(rolls),
      issuer_name = VALUES(issuer_name),
      receiver_name = VALUES(receiver_name),
      issue_date = VALUES(issue_date),
      style = VALUES(style),
      brand = VALUES(brand),
      garment_type = VALUES(garment_type),
      fabric = VALUES(fabric),
      quantity = VALUES(quantity),
      shade = VALUES(shade),
      size = VALUES(size),
      remarks = VALUES(remarks),
      payload = VALUES(payload)`,
    [
      slipNo, lotNo, rolls, issuerName, receiverName, issueDate,
      style, brand, garmentType, fabric, quantity, shade, size, remarks, payload
    ]
  );

  return {
    id: result.insertId,
    slipNo,
    lotNo,
    rolls,
    issuerName,
    receiverName,
    issueDate,
    style,
    brand,
    garmentType,
    fabric,
    quantity,
    shade,
    size,
    remarks
  };
};

export const getAllBoneIssues = async (lotNo = null) => {
  let query = 'SELECT * FROM bone_issue';
  const params = [];

  if (lotNo) {
    query += ' WHERE LOWER(lot_no) = LOWER(?)';
    params.push(String(lotNo).trim());
  }

  query += ' ORDER BY id DESC';
  const [rows] = await pool.execute(query, params);

  return rows.map(r => ({
    id: r.id,
    slipNo: r.slip_no,
    slip_no: r.slip_no,
    lotNo: r.lot_no,
    lot_no: r.lot_no,
    rolls: r.rolls,
    issuerName: r.issuer_name,
    issuer_name: r.issuer_name,
    receiverName: r.receiver_name,
    receiver_name: r.receiver_name,
    issueDate: r.issue_date,
    issue_date: r.issue_date,
    date: r.issue_date,
    style: r.style,
    brand: r.brand,
    garmentType: r.garment_type,
    garment_type: r.garment_type,
    fabric: r.fabric,
    quantity: r.quantity,
    shade: r.shade,
    size: r.size,
    remarks: r.remarks,
    payload: r.payload,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  }));
};

export const deleteBoneIssue = async (idOrSlipNo) => {
  const isNumeric = !isNaN(Number(idOrSlipNo));
  if (isNumeric) {
    await pool.execute('DELETE FROM bone_issue WHERE id = ? OR slip_no = ?', [Number(idOrSlipNo), String(idOrSlipNo)]);
  } else {
    await pool.execute('DELETE FROM bone_issue WHERE slip_no = ?', [String(idOrSlipNo)]);
  }
  return true;
};

// ── Elastic Issue DB Operations ─────────────────────────────────────────────
let elasticColumnsEnsured = false;

export const ensureElasticIssueColumns = async (force = false) => {
  if (elasticColumnsEnsured && !force) return;
  const cols = [
    "unit_type VARCHAR(50) DEFAULT 'inch'",
    'elastic_size_input DECIMAL(10,4) DEFAULT 0',
    'elastic_per_pc_mtr DECIMAL(10,4) DEFAULT 0',
    'total_elastic_mtr DECIMAL(12,4) DEFAULT 0',
    'tape_per_pc_mtr DECIMAL(10,4) DEFAULT 0',
    'total_tape_mtr DECIMAL(12,4) DEFAULT 0',
    "supervisor_name VARCHAR(255) DEFAULT ''",
    "multiplier VARCHAR(100) DEFAULT ''",
    "multiplier_op VARCHAR(50) DEFAULT 'multiply'",
    'other_items LONGTEXT'
  ];
  for (const def of cols) {
    try {
      await pool.execute(`ALTER TABLE elastic_issue ADD COLUMN ${def}`);
    } catch (err) {
      if (err?.code === 'ER_DUP_FIELDNAME' || err?.errno === 1060) {
        continue;
      }
      elasticColumnsEnsured = false;
      throw err;
    }
  }
  elasticColumnsEnsured = true;
};

export const createElasticIssue = async (data, dbConn = pool) => {
  if (dbConn === pool) {
    await ensureElasticIssueColumns();
  }
  const slipNo = String(data.slipNo || data.slip_no || '').trim();
  const lotNo = String(data.lotNo || data.lot_no || (slipNo.toLowerCase().includes('-w/o-') || data.isWithoutLot ? 'W/O LOT' : '')).trim();
  const rolls = parseInt(data.rolls || 1, 10);
  const issuerName = data.issuerName || data.issuer_name || '';
  const receiverName = data.receiverName || data.receiver_name || '';
  const supervisorName = data.supervisorName || data.supervisor_name || data.supervisor || '';
  const issueDate = data.issueDate || data.issue_date || data.date || new Date().toISOString().split('T')[0];
  const style = data.style || '';
  const brand = data.brand || '';
  const garmentType = data.garmentType || data.garment_type || '';
  const fabric = data.fabric || '';
  const quantity = parseInt(data.quantity || 0, 10);
  const shade = data.shade || '';
  const size = data.size || '';
  const elasticWidth = data.elasticWidth || data.elastic_width || data.width || '';
  const unitType = String(data.unitType || data.unit_type || data.unit || 'inch').toLowerCase().includes('cm') ? 'cm' : 'inch';
  const elasticSizeInput = parseFloat(data.elasticSizeInput ?? data.elastic_size_input ?? data.sizeInput ?? 0) || 0;
  const tapeSizeInput = parseFloat(data.tapeSizeInput ?? data.tape_size_input ?? data.tapeSize ?? 0) || 0;

  // Multiplier / Divide support for Other Accessories & Trims
  const multiplier = data.multiplier !== undefined && data.multiplier !== null ? String(data.multiplier).trim() : '';
  const multiplierOp = data.multiplierOp || data.multiplier_op || 'multiply';
  const otherItems = Array.isArray(data.otherItems)
    ? JSON.stringify(data.otherItems)
    : (typeof data.other_items === 'string' ? data.other_items : (Array.isArray(data.other_items) ? JSON.stringify(data.other_items) : (typeof data.otherItems === 'string' ? data.otherItems : '[]')));

  // Backend Formula:
  // Inches: E1 * 0.0254
  // CMs: E2 / 100
  let elasticPerPcMtr = parseFloat(data.elasticPerPcMtr ?? data.elastic_per_pc_mtr ?? 0) || 0;
  if (!elasticPerPcMtr && elasticSizeInput > 0) {
    elasticPerPcMtr = unitType === 'cm' ? parseFloat((elasticSizeInput / 100).toFixed(4)) : parseFloat((elasticSizeInput * 0.0254).toFixed(4));
  }

  let tapePerPcMtr = parseFloat(data.tapePerPcMtr ?? data.tape_per_pc_mtr ?? 0) || 0;
  if (!tapePerPcMtr && tapeSizeInput > 0) {
    tapePerPcMtr = unitType === 'cm' ? parseFloat((tapeSizeInput / 100).toFixed(4)) : parseFloat((tapeSizeInput * 0.0254).toFixed(4));
  }

  const totalElasticMtr = parseFloat((quantity * elasticPerPcMtr).toFixed(4));
  const totalTapeMtr = parseFloat((quantity * tapePerPcMtr).toFixed(4));

  const remarks = data.remarks || '';
  const payload = typeof data.payload === 'string' ? data.payload : JSON.stringify({
    ...data,
    unitType,
    elasticSizeInput,
    elasticPerPcMtr,
    totalElasticMtr,
    tapePerPcMtr,
    totalTapeMtr,
    supervisorName,
    multiplier,
    multiplierOp
  });

  if (!slipNo || !lotNo) {
    throw new Error('slipNo and lotNo are required for Elastic Issue.');
  }

  const [result] = await dbConn.execute(
    `INSERT INTO elastic_issue (
      slip_no, lot_no, rolls, issuer_name, receiver_name, supervisor_name, issue_date,
      style, brand, garment_type, fabric, quantity, shade, size, elastic_width,
      unit_type, elastic_size_input, elastic_per_pc_mtr, total_elastic_mtr, tape_per_pc_mtr, total_tape_mtr,
      remarks, multiplier, multiplier_op, other_items, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      lot_no = VALUES(lot_no),
      rolls = VALUES(rolls),
      issuer_name = VALUES(issuer_name),
      receiver_name = VALUES(receiver_name),
      supervisor_name = VALUES(supervisor_name),
      issue_date = VALUES(issue_date),
      style = VALUES(style),
      brand = VALUES(brand),
      garment_type = VALUES(garment_type),
      fabric = VALUES(fabric),
      quantity = VALUES(quantity),
      shade = VALUES(shade),
      size = VALUES(size),
      elastic_width = VALUES(elastic_width),
      unit_type = VALUES(unit_type),
      elastic_size_input = VALUES(elastic_size_input),
      elastic_per_pc_mtr = VALUES(elastic_per_pc_mtr),
      total_elastic_mtr = VALUES(total_elastic_mtr),
      tape_per_pc_mtr = VALUES(tape_per_pc_mtr),
      total_tape_mtr = VALUES(total_tape_mtr),
      remarks = VALUES(remarks),
      multiplier = VALUES(multiplier),
      multiplier_op = VALUES(multiplier_op),
      other_items = VALUES(other_items),
      payload = VALUES(payload)`,
    [
      slipNo, lotNo, rolls, issuerName, receiverName, supervisorName, issueDate,
      style, brand, garmentType, fabric, quantity, shade, size, elasticWidth,
      unitType, elasticSizeInput, elasticPerPcMtr, totalElasticMtr, tapePerPcMtr, totalTapeMtr,
      remarks, multiplier, multiplierOp, otherItems, payload
    ]
  );

  return {
    id: result.insertId,
    slipNo,
    lotNo,
    rolls,
    issuerName,
    receiverName,
    supervisorName,
    issueDate,
    style,
    brand,
    garmentType,
    fabric,
    quantity,
    shade,
    size,
    elasticWidth,
    unitType,
    elasticSizeInput,
    elasticPerPcMtr,
    totalElasticMtr,
    tapePerPcMtr,
    totalTapeMtr,
    remarks,
    multiplier,
    multiplierOp,
    multiplier_op: multiplierOp,
    otherItems: data.otherItems || []
  };
};

// ── Unified Atomic Issue Transaction (Stock + Dedicated Table + Issue Log) ───
export const commitIssueTransaction = async (data = {}) => {
  if (data.elasticIssue) {
    await ensureElasticIssueColumns();
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // 1. Atomic stock deduction / updates on materials table
    const deductions = Array.isArray(data.materialDeductions)
      ? data.materialDeductions
      : (Array.isArray(data.materialUpdates) ? data.materialUpdates : []);

    for (const item of deductions) {
      if (!item || !item.id) continue;
      if (item.deductQty !== undefined && item.deductQty !== null && Number(item.deductQty) > 0) {
        await conn.execute(
          'UPDATE materials SET stock = GREATEST(0, ROUND(COALESCE(stock, 0) - ?, 2)) WHERE id = ?',
          [Number(item.deductQty), String(item.id)]
        );
      } else if (item.stock !== undefined && item.stock !== null && !isNaN(Number(item.stock))) {
        await conn.execute(
          'UPDATE materials SET stock = GREATEST(0, ROUND(?, 2)) WHERE id = ?',
          [Number(item.stock), String(item.id)]
        );
      }
    }

    // 2. Insert dedicated table records if provided
    let elasticRes = null;
    if (data.elasticIssue) {
      elasticRes = await createElasticIssue(data.elasticIssue, conn);
    }

    let boneRes = null;
    if (data.boneIssue) {
      boneRes = await createBoneIssue(data.boneIssue, conn);
    }

    let extraRes = null;
    if (data.extraMaterialIssue) {
      extraRes = await createExtraMaterialIssue(data.extraMaterialIssue, conn);
    }

    // 3. Insert main issue_logs audit record if provided
    if (data.issueLog && data.issueLog.id) {
      await createIssueLog(data.issueLog, conn);
    }

    await conn.commit();
    return {
      ok: true,
      syncStatus: 'confirmed',
      savedAt: new Date().toISOString(),
      id: data.issueLog?.id || elasticRes?.slipNo || boneRes?.slipNo || extraRes?.voucherId || null,
      elasticIssue: elasticRes,
      boneIssue: boneRes,
      extraMaterialIssue: extraRes
    };
  } catch (err) {
    try { await conn.rollback(); } catch (_) { /* ignore rollback error */ }
    throw err;
  } finally {
    conn.release();
  }
};

export const getAllElasticIssues = async (lotNo = null) => {
  let query = 'SELECT * FROM elastic_issue';
  const params = [];

  if (lotNo) {
    query += ' WHERE LOWER(lot_no) = LOWER(?)';
    params.push(String(lotNo).trim());
  }

  query += ' ORDER BY id DESC';
  const [rows] = await pool.execute(query, params);

  return rows.map(r => {
    let payloadObj = {};
    try {
      if (r.payload) payloadObj = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
    } catch (_) { }

    let parsedOtherItems = [];
    try {
      if (r.other_items) {
        parsedOtherItems = typeof r.other_items === 'string' ? JSON.parse(r.other_items) : r.other_items;
      } else if (payloadObj.otherItems) {
        parsedOtherItems = payloadObj.otherItems;
      }
    } catch (_) { }

    const effMultiplier = r.multiplier || payloadObj.multiplier || (parsedOtherItems[0]?.multiplier) || '';
    const effMultiplierOp = r.multiplier_op || payloadObj.multiplierOp || (parsedOtherItems[0]?.multiplierOp) || 'multiply';

    return {
      ...payloadObj,
      id: r.id,
      slipNo: r.slip_no,
      slip_no: r.slip_no,
      lotNo: r.lot_no,
      lot_no: r.lot_no,
      rolls: r.rolls,
      issuerName: r.issuer_name,
      issuer_name: r.issuer_name,
      receiverName: r.receiver_name,
      receiver_name: r.receiver_name,
      supervisorName: r.supervisor_name || payloadObj.supervisorName || '',
      supervisor_name: r.supervisor_name || payloadObj.supervisorName || '',
      issueDate: r.issue_date,
      issue_date: r.issue_date,
      date: r.issue_date,
      style: r.style,
      brand: r.brand,
      garmentType: r.garment_type,
      garment_type: r.garment_type,
      fabric: r.fabric,
      quantity: r.quantity,
      shade: r.shade,
      size: r.size,
      width: r.elastic_width,
      elasticWidth: r.elastic_width,
      unitType: r.unit_type || 'inch',
      unit_type: r.unit_type || 'inch',
      elasticSizeInput: parseFloat(r.elastic_size_input || 0),
      elastic_size_input: parseFloat(r.elastic_size_input || 0),
      elasticPerPcMtr: parseFloat(r.elastic_per_pc_mtr || 0),
      elastic_per_pc_mtr: parseFloat(r.elastic_per_pc_mtr || 0),
      totalElasticMtr: parseFloat(r.total_elastic_mtr || 0),
      total_elastic_mtr: parseFloat(r.total_elastic_mtr || 0),
      tapePerPcMtr: parseFloat(r.tape_per_pc_mtr || 0),
      tape_per_pc_mtr: parseFloat(r.tape_per_pc_mtr || 0),
      totalTapeMtr: parseFloat(r.total_tape_mtr || 0),
      total_tape_mtr: parseFloat(r.total_tape_mtr || 0),
      remarks: r.remarks,
      multiplier: effMultiplier,
      multiplierOp: effMultiplierOp,
      multiplier_op: effMultiplierOp,
      otherItems: parsedOtherItems,
      other_items: parsedOtherItems,
      payload: r.payload,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    };
  });
};

export const deleteElasticIssue = async (idOrSlipNo) => {
  const isNumeric = !isNaN(Number(idOrSlipNo));
  if (isNumeric) {
    await pool.execute('DELETE FROM elastic_issue WHERE id = ? OR slip_no = ?', [Number(idOrSlipNo), String(idOrSlipNo)]);
  } else {
    await pool.execute('DELETE FROM elastic_issue WHERE slip_no = ?', [String(idOrSlipNo)]);
  }
  return true;
};

export const searchDirectSql = async ({
  query = '',
  category = '',
  location = '',
  minStock = null,
  maxStock = null,
  minCost = null,
  maxCost = null,
  page = 1,
  limit = 50
} = {}) => {
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 50));
  const offset = (pageNum - 1) * limitNum;

  const matConditions = [];
  const matParams = [];

  if (query) {
    const qStr = `%${query.trim()}%`;
    matConditions.push('(m.name LIKE ? OR m.id LIKE ? OR m.category LIKE ? OR m.poNumber LIKE ? OR m.location LIKE ? OR m.color LIKE ? OR m.itemCode LIKE ? OR ic.item_code LIKE ?)');
    matParams.push(qStr, qStr, qStr, qStr, qStr, qStr, qStr, qStr);
  }
  if (category) {
    matConditions.push('LOWER(m.category) = LOWER(?)');
    matParams.push(category.trim());
  }
  if (location) {
    matConditions.push('LOWER(m.location) = LOWER(?)');
    matParams.push(location.trim());
  }
  if (minStock !== null && minStock !== '') {
    matConditions.push('m.stock >= ?');
    matParams.push(Number(minStock));
  }
  if (maxStock !== null && maxStock !== '') {
    matConditions.push('m.stock <= ?');
    matParams.push(Number(maxStock));
  }
  if (minCost !== null && minCost !== '') {
    matConditions.push('m.cost >= ?');
    matParams.push(Number(minCost));
  }
  if (maxCost !== null && maxCost !== '') {
    matConditions.push('m.cost <= ?');
    matParams.push(Number(maxCost));
  }

  const whereClause = matConditions.length > 0 ? `WHERE ${matConditions.join(' AND ')}` : '';
  const sql = `
    SELECT 
      m.id, 
      m.name, 
      m.category, 
      m.location, 
      m.color, 
      m.poNumber, 
      m.invoiceNo, 
      m.unit, 
      m.stock, 
      m.cost, 
      m.imageUrl,
      COALESCE(NULLIF(m.itemCode, ''), ic.item_code, '') AS itemCode,
      COALESCE(NULLIF(m.itemCode, ''), ic.item_code, '') AS stCode,
      'material' AS itemType
    FROM materials m
    LEFT JOIN item_codes ic ON LOWER(TRIM(m.id)) = LOWER(TRIM(ic.mt_code))
    ${whereClause}
    ORDER BY m.id ASC
    LIMIT ? OFFSET ?
  `;

  const [rows] = await pool.execute(sql, [...matParams, String(limitNum), String(offset)]);
  return {
    items: rows,
    totalCount: rows.length,
    page: pageNum,
    limit: limitNum
  };
};

export const getSearchSuggestionsSql = async (q, max = 8) => {
  if (!q || typeof q !== 'string') return [];
  const qStr = `%${q.trim()}%`;
  const [rows] = await pool.execute(
    'SELECT DISTINCT name FROM materials WHERE name LIKE ? LIMIT ?',
    [qStr, String(Math.min(20, max))]
  );
  return (rows || []).map(r => r.name);
};

let itemCodesExtraColsEnsured = false;
const ensureItemCodesExtraCols = async () => {
  if (itemCodesExtraColsEnsured) return;
  try { await pool.execute(`ALTER TABLE item_codes ADD COLUMN mt_code VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE item_codes ADD COLUMN photo_url LONGTEXT`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE item_codes ADD COLUMN created_by_id VARCHAR(100) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE item_codes ADD COLUMN created_by_name VARCHAR(255) DEFAULT ''`); } catch (_) { }
  try { await pool.execute(`ALTER TABLE item_codes ADD COLUMN created_date VARCHAR(100) DEFAULT ''`); } catch (_) { }
  itemCodesExtraColsEnsured = true;
};

export const getItemCodesSql = async () => {
  await ensureItemCodesExtraCols();
  const [rows] = await pool.execute('SELECT * FROM item_codes ORDER BY id DESC');
  // Auto-heal: If any rows have temporary _TMP_ codes, resequence them immediately
  const hasTemp = (rows || []).some(r => String(r.item_code || '').startsWith('_TMP_') || String(r.item_code || '').startsWith('__TEMP_'));
  let finalRows = rows || [];
  if (hasTemp) {
    try {
      const res = await resequenceItemCodesSql();
      finalRows = res.itemCodes || finalRows;
    } catch (e) {
      console.warn('[DB] Auto-resequence notice:', e.message);
    }
  }
  // Enrich item_codes with photo_url and stock from materials table (by mt_code or itemCode)
  try {
    const [matRows] = await pool.execute('SELECT id, itemCode, stock, imageUrl FROM materials');
    const byId = new Map();
    const byCode = new Map();
    (matRows || []).forEach(m => {
      if (m.id) byId.set(String(m.id).trim().toUpperCase(), m);
      if (m.itemCode) byCode.set(String(m.itemCode).trim().toUpperCase(), m);
    });
    finalRows = finalRows.map(ic => {
      const codeKey = String(ic.item_code || '').trim().toUpperCase();
      const mtKey = String(ic.mt_code || '').trim().toUpperCase();
      const mat = (mtKey && byId.get(mtKey)) || (codeKey && byCode.get(codeKey)) || null;
      if (!mat) return ic;
      return {
        ...ic,
        photo_url: String(ic.photo_url || '').trim() || String(mat.imageUrl || '').trim(),
        material_stock: Number(mat.stock) || 0
      };
    });
  } catch (_) { }
  return finalRows;
};

export const addItemCodeSql = async ({ item_code, item_name, brand, style, category, uom = 'PCS', rate = 0, mt_code = '', photo_url = '', created_by_id = '', created_by_name = '', created_date = '' }) => {
  await ensureItemCodesExtraCols();
  const finalCreatedDate = String(created_date || '').trim() || new Date().toISOString().split('T')[0];
  const [res] = await pool.execute(
    `INSERT INTO item_codes (item_code, item_name, brand, style, category, uom, rate, mt_code, photo_url, created_by_id, created_by_name, created_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       item_name = VALUES(item_name),
       brand = VALUES(brand),
       style = VALUES(style),
       category = VALUES(category),
       uom = VALUES(uom),
       rate = VALUES(rate),
       mt_code = VALUES(mt_code),
       photo_url = COALESCE(NULLIF(VALUES(photo_url), ''), photo_url),
       created_by_id = COALESCE(NULLIF(VALUES(created_by_id), ''), created_by_id),
       created_by_name = COALESCE(NULLIF(VALUES(created_by_name), ''), created_by_name),
       created_date = COALESCE(NULLIF(VALUES(created_date), ''), created_date)`,
    [
      String(item_code).trim(),
      String(item_name).trim(),
      String(brand || '').trim(),
      String(style || '').trim(),
      String(category || 'Trims').trim(),
      String(uom || 'PCS').trim(),
      parseFloat(rate) || 0,
      String(mt_code || '').trim(),
      String(photo_url || ''),
      String(created_by_id || '').trim(),
      String(created_by_name || '').trim(),
      finalCreatedDate
    ]
  );
  if (mt_code && item_code) {
    try {
      await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE materialCode = ?', [String(item_code).trim(), String(mt_code).trim()]);
    } catch (_) { }
    try {
      await pool.execute('UPDATE materials SET itemCode = ? WHERE id = ?', [String(item_code).trim(), String(mt_code).trim()]);
    } catch (_) { }
  }
  return { id: res.insertId || res.id, item_code, item_name, brand, style, category, uom, rate, mt_code, photo_url, created_by_id, created_by_name, created_date: finalCreatedDate };
};

export const updateItemCodeSql = async (id, { item_code, item_name, brand, style, category, uom, rate, mt_code, photo_url }) => {
  await ensureItemCodesExtraCols();
  const [existing] = await pool.execute('SELECT * FROM item_codes WHERE id = ? OR item_code = ? LIMIT 1', [String(id), String(id)]);
  if (!existing || existing.length === 0) {
    throw new Error(`Item code with ID ${id} not found`);
  }
  const current = existing[0];
  const oldCode = current.item_code;
  const oldMtCode = current.mt_code;

  const newCode = item_code ? String(item_code).trim() : oldCode;
  const newName = item_name !== undefined ? String(item_name).trim() : current.item_name;
  const newBrand = brand !== undefined ? String(brand).trim() : current.brand;
  const newStyle = style !== undefined ? String(style).trim() : current.style;
  const newCategory = category !== undefined ? String(category).trim() : current.category;
  const newUom = uom !== undefined ? String(uom).trim() : current.uom;
  const newRate = rate !== undefined ? (parseFloat(rate) || 0) : current.rate;
  const newMtCode = mt_code !== undefined ? String(mt_code).trim() : (current.mt_code || '');
  const newPhotoUrl = photo_url !== undefined ? String(photo_url || '') : (current.photo_url || '');

  await pool.execute(
    `UPDATE item_codes 
     SET item_code = ?, item_name = ?, brand = ?, style = ?, category = ?, uom = ?, rate = ?, mt_code = ?, photo_url = ?
     WHERE id = ?`,
    [newCode, newName, newBrand, newStyle, newCategory, newUom, newRate, newMtCode, newPhotoUrl, current.id]
  );

  let updatedMaterials = 0;
  let updatedWeightCaptures = 0;
  let updatedTransfers = 0;
  let updatedLedgers = 0;

  // 1. Cascade update to materials table everywhere
  try {
    const [resMat] = await pool.execute(
      `UPDATE materials 
       SET itemCode = ?, name = ?, category = ?, unit = ?
       WHERE itemCode = ? OR itemCode = ? OR (id = ? AND id != '') OR (id = ? AND id != '')`,
      [newCode, newName, newCategory, newUom, oldCode, newCode, oldMtCode || '', newMtCode || '']
    );
    updatedMaterials = resMat.affectedRows || 0;
  } catch (err) {
    console.error('[updateItemCodeSql - materials sync error]:', err.message);
  }

  // 2. Cascade update to weight_capture table everywhere
  try {
    const [resWc] = await pool.execute(
      `UPDATE weight_capture 
       SET itemCode = ?, materialName = ?, category = ?, unit = ?
       WHERE itemCode = ? OR itemCode = ? OR (materialCode = ? AND materialCode != '') OR (materialCode = ? AND materialCode != '')`,
      [newCode, newName, newCategory, newUom, oldCode, newCode, oldMtCode || '', newMtCode || '']
    );
    updatedWeightCaptures = resWc.affectedRows || 0;
  } catch (err) {
    console.error('[updateItemCodeSql - weight_capture sync error]:', err.message);
  }

  // 3. Cascade update to material_transfers table everywhere
  try {
    const [resTr] = await pool.execute(
      `UPDATE material_transfers 
       SET itemCode = ?, materialName = ?
       WHERE itemCode = ? OR itemCode = ? OR (materialCode = ? AND materialCode != '') OR (materialCode = ? AND materialCode != '')`,
      [newCode, newName, oldCode, newCode, oldMtCode || '', newMtCode || '']
    );
    updatedTransfers = resTr.affectedRows || 0;
  } catch (err) {
    // If itemCode column doesn't exist yet in material_transfers, add it and retry
    try {
      await pool.execute('ALTER TABLE material_transfers ADD COLUMN itemCode VARCHAR(100) NULL');
      const [resTr2] = await pool.execute(
        `UPDATE material_transfers 
         SET itemCode = ?, materialName = ?
         WHERE itemCode = ? OR itemCode = ? OR (materialCode = ? AND materialCode != '') OR (materialCode = ? AND materialCode != '')`,
        [newCode, newName, oldCode, newCode, oldMtCode || '', newMtCode || '']
      );
      updatedTransfers = resTr2.affectedRows || 0;
    } catch (_) { }
  }

  // 4. Cascade update to item_code_ledger table everywhere
  try {
    const [resLg] = await pool.execute(
      `UPDATE item_code_ledger 
       SET item_code = ?, item_name = ?, category = ?, uom = ?
       WHERE item_code = ? OR item_code = ?`,
      [newCode, newName, newCategory, newUom, oldCode, newCode]
    );
    updatedLedgers = resLg.affectedRows || 0;
  } catch (err) {
    console.error('[updateItemCodeSql - ledger sync error]:', err.message);
  }

  const totalSynced = updatedMaterials + updatedWeightCaptures + updatedTransfers + updatedLedgers;

  return {
    id: current.id,
    item_code: newCode,
    item_name: newName,
    brand: newBrand,
    style: newStyle,
    category: newCategory,
    uom: newUom,
    rate: newRate,
    mt_code: newMtCode,
    synced: {
      materials: updatedMaterials,
      weightCapture: updatedWeightCaptures,
      transfers: updatedTransfers,
      ledger: updatedLedgers,
      totalSynced
    }
  };
};

export const deleteItemCodeSql = async (id) => {
  const [existing] = await pool.execute('SELECT * FROM item_codes WHERE id = ? OR item_code = ? LIMIT 1', [String(id), String(id)]);
  if (!existing || existing.length === 0) {
    return { success: true, count: 0, deletedCode: String(id) };
  }
  const current = existing[0];
  const code = current.item_code;

  let unlinkedMats = 0;
  let unlinkedWc = 0;

  // Safely unlink references in materials
  try {
    const [r1] = await pool.execute('UPDATE materials SET itemCode = NULL WHERE itemCode = ?', [code]);
    unlinkedMats = r1.affectedRows || 0;
  } catch (_) { }

  // Safely unlink references in weight_capture
  try {
    const [r2] = await pool.execute('UPDATE weight_capture SET itemCode = NULL WHERE itemCode = ?', [code]);
    unlinkedWc = r2.affectedRows || 0;
  } catch (_) { }

  // Safely unlink references in material_transfers
  try {
    await pool.execute('UPDATE material_transfers SET itemCode = NULL WHERE itemCode = ?', [code]);
  } catch (_) { }

  // Delete from item_codes
  await pool.execute('DELETE FROM item_codes WHERE id = ?', [current.id]);

  return {
    success: true,
    deletedId: current.id,
    deletedCode: code,
    unlinkedMaterials: unlinkedMats,
    unlinkedWeightCaptures: unlinkedWc
  };
};

export const getItemCodeUsageSql = async (id) => {
  const [existing] = await pool.execute('SELECT * FROM item_codes WHERE id = ? OR item_code = ? LIMIT 1', [String(id), String(id)]);
  if (!existing || existing.length === 0) {
    throw new Error(`Item code ${id} not found`);
  }
  const ic = existing[0];
  const code = ic.item_code;
  const mtCode = ic.mt_code || '';

  // 1. Materials matching itemCode or mt_code
  let materialsList = [];
  try {
    const [mats] = await pool.execute(
      `SELECT id, name, category, stock, unit, location, packets 
       FROM materials 
       WHERE itemCode = ? OR (id = ? AND id != '')
       LIMIT 50`,
      [code, mtCode]
    );
    materialsList = mats || [];
  } catch (_) { }

  // 2. Weight Captures count & samples
  let weightCaptureCount = 0;
  let weightCaptureSample = [];
  try {
    const [wcs] = await pool.execute(
      `SELECT COUNT(*) as cnt FROM weight_capture WHERE itemCode = ? OR (materialCode = ? AND materialCode != '')`,
      [code, mtCode]
    );
    weightCaptureCount = wcs[0]?.cnt || 0;

    const [sample] = await pool.execute(
      `SELECT id, materialCode, materialName, storeLocation, pieces, packets, poNumber, invoiceNo, capturedAt 
       FROM weight_capture 
       WHERE itemCode = ? OR (materialCode = ? AND materialCode != '')
       ORDER BY id DESC LIMIT 5`,
      [code, mtCode]
    );
    weightCaptureSample = sample || [];
  } catch (_) { }

  // 3. Transfers count
  let transferCount = 0;
  try {
    const [trs] = await pool.execute(
      `SELECT COUNT(*) as cnt FROM material_transfers WHERE itemCode = ? OR (materialCode = ? AND materialCode != '')`,
      [code, mtCode]
    );
    transferCount = trs[0]?.cnt || 0;
  } catch (_) { }

  // 4. Ledger entries count
  let ledgerCount = 0;
  try {
    const [lgs] = await pool.execute(
      `SELECT COUNT(*) as cnt FROM item_code_ledger WHERE item_code = ?`,
      [code]
    );
    ledgerCount = lgs[0]?.cnt || 0;
  } catch (_) { }

  const totalPlaces = materialsList.length + weightCaptureCount + transferCount + ledgerCount;

  return {
    itemCode: ic,
    materials: materialsList,
    weightCaptureCount,
    weightCaptureSample,
    transferCount,
    ledgerCount,
    totalPlaces
  };
};

export const resequenceItemCodesSql = async () => {
  const [rows] = await pool.execute('SELECT * FROM item_codes ORDER BY id ASC');
  if (!rows || rows.length === 0) {
    return { count: 0, updatedCount: 0, itemCodes: [] };
  }

  // Sort logically by existing ST numeric code if valid, otherwise by original database ID
  const sorted = [...rows].sort((a, b) => {
    const matchA = String(a.item_code || '').match(/^ST(\d+)$/i);
    const matchB = String(b.item_code || '').match(/^ST(\d+)$/i);
    if (matchA && matchB) {
      return parseInt(matchA[1], 10) - parseInt(matchB[1], 10);
    }
    if (matchA) return -1;
    if (matchB) return 1;
    return (a.id || 0) - (b.id || 0);
  });

  const updates = [];
  const oldToNewMap = {};

  sorted.forEach((item, index) => {
    const seq = index + 1;
    const newCode = `ST${String(seq).padStart(5, '0')}`;
    const oldCode = item.item_code;
    updates.push({
      id: item.id,
      oldCode,
      newCode
    });
    if (oldCode && oldCode !== newCode) {
      oldToNewMap[oldCode] = newCode;
    }
  });

  // Step 1: Set temporary safe names to avoid unique constraint collision
  for (let i = 0; i < updates.length; i++) {
    const u = updates[i];
    await pool.execute('UPDATE item_codes SET item_code = ? WHERE id = ?', [`__TMP_ST_${u.id}_${i}_${Date.now()}`, u.id]);
  }

  // Step 2: Assign proper clean sequential ST00001 codes
  for (const u of updates) {
    await pool.execute('UPDATE item_codes SET item_code = ? WHERE id = ?', [u.newCode, u.id]);
  }

  // Step 3: Update any references in ledger, materials, and weight_capture tables
  for (const [oldCode, newCode] of Object.entries(oldToNewMap)) {
    if (oldCode && !oldCode.startsWith('__TMP_') && !oldCode.startsWith('_TMP_')) {
      try {
        await pool.execute('UPDATE item_code_ledger SET item_code = ? WHERE item_code = ?', [newCode, oldCode]);
      } catch (e) {
        console.warn('[Resequence] ledger update notice:', e.message);
      }
      try {
        await pool.execute('UPDATE materials SET itemCode = ? WHERE itemCode = ?', [newCode, oldCode]);
      } catch (e) {
        console.warn('[Resequence] materials update notice:', e.message);
      }
      try {
        await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE itemCode = ?', [newCode, oldCode]);
      } catch (e) {
        console.warn('[Resequence] weight_capture update notice:', e.message);
      }
    }
  }

  const [freshRows] = await pool.execute('SELECT * FROM item_codes ORDER BY id DESC');
  return {
    count: updates.length,
    updatedCount: Object.keys(oldToNewMap).length,
    itemCodes: freshRows || []
  };
};

// ── Convert Tags MT Codes into Item Codes (Starting from ST00094) ────────────
export const generateTagItemCodesSql = async () => {
  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM item_codes LIKE 'mt_code'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE item_codes ADD COLUMN mt_code VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM weight_capture LIKE 'itemCode'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE weight_capture ADD COLUMN itemCode VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  // 1. Find max existing sequence in item_codes
  const [existingCodes] = await pool.execute('SELECT item_code FROM item_codes');
  let maxSeq = 0;
  (existingCodes || []).forEach(ic => {
    const match = String(ic.item_code || '').match(/^ST(\d+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxSeq) maxSeq = num;
    }
  });

  let nextSeqNum = Math.max(maxSeq + 1, 94);

  // 2. Fetch all tag items from weight_capture
  const [tagRows] = await pool.execute(
    'SELECT * FROM weight_capture WHERE UPPER(category) LIKE "%TAG%" OR UPPER(materialName) LIKE "%TAG%" ORDER BY id ASC'
  );

  const createdItems = [];
  for (const t of tagRows) {
    const mtCode = String(t.materialCode || '').trim();
    const matName = String(t.materialName || '').trim();
    const supBrand = String(t.supplier || 'General').trim();

    // Check if matching item_code already exists
    const [existingMatch] = await pool.execute(
      'SELECT * FROM item_codes WHERE mt_code = ? OR (LOWER(item_name) = LOWER(?) AND LOWER(brand) = LOWER(?)) LIMIT 1',
      [mtCode, matName, supBrand]
    );

    let assignedItemCode = null;

    if (existingMatch && existingMatch.length > 0) {
      assignedItemCode = existingMatch[0].item_code;
      if (!existingMatch[0].mt_code && mtCode) {
        await pool.execute('UPDATE item_codes SET mt_code = ? WHERE id = ?', [mtCode, existingMatch[0].id]);
      }
    } else {
      assignedItemCode = `ST${String(nextSeqNum).padStart(5, '0')}`;
      nextSeqNum++;

      const itemName = matName.toUpperCase();
      const brand = supBrand.toUpperCase();
      const style = String(t.lotNo || 'N/A').trim();
      const category = 'Tags';
      const uom = String(t.unit || 'PCS').trim().toUpperCase();
      const rate = 0;

      const [res] = await pool.execute(
        `INSERT INTO item_codes (item_code, item_name, brand, style, category, uom, rate, mt_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [assignedItemCode, itemName, brand, style, category, uom, rate, mtCode]
      );

      createdItems.push({
        id: res.insertId,
        item_code: assignedItemCode,
        mt_code: mtCode,
        item_name: itemName,
        brand,
        style,
        category,
        uom,
        rate,
        pieces: t.pieces || 0
      });
    }

    if (assignedItemCode && mtCode) {
      await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE materialCode = ?', [assignedItemCode, mtCode]);
    }
  }

  const [allItemCodes] = await pool.execute('SELECT * FROM item_codes ORDER BY id DESC');
  return {
    success: true,
    createdCount: createdItems.length,
    createdItems,
    itemCodes: allItemCodes || []
  };
};

export const generatePatchAndTapeItemCodesSql = async () => {
  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM item_codes LIKE 'mt_code'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE item_codes ADD COLUMN mt_code VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM weight_capture LIKE 'itemCode'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE weight_capture ADD COLUMN itemCode VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM materials LIKE 'itemCode'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE materials ADD COLUMN itemCode VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  const normalizeCat = (rawCat) => {
    const cat = String(rawCat || '').trim().toUpperCase();
    if (cat.includes('MATEL') || cat.includes('METAL')) return 'Metal Patch';
    if (cat.includes('PATCH')) return 'Patch';
    if (cat.includes('TAPE')) return 'Tapes';
    if (cat.includes('TAG')) return 'Tags';
    if (cat.includes('LABEL')) return 'Labels';
    return rawCat || 'Trims';
  };

  const [existingCodes] = await pool.execute('SELECT * FROM item_codes ORDER BY id ASC');
  let maxSeq = 0;
  existingCodes.forEach(ic => {
    const match = String(ic.item_code || '').match(/^ST(\d+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num) && num > maxSeq) maxSeq = num;
    }
  });

  let nextSeqNum = maxSeq + 1;

  const [wcRows] = await pool.execute(
    `SELECT * FROM weight_capture 
     WHERE UPPER(category) LIKE '%PATCH%' 
        OR UPPER(materialName) LIKE '%PATCH%' 
        OR UPPER(category) LIKE '%MATEL%' 
        OR UPPER(category) LIKE '%TAPE%' 
        OR UPPER(materialName) LIKE '%TAPE%' 
     ORDER BY id ASC`
  );

  const existingByMt = new Map();
  const existingByNameBrand = new Map();

  existingCodes.forEach(ic => {
    if (ic.mt_code) {
      existingByMt.set(String(ic.mt_code).trim().toUpperCase(), ic);
    }
    const key = `${String(ic.item_name || '').trim().toUpperCase()}|||${String(ic.brand || '').trim().toUpperCase()}`;
    if (!existingByNameBrand.has(key)) {
      existingByNameBrand.set(key, ic);
    }
  });

  const createdItems = [];
  const linkedItems = [];

  for (const row of wcRows) {
    const mtCode = String(row.materialCode || '').trim().toUpperCase();
    const matName = String(row.materialName || '').trim().toUpperCase();
    const supBrand = String(row.supplier || 'General').trim().toUpperCase();
    const cat = normalizeCat(row.category || (matName.includes('TAPE') ? 'TAPES' : 'PATCH'));
    const uom = String(row.unit || (cat === 'Tapes' ? 'MTR' : 'PCS')).trim().toUpperCase();
    const style = String(row.lotNo || 'N/A').trim();
    const rate = 0;

    let assignedItemCode = null;

    if (existingByMt.has(mtCode)) {
      const existing = existingByMt.get(mtCode);
      assignedItemCode = existing.item_code;
    } else {
      const key = `${matName}|||${supBrand}`;
      const nameMatch = existingByNameBrand.get(key);

      if (nameMatch && !nameMatch.mt_code) {
        assignedItemCode = nameMatch.item_code;
        await pool.execute('UPDATE item_codes SET mt_code = ? WHERE id = ?', [mtCode, nameMatch.id]);
        nameMatch.mt_code = mtCode;
        existingByMt.set(mtCode, nameMatch);
        linkedItems.push({
          id: nameMatch.id,
          item_code: assignedItemCode,
          mt_code: mtCode,
          item_name: matName,
          brand: supBrand,
          category: cat,
          uom,
          rate
        });
      } else {
        assignedItemCode = `ST${String(nextSeqNum).padStart(5, '0')}`;
        nextSeqNum++;

        const [res] = await pool.execute(
          `INSERT INTO item_codes (item_code, item_name, brand, style, category, uom, rate, mt_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [assignedItemCode, matName, supBrand, style, cat, uom, rate, mtCode]
        );

        const newRec = {
          id: res.insertId,
          item_code: assignedItemCode,
          mt_code: mtCode,
          item_name: matName,
          brand: supBrand,
          style,
          category: cat,
          uom,
          rate,
          pieces: row.pieces || 0
        };

        existingByMt.set(mtCode, newRec);
        existingByNameBrand.set(key, newRec);
        createdItems.push(newRec);
      }
    }

    if (assignedItemCode && mtCode) {
      await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE materialCode = ?', [assignedItemCode, mtCode]);
      await pool.execute('UPDATE materials SET itemCode = ? WHERE id = ?', [assignedItemCode, mtCode]);
    }
  }

  const [allItemCodes] = await pool.execute('SELECT * FROM item_codes ORDER BY id DESC');
  return {
    success: true,
    createdCount: createdItems.length,
    linkedCount: linkedItems.length,
    totalProcessed: wcRows.length,
    createdItems,
    linkedItems,
    itemCodes: allItemCodes || []
  };
};

// ── Get All Item Code ⇄ MT Code Mappings ──────────────────────────────────
export const getItemCodeMappingsSql = async () => {
  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM item_codes LIKE 'mt_code'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE item_codes ADD COLUMN mt_code VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  try {
    const [cols] = await pool.execute("SHOW COLUMNS FROM weight_capture LIKE 'itemCode'");
    if (cols.length === 0) {
      await pool.execute("ALTER TABLE weight_capture ADD COLUMN itemCode VARCHAR(100) DEFAULT ''");
    }
  } catch (_) { }

  const [itemCodes] = await pool.execute('SELECT * FROM item_codes ORDER BY id ASC');
  const [wcRows] = await pool.execute('SELECT id, materialCode, materialName, category, supplier, unit, pieces, packets, storeLocation, itemCode FROM weight_capture ORDER BY id ASC');

  const wcByCode = new Map();
  const wcByItemCode = new Map();
  (wcRows || []).forEach(w => {
    if (w.materialCode) wcByCode.set(String(w.materialCode).trim().toUpperCase(), w);
    if (w.itemCode) wcByItemCode.set(String(w.itemCode).trim().toUpperCase(), w);
  });

  const mappings = (itemCodes || []).map(ic => {
    const code = String(ic.item_code || '').trim().toUpperCase();
    const mt = String(ic.mt_code || '').trim().toUpperCase();
    const wcMatch = (mt ? wcByCode.get(mt) : null) || wcByItemCode.get(code);

    return {
      id: ic.id,
      item_code: ic.item_code,
      item_name: ic.item_name,
      brand: ic.brand,
      category: ic.category,
      uom: ic.uom,
      rate: ic.rate,
      mt_code: ic.mt_code || wcMatch?.materialCode || '',
      pieces: wcMatch?.pieces || 0,
      packets: wcMatch?.packets || 0,
      storeLocation: wcMatch?.storeLocation || 'Main Store',
      isMapped: Boolean(ic.mt_code || (wcMatch && wcMatch.materialCode))
    };
  });

  const mappedMtCodes = new Set(mappings.map(m => String(m.mt_code || '').trim().toUpperCase()).filter(Boolean));
  const unlinkedWc = (wcRows || []).filter(w => !mappedMtCodes.has(String(w.materialCode || '').trim().toUpperCase())).map(w => ({
    id: `wc_${w.id}`,
    item_code: w.itemCode || '',
    item_name: w.materialName,
    brand: w.supplier,
    category: w.category,
    uom: w.unit,
    rate: 0,
    mt_code: w.materialCode,
    pieces: w.pieces || 0,
    packets: w.packets || 0,
    storeLocation: w.storeLocation || 'Main Store',
    isMapped: Boolean(w.itemCode)
  }));

  return { mappings, unlinkedWc, totalItemCodes: itemCodes.length, totalWc: wcRows.length };
};

// ── Save / Update Single Mapping ─────────────────────────────────────────
export const saveItemCodeMappingSql = async ({ item_code, mt_code }) => {
  const iCode = String(item_code || '').trim();
  const mCode = String(mt_code || '').trim();

  if (iCode) {
    await pool.execute('UPDATE item_codes SET mt_code = ? WHERE item_code = ?', [mCode, iCode]);
  }
  if (mCode && iCode) {
    await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE materialCode = ?', [iCode, mCode]);
    await pool.execute('UPDATE materials SET itemCode = ? WHERE id = ?', [iCode, mCode]);
  } else if (!mCode && iCode) {
    // If unlinking
    await pool.execute('UPDATE weight_capture SET itemCode = NULL WHERE itemCode = ?', [iCode]);
    await pool.execute('UPDATE materials SET itemCode = NULL WHERE itemCode = ?', [iCode]);
  }
  return { success: true, item_code: iCode, mt_code: mCode };
};

// ── Auto-Map All Unlinked MT Codes to ST Codes ───────────────────────────
export const autoMapAllCodesSql = async () => {
  const [itemCodes] = await pool.execute('SELECT * FROM item_codes');
  const [wcRows] = await pool.execute('SELECT * FROM weight_capture');

  let mappedCount = 0;

  for (const ic of itemCodes) {
    const icName = String(ic.item_name || '').trim().toLowerCase();
    const icBrand = String(ic.brand || '').trim().toLowerCase();
    const icCat = String(ic.category || '').trim().toLowerCase();

    // Match in weight_capture by name, brand, or existing link
    const match = wcRows.find(w => {
      const wName = String(w.materialName || '').trim().toLowerCase();
      const wBrand = String(w.supplier || '').trim().toLowerCase();
      const wCat = String(w.category || '').trim().toLowerCase();

      const sameName = (wName === icName);
      const sameBrand = (!wBrand || !icBrand || wBrand === icBrand || icBrand.includes(wBrand) || wBrand.includes(icBrand));
      const sameCat = (wCat === icCat || (wCat.includes('tag') && icCat.includes('tag')) || (wCat.includes('label') && icCat.includes('label')) || (wCat.includes('patch') && icCat.includes('patch')) || (wCat.includes('tape') && icCat.includes('tape')));

      return sameName && (sameBrand || sameCat);
    });

    if (match && match.materialCode) {
      await pool.execute('UPDATE item_codes SET mt_code = ? WHERE id = ?', [match.materialCode, ic.id]);
      await pool.execute('UPDATE weight_capture SET itemCode = ? WHERE id = ?', [ic.item_code, match.id]);
      await pool.execute('UPDATE materials SET itemCode = ? WHERE id = ?', [ic.item_code, match.materialCode]);
      mappedCount++;
    }
  }

  return { success: true, mappedCount };
};

// ── Item Code Ledger & Accumulate Stock SQL Handlers ─────────────────────────────
export const addLedgerEntrySql = async ({
  item_code,
  transaction_type = 'INWARD',
  po_number = 'N/A',
  lot_no = 'N/A',
  supplier_name = 'N/A',
  qty = 0,
  net_wt = 0,
  uom = 'PCS',
  location = 'Main Store',
  person_name = 'System',
  remarks = ''
}) => {
  if (!item_code) return null;
  const [res] = await pool.execute(
    `INSERT INTO item_code_ledger 
     (item_code, transaction_type, po_number, lot_no, supplier_name, qty, net_wt, uom, location, person_name, remarks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      String(item_code).trim(),
      String(transaction_type).trim().toUpperCase(),
      String(po_number || 'N/A').trim(),
      String(lot_no || 'N/A').trim(),
      String(supplier_name || 'N/A').trim(),
      parseFloat(qty) || 0,
      parseFloat(net_wt) || 0,
      String(uom || 'PCS').trim(),
      String(location || 'Main Store').trim(),
      String(person_name || 'System').trim(),
      String(remarks || '').trim()
    ]
  );
  return { id: res.insertId, item_code, transaction_type, po_number, qty };
};

export const getItemCodeLedgerSql = async (itemCode = null) => {
  if (itemCode) {
    const [rows] = await pool.execute(
      `SELECT * FROM item_code_ledger WHERE item_code = ? ORDER BY id DESC`,
      [String(itemCode).trim()]
    );
    return rows || [];
  }
  const [rows] = await pool.execute(
    `SELECT * FROM item_code_ledger ORDER BY id DESC LIMIT 500`
  );
  return rows || [];
};

export const accumulateOrInsertMaterialSql = async ({
  itemCode,
  name,
  category = 'Trims',
  supplier = 'N/A',
  lotNo = 'N/A',
  poNumber = 'N/A',
  invoiceNo = 'N/A',
  location = 'Main Store',
  pieces = 0,
  packets = 1,
  weightPerPieceG = 0,
  netWeightKg = 0,
  cost = 0,
  uom = 'PCS',
  personName = 'System'
}) => {
  const code = (itemCode || '').trim();
  const matName = (name || '').trim();
  const qty = Number(pieces) || 0;
  const numPackets = Number(packets) || 1;

  // 1. Check if material with matching itemCode, id, or exact name exists in materials table
  const existing = await findExistingMaterial({ id: code, itemCode: code, name: matName });

  if (existing) {
    // ACCUMULATE stock in existing material record
    const updatedStock = (Number(existing.stock) || 0) + qty;
    const updatedPackets = (Number(existing.packets) || 0) + numPackets;

    await pool.execute(
      `UPDATE materials SET
         stock = ?,
         packets = ?,
         location = COALESCE(NULLIF(?, ''), location),
         poNumber = COALESCE(NULLIF(?, 'N/A'), poNumber),
         invoiceNo = COALESCE(NULLIF(?, 'N/A'), invoiceNo),
         itemCode = COALESCE(NULLIF(itemCode, ''), ?)
       WHERE id = ?`,
      [updatedStock, updatedPackets, location || existing.location, poNumber, invoiceNo, (code && code.startsWith('ST')) ? code : (existing.itemCode || ''), existing.id]
    );

    // Log Inward Transaction to Ledger
    const ledgerCode = code || existing.itemCode;
    if (ledgerCode) {
      await addLedgerEntrySql({
        item_code: ledgerCode,
        transaction_type: 'INWARD',
        po_number: poNumber,
        lot_no: lotNo,
        supplier_name: supplier,
        qty: qty,
        net_wt: netWeightKg,
        uom: uom || existing.unit || 'PCS',
        location: location,
        person_name: personName,
        remarks: `Accumulated ${qty} ${uom} into existing stock (Total: ${updatedStock})`
      });
    }

    return { ...existing, stock: updatedStock, packets: updatedPackets, isAccumulated: true };
  } else {
    // INSERT new material record
    const matId = (code && !code.startsWith('ST')) ? code : `M${Math.floor(1000 + Math.random() * 9000)}`;
    const finalItemCode = (code && code.startsWith('ST')) ? code : null;
    await pool.execute(
      `INSERT INTO materials (id, itemCode, name, category, location, packets, stock, cost, unit, poNumber, invoiceNo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [matId, finalItemCode, matName || code, category, location, numPackets, qty, cost, uom, poNumber, invoiceNo]
    );

    if (code || finalItemCode) {
      await addLedgerEntrySql({
        item_code: code || finalItemCode,
        transaction_type: 'INWARD',
        po_number: poNumber,
        lot_no: lotNo,
        supplier_name: supplier,
        qty: qty,
        net_wt: netWeightKg,
        uom: uom,
        location: location,
        person_name: personName,
        remarks: `Initial inward entry of ${qty} ${uom}`
      });
    }

    return { id: matId, itemCode: finalItemCode, name: matName, stock: qty, packets: numPackets, isAccumulated: false };
  }
};

// ── Transaction Cancellations & Combined Transactions ─────────────────────────
export const cancelTransactionInDb = async ({
  transactionType,
  transactionRef,
  reason,
  remarks = '',
  cancelledBy = 'Admin',
  meta = null
}) => {
  const metaStr = meta ? (typeof meta === 'string' ? meta : JSON.stringify(meta)) : null;
  const now = new Date();

  // 1. Record in audit cancellations table
  const [res] = await pool.execute(
    `INSERT INTO transaction_cancellations 
     (transactionType, transactionRef, reason, remarks, cancelledBy, cancelledAt, status, meta)
     VALUES (?, ?, ?, ?, ?, ?, 'Cancelled', ?)`,
    [transactionType, String(transactionRef).trim(), reason, remarks, cancelledBy, now, metaStr]
  );

  const cleanRef = String(transactionRef).trim();
  const cleanRefLower = cleanRef.toLowerCase();
  const numericId = /^\d+$/.test(cleanRef) ? Number(cleanRef) : -1;

  // 2. Update status in respective table
  if (transactionType === 'po') {
    await pool.execute(
      `UPDATE purchase_orders 
       SET status = 'Cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?
       WHERE LOWER(poNumber) = ? OR id = ?`,
      [reason, cancelledBy, now, cleanRefLower, numericId]
    );
  } else if (transactionType === 'rgp') {
    await pool.execute(
      `UPDATE rgp 
       SET status = 'Cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?
       WHERE LOWER(rgpNo) = ? OR id = ?`,
      [reason, cancelledBy, now, cleanRefLower, numericId]
    );
  } else if (transactionType === 'dori') {
    await pool.execute(
      `UPDATE doori 
       SET status = 'Cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?
       WHERE LOWER(Lot_Number) = ? OR LOWER(po_number) = ? OR id = ?`,
      [reason, cancelledBy, now, cleanRefLower, cleanRefLower, numericId]
    );
  } else if (transactionType === 'zip') {
    await pool.execute(
      `UPDATE zip 
       SET status = 'Cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?
       WHERE LOWER(Lot_Number) = ? OR LOWER(po_number) = ? OR id = ?`,
      [reason, cancelledBy, now, cleanRefLower, cleanRefLower, numericId]
    );
    try {
      await pool.execute(
        `UPDATE cutting_header 
         SET WIP_Status = 'Cancelled', Completed_Status = 'Cancelled'
         WHERE LOWER(Lot_Number) = ?`,
        [cleanRefLower]
      );
    } catch (_) { }
  } else if (transactionType === 'scan' && numericId > 0) {
    await pool.execute(
      `UPDATE scans 
       SET status = 'Cancelled', cancellation_reason = ?, cancelled_by = ?, cancelled_at = ?
       WHERE id = ?`,
      [reason, cancelledBy, now, numericId]
    );
  }

  return {
    id: res.insertId,
    transactionType,
    transactionRef,
    reason,
    remarks,
    cancelledBy,
    cancelledAt: now.toISOString(),
    status: 'Cancelled'
  };
};

export const getAllCancellationsInDb = async () => {
  const [rows] = await pool.execute('SELECT * FROM transaction_cancellations ORDER BY id DESC');
  return rows;
};

export const restoreTransactionInDb = async ({ transactionType, transactionRef }) => {
  const cleanRef = String(transactionRef).trim();
  const cleanRefLower = cleanRef.toLowerCase();

  await pool.execute(
    `DELETE FROM transaction_cancellations WHERE transactionType = ? AND LOWER(transactionRef) = ?`,
    [transactionType, cleanRefLower]
  );

  const numericId = /^\d+$/.test(cleanRef) ? Number(cleanRef) : -1;

  if (transactionType === 'po') {
    await pool.execute(
      `UPDATE purchase_orders SET status = 'Approved', cancellation_reason = '', cancelled_by = '', cancelled_at = NULL WHERE LOWER(poNumber) = ? OR id = ?`,
      [cleanRefLower, numericId]
    );
  } else if (transactionType === 'rgp') {
    await pool.execute(
      `UPDATE rgp SET status = 'Dispatched', cancellation_reason = '', cancelled_by = '', cancelled_at = NULL WHERE LOWER(rgpNo) = ? OR id = ?`,
      [cleanRefLower, numericId]
    );
  } else if (transactionType === 'dori') {
    await pool.execute(
      `UPDATE doori SET status = 'Active', cancellation_reason = '', cancelled_by = '', cancelled_at = NULL WHERE LOWER(Lot_Number) = ? OR LOWER(po_number) = ? OR id = ?`,
      [cleanRefLower, cleanRefLower, numericId]
    );
  } else if (transactionType === 'zip') {
    await pool.execute(
      `UPDATE zip SET status = 'Active', cancellation_reason = '', cancelled_by = '', cancelled_at = NULL WHERE LOWER(Lot_Number) = ? OR LOWER(po_number) = ? OR id = ?`,
      [cleanRefLower, cleanRefLower, numericId]
    );
  } else if (transactionType === 'scan' && numericId > 0) {
    await pool.execute(
      `UPDATE scans SET status = 'Active', cancellation_reason = '', cancelled_by = '', cancelled_at = NULL WHERE id = ?`,
      [numericId]
    );
  }

  return { success: true, transactionRef };
};

// ── Admin Panel Lot Costing & Valuation Services ─────────────────────────────

export const getRecentCostingLots = async (limit = 100) => {
  const [rows] = await pool.execute(`
    SELECT ch.Lot_Number AS lotNo, MAX(ch.Cutting_Qty) AS cuttingQty, MAX(ch.Style) AS style, MAX(ch.Fabric) AS fabric, MAX(ch.Brand) AS brand, MAX(ch.Party_Name) AS partyName
    FROM cutting_header ch
    WHERE ch.Lot_Number IS NOT NULL AND ch.Lot_Number != ''
    GROUP BY ch.Lot_Number
    ORDER BY MAX(ch.id) DESC
    LIMIT ?
  `, [String(limit)]);
  return rows;
};

export const getMaterialFcfsBatches = async (materialKey) => {
  if (!materialKey) return null;
  const cleanKey = String(materialKey).trim();

  // 1. Fetch material record to get current available stock and itemCode
  const [matRows] = await pool.execute(
    'SELECT * FROM materials WHERE LOWER(TRIM(id)) = LOWER(TRIM(?)) OR LOWER(TRIM(itemCode)) = LOWER(TRIM(?)) OR LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1',
    [cleanKey, cleanKey, cleanKey]
  );
  const mat = matRows[0] || null;
  const currentStock = mat ? Math.max(0, Number(mat.stock) || 0) : 0;
  const itemCode = mat?.itemCode || cleanKey;
  const matName = mat?.name || cleanKey;
  const matId = mat?.id || cleanKey;

  // 2. Fetch all approved inward batches from weight_capture in chronological order (FCFS: id ASC)
  const [batches] = await pool.execute(
    `SELECT id, materialCode, itemCode, materialName, pieces, rate, capturedAt, storeLocation, poNumber, invoiceNo, approvalStatus
     FROM weight_capture 
     WHERE approvalStatus = 'Approved' 
       AND (
         LOWER(TRIM(itemCode)) = LOWER(TRIM(?)) 
         OR LOWER(TRIM(materialCode)) = LOWER(TRIM(?)) 
         OR LOWER(TRIM(materialCode)) = LOWER(TRIM(?))
         OR LOWER(TRIM(materialName)) = LOWER(TRIM(?))
       )
     ORDER BY id ASC`,
    [itemCode, matId, itemCode, matName]
  );

  const totalInwardPieces = batches.reduce((sum, b) => sum + (Number(b.pieces) || 0), 0);
  const totalIssuedPieces = Math.max(0, totalInwardPieces - currentStock);

  let issuedToDeduct = totalIssuedPieces;
  const processedBatches = batches.map(b => {
    const batchQty = Number(b.pieces) || 0;
    const batchRate = Number(b.rate) > 0 ? Number(b.rate) : (Number(mat?.cost) || 0);

    let consumed = 0;
    let remaining = 0;

    if (issuedToDeduct >= batchQty) {
      consumed = batchQty;
      remaining = 0;
      issuedToDeduct -= batchQty;
    } else if (issuedToDeduct > 0) {
      consumed = issuedToDeduct;
      remaining = batchQty - issuedToDeduct;
      issuedToDeduct = 0;
    } else {
      consumed = 0;
      remaining = batchQty;
    }

    return {
      id: b.id,
      poNumber: b.poNumber || 'N/A',
      invoiceNo: b.invoiceNo || 'N/A',
      location: b.storeLocation || 'Main Store',
      date: b.capturedAt ? new Date(b.capturedAt).toLocaleDateString('en-IN') : '',
      time: b.capturedAt ? new Date(b.capturedAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '',
      rate: batchRate,
      initialPieces: batchQty,
      consumedPieces: consumed,
      remainingPieces: remaining,
      isExhausted: remaining <= 0
    };
  });

  const activeBatches = processedBatches.filter(b => b.remainingPieces > 0);
  const currentBatch = activeBatches[0] || null;
  const currentRate = currentBatch ? currentBatch.rate : (Number(mat?.cost) || 0);

  const subsequentBatch = activeBatches.find(b => b.rate !== currentRate);
  const nextRate = subsequentBatch ? subsequentBatch.rate : currentRate;

  const totalValuation = activeBatches.reduce((sum, b) => sum + (b.remainingPieces * b.rate), 0);
  const averageRate = currentStock > 0 ? (totalValuation / currentStock) : currentRate;

  return {
    materialId: matId,
    itemCode: itemCode,
    materialName: matName,
    unit: mat?.unit || 'Pcs',
    currentStock: currentStock,
    totalInwardPieces: totalInwardPieces,
    totalIssuedPieces: totalIssuedPieces,
    currentRate: currentRate,
    nextRate: nextRate,
    hasMultipleRates: activeBatches.some(b => b.rate !== currentRate),
    currentBatchRemaining: currentBatch ? currentBatch.remainingPieces : 0,
    totalValuation: Math.round(totalValuation * 100) / 100,
    averageRate: Math.round(averageRate * 100) / 100,
    activeBatchesCount: activeBatches.length,
    batches: processedBatches,
    activeBatches: activeBatches
  };
};

export const calculateFcfsCostForIssue = async (materialKey, issueQty) => {
  const reqQty = Math.max(0, Number(issueQty) || 0);
  if (reqQty <= 0) return { totalCost: 0, effectiveRate: 0, breakdown: '', tiers: [], hasMultipleTiers: false };

  const fcfsData = await getMaterialFcfsBatches(materialKey);
  if (!fcfsData || !fcfsData.activeBatches || fcfsData.activeBatches.length === 0) {
    const defaultRate = fcfsData?.currentRate || 0;
    return {
      totalCost: Math.round((reqQty * defaultRate) * 100) / 100,
      effectiveRate: defaultRate,
      breakdown: `${reqQty.toLocaleString()} @ ₹${defaultRate}`,
      tiers: [{ qty: reqQty, rate: defaultRate, cost: reqQty * defaultRate }],
      hasMultipleTiers: false
    };
  }

  let qtyLeft = reqQty;
  let totalCost = 0;
  const tiers = [];

  for (const b of fcfsData.activeBatches) {
    if (qtyLeft <= 0) break;
    const take = Math.min(qtyLeft, b.remainingPieces);
    const subtotal = take * b.rate;
    totalCost += subtotal;
    tiers.push({
      batchId: b.id,
      poNumber: b.poNumber,
      qty: take,
      rate: b.rate,
      subtotal: Math.round(subtotal * 100) / 100
    });
    qtyLeft -= take;
  }

  if (qtyLeft > 0) {
    const fallbackRate = fcfsData.nextRate || fcfsData.currentRate || 0;
    const subtotal = qtyLeft * fallbackRate;
    totalCost += subtotal;
    tiers.push({
      batchId: 'overflow',
      poNumber: 'New Stock',
      qty: qtyLeft,
      rate: fallbackRate,
      subtotal: Math.round(subtotal * 100) / 100
    });
  }

  const effectiveRate = reqQty > 0 ? (totalCost / reqQty) : 0;
  const breakdown = tiers.map(t => `${t.qty.toLocaleString()} @ ₹${t.rate}`).join(' + ');

  return {
    totalCost: Math.round(totalCost * 100) / 100,
    effectiveRate: Math.round(effectiveRate * 1000) / 1000,
    breakdown,
    tiers,
    hasMultipleTiers: tiers.length > 1
  };
};

export const syncMaterialFcfsCost = async (materialKey) => {
  try {
    const policy = (await getSetting('material_pricing_policy')) || 'fcfs';
    if (policy !== 'fcfs') return null;

    const fcfsData = await getMaterialFcfsBatches(materialKey);
    if (!fcfsData) return null;

    const activeRate = fcfsData.currentRate;
    if (activeRate > 0) {
      await pool.execute(
        'UPDATE materials SET cost = ? WHERE id = ? OR itemCode = ?',
        [activeRate, fcfsData.materialId, fcfsData.itemCode]
      );
    }
    return activeRate;
  } catch (err) {
    console.error('[syncMaterialFcfsCost error]:', err.message);
    return null;
  }
};

export const revalueAllMaterialsToLatestSql = async () => {
  const [itemCodes] = await pool.execute('SELECT item_code, rate, mt_code, item_name FROM item_codes WHERE rate > 0');
  let updatedCount = 0;

  for (const ic of itemCodes) {
    const rate = Number(ic.rate);
    if (rate <= 0) continue;

    await pool.execute(
      'UPDATE materials SET cost = ? WHERE itemCode = ? OR id = ? OR LOWER(name) = LOWER(?)',
      [rate, ic.item_code, ic.mt_code || ic.item_code, ic.item_name]
    ).catch(() => null);

    const [res] = await pool.execute(
      'UPDATE weight_capture SET rate = ? WHERE itemCode = ? OR materialCode = ? OR LOWER(materialName) = LOWER(?)',
      [rate, ic.item_code, ic.mt_code || ic.item_code, ic.item_name]
    ).catch(() => [{ affectedRows: 0 }]);

    updatedCount += (res?.affectedRows || 0);
  }

  return { success: true, updatedItemCodes: itemCodes.length, updatedBatches: updatedCount };
};

export const logMaterialPriceChange = async ({ materialId, itemCode, materialName, oldRate, newRate, policy = 'fcfs', changedBy = 'Admin', reason = 'Price Update' }) => {
  const oRate = parseFloat(oldRate) || 0;
  const nRate = parseFloat(newRate) || 0;
  if (oRate === nRate || nRate <= 0) return null;
  try {
    const [res] = await pool.execute(
      `INSERT INTO material_price_history (materialId, itemCode, materialName, oldRate, newRate, policy, changedBy, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [materialId || '', itemCode || '', materialName || '', oRate, nRate, policy, changedBy, reason]
    );
    return res.insertId;
  } catch (err) {
    console.warn('[DB] Failed to log material price change:', err.message);
    return null;
  }
};

export const updateMaterialRate = async ({ materialId, materialName, itemCode, rate, policy = null, changedBy = 'Admin' }) => {
  const numericRate = parseFloat(rate) || 0;
  const effectivePolicy = policy || (await getSetting('material_pricing_policy')) || 'fcfs';

  const fcfsInfo = await getMaterialFcfsBatches(materialId || itemCode || materialName);
  const oldRate = fcfsInfo?.currentRate || 0;
  if (oldRate > 0 && numericRate > 0 && oldRate !== numericRate) {
    await logMaterialPriceChange({
      materialId: materialId || fcfsInfo?.materialId,
      itemCode: itemCode || fcfsInfo?.itemCode,
      materialName: materialName || fcfsInfo?.materialName,
      oldRate,
      newRate: numericRate,
      policy: effectivePolicy,
      changedBy: changedBy || 'Admin',
      reason: 'Manual Rate Update'
    });
  }

  if (effectivePolicy === 'update_all') {
    // Revalue both old and new stock to updated rate
    if (materialId) {
      await pool.execute('UPDATE materials SET cost = ? WHERE id = ?', [numericRate, materialId]).catch(() => null);
    }
    if (itemCode) {
      await pool.execute('UPDATE materials SET cost = ? WHERE itemCode = ?', [numericRate, itemCode]).catch(() => null);
      await pool.execute('UPDATE item_codes SET rate = ? WHERE item_code = ?', [numericRate, itemCode]).catch(() => null);
      await pool.execute('UPDATE weight_capture SET rate = ? WHERE itemCode = ? OR materialCode = ?', [numericRate, itemCode, itemCode]).catch(() => null);
    }
    if (materialName) {
      await pool.execute('UPDATE materials SET cost = ? WHERE LOWER(name) = LOWER(?)', [numericRate, materialName.trim()]).catch(() => null);
      await pool.execute('UPDATE weight_capture SET rate = ? WHERE LOWER(materialName) = LOWER(?)', [numericRate, materialName.trim()]).catch(() => null);
    }
  } else {
    // FCFS: Update future item_code rate, preserve historical inward batch rates
    if (itemCode) {
      await pool.execute('UPDATE item_codes SET rate = ? WHERE item_code = ?', [numericRate, itemCode]).catch(() => null);
    }
    const activeRate = (fcfsInfo && fcfsInfo.currentStock > 0 && fcfsInfo.currentRate > 0)
      ? fcfsInfo.currentRate
      : numericRate;

    if (materialId) {
      await pool.execute('UPDATE materials SET cost = ? WHERE id = ?', [activeRate, materialId]).catch(() => null);
    }
    if (itemCode) {
      await pool.execute('UPDATE materials SET cost = ? WHERE itemCode = ?', [activeRate, itemCode]).catch(() => null);
    }
    if (materialName) {
      await pool.execute('UPDATE materials SET cost = ? WHERE LOWER(name) = LOWER(?)', [activeRate, materialName.trim()]).catch(() => null);
    }
  }
  return { success: true, rate: numericRate, policy: effectivePolicy };
};

export const getMaterialsWithUpdatedPrices = async () => {
  // 1. Candidate lookup from weight_capture (grouping in JS for 100% SQL-mode compatibility)
  const candidateKeys = new Set();
  try {
    const [wcRows] = await pool.execute(`
      SELECT COALESCE(NULLIF(itemCode, ''), materialCode) as codeKey, rate
      FROM weight_capture
      WHERE (approvalStatus = 'Approved' OR approvalStatus IS NULL) AND rate > 0
    `);
    const rateMap = new Map();
    for (const r of (wcRows || [])) {
      const k = String(r.codeKey || '').trim();
      if (!k) continue;
      if (!rateMap.has(k)) rateMap.set(k, new Set());
      rateMap.get(k).add(Number(r.rate));
    }
    for (const [k, rates] of rateMap.entries()) {
      if (rates.size > 1) candidateKeys.add(k);
    }
  } catch (err) {
    console.warn('[DB] weight_capture candidate lookup error:', err.message);
  }

  // 2. Candidates from material_price_history
  let historyRows = [];
  try {
    const [h] = await pool.execute('SELECT * FROM material_price_history ORDER BY changedAt DESC');
    historyRows = h || [];
    for (const row of historyRows) {
      if (row.itemCode) candidateKeys.add(String(row.itemCode).trim());
      if (row.materialId) candidateKeys.add(String(row.materialId).trim());
    }
  } catch (_) { }

  // 3. Candidates where material current cost differs from latest inward rate
  try {
    const [matRates] = await pool.execute('SELECT id, itemCode, cost FROM materials WHERE cost > 0');
    const [latestCaptureRates] = await pool.execute(`
      SELECT COALESCE(NULLIF(itemCode, ''), materialCode) as codeKey, rate
      FROM weight_capture
      WHERE (approvalStatus = 'Approved' OR approvalStatus IS NULL) AND rate > 0
      ORDER BY id DESC
    `);
    const latestRateMap = new Map();
    for (const c of (latestCaptureRates || [])) {
      const k = String(c.codeKey || '').trim().toLowerCase();
      if (k && !latestRateMap.has(k)) {
        latestRateMap.set(k, Number(c.rate));
      }
    }
    for (const m of (matRates || [])) {
      const k1 = String(m.itemCode || '').trim().toLowerCase();
      const k2 = String(m.id || '').trim().toLowerCase();
      const capRate = latestRateMap.get(k1) || latestRateMap.get(k2);
      if (capRate && Math.abs(capRate - Number(m.cost)) > 0.001) {
        candidateKeys.add(m.itemCode || m.id);
      }
    }
  } catch (_) { }

  const historyByMat = new Map();
  for (const h of historyRows) {
    const k1 = (h.materialId || '').toLowerCase().trim();
    const k2 = (h.itemCode || '').toLowerCase().trim();
    if (k1) {
      if (!historyByMat.has(k1)) historyByMat.set(k1, []);
      historyByMat.get(k1).push(h);
    }
    if (k2 && k2 !== k1) {
      if (!historyByMat.has(k2)) historyByMat.set(k2, []);
      historyByMat.get(k2).push(h);
    }
  }

  // If no candidates have multiple rates or history, return empty array immediately
  if (candidateKeys.size === 0) {
    return [];
  }

  const updatedList = [];
  for (const key of candidateKeys) {
    const fcfsInfo = await getMaterialFcfsBatches(key);
    if (!fcfsInfo) continue;

    const hist = historyByMat.get(String(fcfsInfo.materialId).toLowerCase()) ||
      historyByMat.get(String(fcfsInfo.itemCode || '').toLowerCase()) || [];

    const allBatchRates = (fcfsInfo.batches || [])
      .map(b => Number(b.rate) || 0)
      .filter(r => r > 0);
    const uniqueRates = [...new Set(allBatchRates)];

    const hasMultipleRates = uniqueRates.length > 1 || fcfsInfo.hasMultipleRates;
    const hasPriceHistory = hist.length > 0;

    if (!hasMultipleRates && !hasPriceHistory) continue;

    let beforePrice = uniqueRates[0] || (hist.length > 0 ? hist[hist.length - 1].oldRate : fcfsInfo.currentRate);
    let newPrice = uniqueRates.length > 1 ? uniqueRates[uniqueRates.length - 1] : (hist.length > 0 ? hist[0].newRate : fcfsInfo.currentRate);

    if (beforePrice === newPrice && hist.length > 0) {
      beforePrice = hist[0].oldRate;
      newPrice = hist[0].newRate;
    }

    const priceDiff = Math.round((newPrice - beforePrice) * 100) / 100;
    const percentChange = beforePrice > 0 ? Math.round(((newPrice - beforePrice) / beforePrice) * 100) : 0;

    const oldTierBatches = (fcfsInfo.batches || []).filter(b => b.rate === beforePrice);
    const newTierBatches = (fcfsInfo.batches || []).filter(b => b.rate === newPrice);

    const oldStockRemaining = oldTierBatches.reduce((s, b) => s + (b.remainingPieces || 0), 0);
    const newStockRemaining = newTierBatches.reduce((s, b) => s + (b.remainingPieces || 0), 0);

    const activeTiers = (fcfsInfo.activeBatches || []).map(b => `${b.remainingPieces.toLocaleString()} @ ₹${b.rate.toFixed(2)}`);
    const breakdownText = activeTiers.length > 0 ? activeTiers.join(' + ') : `${fcfsInfo.currentStock.toLocaleString()} @ ₹${newPrice.toFixed(2)}`;

    const lastLog = hist[0] || null;
    const latestBatch = (fcfsInfo.batches && fcfsInfo.batches.length > 0) ? fcfsInfo.batches[fcfsInfo.batches.length - 1] : null;

    updatedList.push({
      materialId: fcfsInfo.materialId,
      itemCode: fcfsInfo.itemCode || fcfsInfo.materialId,
      materialName: fcfsInfo.materialName,
      unit: fcfsInfo.unit || 'Pcs',
      currentStock: fcfsInfo.currentStock,
      beforePrice,
      newPrice,
      priceDiff,
      percentChange,
      oldStockRemaining,
      newStockRemaining,
      breakdownText,
      totalValuation: fcfsInfo.totalValuation,
      pricingPolicy: (lastLog?.policy) || 'fcfs',
      lastUpdatedAt: lastLog?.changedAt ? new Date(lastLog.changedAt).toLocaleString('en-IN') : (latestBatch ? `${latestBatch.date} ${latestBatch.time}` : 'Recent'),
      updateReason: lastLog?.reason || 'Purchase Rate Inward Update',
      historyCount: hist.length,
      history: hist.map(h => ({
        id: h.id,
        oldRate: h.oldRate,
        newRate: h.newRate,
        policy: h.policy,
        changedBy: h.changedBy,
        reason: h.reason,
        date: new Date(h.changedAt).toLocaleString('en-IN')
      })),
      batches: fcfsInfo.batches || []
    });
  }

  return updatedList;
};

export const getLotCostingData = async (lotNo) => {
  const cleanLot = String(lotNo || '').trim();
  if (!cleanLot) return null;

  // 1. Fetch cutting header or design
  const [cuttingRows] = await pool.execute(
    'SELECT * FROM cutting_header WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1',
    [cleanLot]
  );
  const header = cuttingRows[0] || null;

  let design = null;
  if (!header) {
    const [desRows] = await pool.execute(
      'SELECT * FROM designs WHERE LOWER(TRIM(id)) = LOWER(TRIM(?)) OR LOWER(TRIM(lotNo2)) = LOWER(TRIM(?)) LIMIT 1',
      [cleanLot, cleanLot]
    );
    design = desRows[0] || null;
  }

  const cuttingQty = header ? Number(header.Cutting_Qty || header.Stitching_Issue_Qty || 0) : (design ? Number(design.quantity || 100) : 0);

  const lotInfo = {
    lotNo: cleanLot,
    cuttingQty: cuttingQty,
    style: header?.Style || design?.style || design?.name || 'N/A',
    fabric: header?.Fabric || design?.fabricType || 'N/A',
    garmentType: header?.Garment_Type || design?.category || 'N/A',
    brand: header?.Brand || design?.brand || 'N/A',
    partyName: header?.Party_Name || 'N/A',
    supervisor: header?.Supervisor || 'N/A',
    date: header?.Date_of_Issue || header?.JobOrder_Date || design?.date || header?.Saved_At || 'N/A',
    imageUrl: header?.Image_Url || design?.imageUrl || ''
  };

  // 2. Fetch master materials and item codes for rate matching
  const [allMaterials] = await pool.execute('SELECT id, name, category, stock, unit, cost, itemCode, location, brand, imageUrl FROM materials');
  const [allItemCodes] = await pool.execute('SELECT item_code, item_name, rate, uom, category FROM item_codes');

  const matById = new Map();
  const matByName = new Map();
  const matByCode = new Map();

  allMaterials.forEach(m => {
    if (m.id) matById.set(String(m.id).trim().toLowerCase(), m);
    if (m.name) matByName.set(String(m.name).trim().toLowerCase(), m);
    if (m.itemCode) matByCode.set(String(m.itemCode).trim().toLowerCase(), m);
  });

  const itemCodeMap = new Map();
  allItemCodes.forEach(ic => {
    if (ic.item_code) itemCodeMap.set(String(ic.item_code).trim().toLowerCase(), ic);
  });

  const resolveRate = (item) => {
    if (item.rate && Number(item.rate) > 0) return Number(item.rate);
    if (item.cost && Number(item.cost) > 0) return Number(item.cost);
    if (item.price && Number(item.price) > 0) return Number(item.price);

    const idKey = String(item.materialId || item.id || '').trim().toLowerCase();
    if (idKey && matById.has(idKey)) {
      const m = matById.get(idKey);
      if (m.cost && Number(m.cost) > 0) return Number(m.cost);
    }

    const codeKey = String(item.itemCode || item.code || '').trim().toLowerCase();
    if (codeKey) {
      if (matByCode.has(codeKey)) {
        const m = matByCode.get(codeKey);
        if (m.cost && Number(m.cost) > 0) return Number(m.cost);
      }
      if (itemCodeMap.has(codeKey)) {
        const ic = itemCodeMap.get(codeKey);
        if (ic.rate && Number(ic.rate) > 0) return Number(ic.rate);
      }
    }

    const nameKey = String(item.materialName || item.name || '').trim().toLowerCase();
    if (nameKey && matByName.has(nameKey)) {
      const m = matByName.get(nameKey);
      if (m.cost && Number(m.cost) > 0) return Number(m.cost);
    }

    return 0;
  };

  const resolveMaterialMeta = (item) => {
    const idKey = String(item.materialId || item.id || '').trim().toLowerCase();
    const codeKey = String(item.itemCode || item.code || '').trim().toLowerCase();
    const nameKey = String(item.materialName || item.name || '').trim().toLowerCase();

    let matched = null;
    if (idKey && matById.has(idKey)) matched = matById.get(idKey);
    else if (codeKey && matByCode.has(codeKey)) matched = matByCode.get(codeKey);
    else if (nameKey && matByName.has(nameKey)) matched = matByName.get(nameKey);

    let icMatched = null;
    if (codeKey && itemCodeMap.has(codeKey)) icMatched = itemCodeMap.get(codeKey);

    return {
      materialId: matched?.id || item.materialId || item.id || '',
      itemCode: matched?.itemCode || icMatched?.item_code || item.itemCode || item.code || '',
      category: matched?.category || icMatched?.category || item.category || item.bomItemName || 'Accessory',
      location: matched?.location || item.location || 'Store Floor',
      imageUrl: matched?.imageUrl || item.photo || item.imageUrl || '',
      unit: item.unit || matched?.unit || icMatched?.uom || 'PCS'
    };
  };

  // 3. Fetch issue tables for lot
  const [issueLogs] = await pool.execute(
    'SELECT * FROM issue_logs WHERE LOWER(TRIM(lotId)) = LOWER(TRIM(?)) ORDER BY id ASC',
    [cleanLot]
  );
  const [extraIssues] = await pool.execute(
    'SELECT * FROM extra_material_issues WHERE LOWER(TRIM(lot_id)) = LOWER(TRIM(?)) ORDER BY id ASC',
    [cleanLot]
  );
  const [elasticIssues] = await pool.execute(
    'SELECT * FROM elastic_issue WHERE LOWER(TRIM(lot_no)) = LOWER(TRIM(?)) ORDER BY id ASC',
    [cleanLot]
  );
  const [boneIssues] = await pool.execute(
    'SELECT * FROM bone_issue WHERE LOWER(TRIM(lot_no)) = LOWER(TRIM(?)) ORDER BY id ASC',
    [cleanLot]
  );
  const [zipRows] = await pool.execute(
    'SELECT * FROM zip WHERE LOWER(TRIM(Lot_Number)) = LOWER(TRIM(?))',
    [cleanLot]
  );

  // Deduplicate REAL-MI vs demand slips
  const realMiParentBills = new Set();
  issueLogs.forEach(l => {
    const id = String(l.id || '').toUpperCase();
    if (id.startsWith('REAL-MI-')) {
      let mats = [];
      try { mats = typeof l.materials === 'string' ? JSON.parse(l.materials) : (l.materials || []); } catch (_) { }
      const billNo = mats[0]?.billNo;
      if (billNo) realMiParentBills.add(String(billNo).toLowerCase());
    }
  });

  const itemsMap = new Map();

  const addItemToCosting = (rawItem, slipMeta) => {
    const rawName = String(rawItem.materialName || rawItem.name || '').trim();
    if (!rawName) return;

    const meta = resolveMaterialMeta(rawItem);
    const rate = resolveRate(rawItem);
    const qty = Number(rawItem.qty || rawItem.quantity || rawItem.extra_qty || rawItem.extraQty || rawItem.rolls || 0);

    const normKey = (meta.itemCode ? meta.itemCode.toLowerCase() : rawName.toLowerCase());

    if (!itemsMap.has(normKey)) {
      itemsMap.set(normKey, {
        key: normKey,
        materialId: meta.materialId,
        itemCode: meta.itemCode || 'ST-MISC',
        materialName: rawName,
        category: meta.category,
        unit: meta.unit,
        location: meta.location,
        imageUrl: meta.imageUrl,
        quantity: 0,
        rate: rate,
        totalCost: 0,
        costPerPiece: 0,
        slips: []
      });
    }

    const entry = itemsMap.get(normKey);
    entry.quantity += qty;
    if (rate > 0 && entry.rate === 0) {
      entry.rate = rate;
    }
    entry.slips.push({
      voucherId: slipMeta.voucherId,
      source: slipMeta.source,
      date: slipMeta.date,
      issuer: slipMeta.issuer,
      receiver: slipMeta.receiver,
      receiverDept: slipMeta.receiverDept,
      qty: qty,
      unit: meta.unit,
      remarks: slipMeta.remarks || ''
    });
  };

  // Process issue_logs
  issueLogs.forEach(l => {
    const slipId = String(l.id || '');
    if (realMiParentBills.has(slipId.toLowerCase())) {
      return;
    }

    let mats = [];
    try { mats = typeof l.materials === 'string' ? JSON.parse(l.materials) : (l.materials || []); } catch (_) { }
    if (!Array.isArray(mats)) mats = [mats];

    mats.forEach(m => {
      addItemToCosting(m, {
        voucherId: slipId,
        source: l.isReissue ? 'Re-Issue' : (l.isReturn ? 'Return' : (l.category || 'Store Issue')),
        date: l.date || '—',
        issuer: l.personName || 'Store Admin',
        receiver: l.receiverName || '—',
        receiverDept: l.receiverDept || 'Production',
        remarks: ''
      });
    });
  });

  // Process extra_material_issues
  extraIssues.forEach(ex => {
    let items = [];
    if (typeof ex.items_payload === 'string') {
      try { items = JSON.parse(ex.items_payload); } catch (_) { }
    }
    if (Array.isArray(items) && items.length > 0) {
      items.forEach(it => {
        addItemToCosting(it, {
          voucherId: ex.voucher_id || `EMI-${ex.id}`,
          source: 'Extra Material Issue',
          date: ex.issue_date || ex.created_at || '—',
          issuer: ex.issuer_name || 'Store Admin',
          receiver: ex.receiver_name || '—',
          receiverDept: ex.receiver_dept || 'Production',
          remarks: ex.reason || ex.remarks || ''
        });
      });
    } else {
      addItemToCosting({
        materialId: ex.material_id,
        materialName: ex.material_name || ex.bom_item_name,
        qty: Number(ex.extra_qty || ex.base_qty || 0),
        unit: ex.unit || 'PCS',
        category: ex.category || 'Extra Accessory'
      }, {
        voucherId: ex.voucher_id || `EMI-${ex.id}`,
        source: 'Extra Material Issue',
        date: ex.issue_date || ex.created_at || '—',
        issuer: ex.issuer_name || 'Store Admin',
        receiver: ex.receiver_name || '—',
        receiverDept: ex.receiver_dept || 'Production',
        remarks: ex.reason || ex.remarks || ''
      });
    }
  });

  // Process elastic_issue
  elasticIssues.forEach(el => {
    const isOther = String(el.slip_no || '').toLowerCase().startsWith('other');
    const isTape = String(el.slip_no || '').toLowerCase().startsWith('tape');
    const matName = isOther ? (el.otherMaterialName || 'Other Accessory') : (isTape ? 'Drawcord Tape' : (el.elasticWidth ? `Elastic ${el.elasticWidth}` : 'Elastic Waistband'));
    const qty = Number(el.total_elastic_mtr || el.total_tape_mtr || el.rolls || el.quantity || 1);
    const unit = (el.total_elastic_mtr || el.total_tape_mtr) ? 'Mtr' : 'Roll';

    addItemToCosting({
      materialName: matName,
      qty: qty,
      unit: unit,
      category: isOther ? 'Other Accessory' : (isTape ? 'Tape' : 'Elastic')
    }, {
      voucherId: el.slip_no || `ELASTIC-${el.id}`,
      source: isTape ? 'Tape Issue' : (isOther ? 'Other Issue' : 'Elastic Issue'),
      date: el.issue_date || el.created_at || '—',
      issuer: el.issuer_name || 'Store Admin',
      receiver: el.receiver_name || '—',
      receiverDept: 'Cutting / Stitching Floor',
      remarks: el.remarks || ''
    });
  });

  // Process bone_issue
  boneIssues.forEach(b => {
    const isTape = String(b.style || '').toLowerCase().includes('tape');
    const matName = isTape ? 'Drawcord Tape Roll' : (b.style ? `Bone Pocketing (${b.style})` : 'Bone Pocketing Roll');
    const qty = Number(b.quantity || b.rolls || 1);

    addItemToCosting({
      materialName: matName,
      qty: qty,
      unit: 'Roll',
      category: isTape ? 'Tape' : 'Bone'
    }, {
      voucherId: b.slip_no || `BONE-${b.id}`,
      source: isTape ? 'Tape Issue' : 'Bone Issue',
      date: b.issue_date || b.created_at || '—',
      issuer: b.issuer_name || 'Store Admin',
      receiver: b.receiver_name || '—',
      receiverDept: 'Cutting Floor',
      remarks: b.remarks || ''
    });
  });

  // Process zip orders
  zipRows.forEach(z => {
    if (z.Total_Cost && Number(z.Total_Cost) > 0) {
      const zipCost = Number(z.Total_Cost);
      const zipQty = Number(z.Total_Pieces || cuttingQty || 1);
      const zipRate = zipQty > 0 ? (zipCost / zipQty) : zipCost;
      addItemToCosting({
        materialName: `Zipper (${z.Garment_Type || 'PO Order'})`,
        qty: zipQty,
        unit: 'Pcs',
        rate: zipRate,
        category: 'Zipper'
      }, {
        voucherId: `ZIP-PO-${z.id}`,
        source: 'Zip PO Order',
        date: z.Issue_Date || z.Saved_At || '—',
        issuer: z.Supervisor || 'Store Admin',
        receiver: 'Production',
        receiverDept: 'Stitching',
        remarks: `Zip PO Cost: ₹${zipCost}`
      });
    }
  });

  // Compute totals and per garment piece cost
  const items = Array.from(itemsMap.values());
  let totalAccessoryCost = 0;
  let totalIssuedUnits = 0;

  for (const item of items) {
    item.quantity = Math.round(item.quantity * 100) / 100;
    try {
      const fcfs = await calculateFcfsCostForIssue(item.itemCode || item.materialId || item.materialName, item.quantity);
      if (fcfs && fcfs.totalCost > 0) {
        item.totalCost = fcfs.totalCost;
        item.rate = fcfs.effectiveRate || item.rate;
        item.fcfsBreakdown = fcfs.breakdown;
        item.hasMultipleTiers = fcfs.hasMultipleTiers;
        item.fcfsTiers = fcfs.tiers;
      } else {
        item.totalCost = Math.round((item.quantity * item.rate) * 100) / 100;
        item.fcfsBreakdown = `${item.quantity.toLocaleString()} @ ₹${item.rate}`;
        item.hasMultipleTiers = false;
      }
    } catch (_) {
      item.totalCost = Math.round((item.quantity * item.rate) * 100) / 100;
      item.fcfsBreakdown = `${item.quantity.toLocaleString()} @ ₹${item.rate}`;
      item.hasMultipleTiers = false;
    }

    item.costPerPiece = cuttingQty > 0 ? Math.round((item.totalCost / cuttingQty) * 1000) / 1000 : 0;
    totalAccessoryCost += item.totalCost;
    totalIssuedUnits += item.quantity;
  }

  totalAccessoryCost = Math.round(totalAccessoryCost * 100) / 100;
  const costPerGarmentPiece = cuttingQty > 0 ? Math.round((totalAccessoryCost / cuttingQty) * 1000) / 1000 : 0;

  return {
    lot: lotInfo,
    items: items,
    summary: {
      lotNo: cleanLot,
      cuttingQty: cuttingQty,
      totalItemsCount: items.length,
      totalIssuedUnits: Math.round(totalIssuedUnits * 100) / 100,
      totalAccessoryCost: totalAccessoryCost,
      costPerGarmentPiece: costPerGarmentPiece
    }
  };
};

// ── Cone Item Codes Database Operations ───────────────────────────────────────

/**
 * Fetch all Cone Item Codes ordered by ID descending (latest first)
 */
export const getConeItemCodesSql = async () => {
  const [rows] = await pool.execute('SELECT * FROM cone_item_codes ORDER BY id DESC');
  return rows || [];
};

/**
 * Add or upsert a Cone Item Code
 * If cone_item_code is omitted, auto-generates sequential CN00001, CN00002...
 */
export const addConeItemCodeSql = async ({
  cone_item_code,
  item_name,
  cone_no,
  shade = '',
  unit = 'CONE',
  brand = '',
  rate = 0,
  remarks = ''
}) => {
  let finalCode = cone_item_code ? String(cone_item_code).trim().toUpperCase() : '';

  // Auto-generate sequential CN00001 format if code not explicitly provided
  if (!finalCode) {
    try {
      const [maxRows] = await pool.execute(`
        SELECT cone_item_code FROM cone_item_codes 
        WHERE cone_item_code REGEXP '^CN[0-9]+$' 
        ORDER BY CAST(SUBSTRING(cone_item_code, 3) AS UNSIGNED) DESC LIMIT 1
      `);
      if (maxRows && maxRows.length > 0) {
        const match = maxRows[0].cone_item_code.match(/^CN(\d+)$/i);
        const nextNum = match ? parseInt(match[1], 10) + 1 : 1;
        finalCode = `CN${String(nextNum).padStart(5, '0')}`;
      } else {
        const [countRows] = await pool.execute('SELECT COUNT(*) as cnt FROM cone_item_codes');
        const count = countRows[0]?.cnt || 0;
        finalCode = `CN${String(count + 1).padStart(5, '0')}`;
      }
    } catch (_) {
      finalCode = `CN${String(Date.now()).slice(-5)}`;
    }
  }

  const [res] = await pool.execute(
    `INSERT INTO cone_item_codes (cone_item_code, item_name, cone_no, shade, unit, brand, rate, remarks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       item_name = VALUES(item_name),
       cone_no = VALUES(cone_no),
       shade = VALUES(shade),
       unit = VALUES(unit),
       brand = VALUES(brand),
       rate = VALUES(rate),
       remarks = VALUES(remarks)`,
    [
      finalCode,
      String(item_name).trim(),
      String(cone_no || '').trim(),
      String(shade || '').trim(),
      String(unit || 'CONE').trim().toUpperCase(),
      String(brand || '').trim(),
      parseFloat(rate) || 0,
      String(remarks || '').trim()
    ]
  );

  // Sync into cone_materials and material_detail_cone
  try {
    const matName = `${String(item_name).trim()}${cone_no ? ' — ' + String(cone_no).trim() : ''}${shade ? ' (Shade: ' + String(shade).trim() + ')' : ''}`;
    await pool.execute(
      `INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
       VALUES (?, ?, 'CONE', ?)
       ON DUPLICATE KEY UPDATE cone_material_name = VALUES(cone_material_name)`,
      [finalCode, matName, String(remarks || brand || '').trim()]
    );
    await pool.execute(
      `INSERT IGNORE INTO material_detail_cone (cone_item_code, total_purchased_pcs, total_issued_pcs, total_returned_pcs, available_cone_pcs)
       VALUES (?, 0, 0, 0, 0)`,
      [finalCode]
    );
  } catch (errSync) {
    // Non-blocking sync
  }

  return {
    id: res.insertId || res.id,
    cone_item_code: finalCode,
    item_name: String(item_name).trim(),
    cone_no: String(cone_no || '').trim(),
    shade: String(shade || '').trim(),
    unit: String(unit || 'CONE').trim().toUpperCase(),
    brand: String(brand || '').trim(),
    rate: parseFloat(rate) || 0,
    remarks: String(remarks || '').trim()
  };
};

/**
 * Update an existing Cone Item Code by ID
 */
export const updateConeItemCodeSql = async (id, {
  cone_item_code,
  item_name,
  cone_no,
  shade,
  unit = 'CONE',
  brand,
  rate,
  remarks
}) => {
  const [existing] = await pool.execute('SELECT * FROM cone_item_codes WHERE id = ? LIMIT 1', [String(id)]);
  if (!existing || existing.length === 0) {
    throw new Error(`Cone item code with ID ${id} not found`);
  }
  const current = existing[0];
  const newCode = cone_item_code ? String(cone_item_code).trim().toUpperCase() : current.cone_item_code;
  const newName = item_name !== undefined ? String(item_name).trim() : current.item_name;
  const newConeNo = cone_no !== undefined ? String(cone_no).trim() : current.cone_no;
  const newShade = shade !== undefined ? String(shade).trim() : current.shade;
  const newUnit = unit !== undefined ? String(unit).trim().toUpperCase() : current.unit;
  const newBrand = brand !== undefined ? String(brand).trim() : (current.brand || '');
  const newRate = rate !== undefined ? (parseFloat(rate) || 0) : current.rate;
  const newRemarks = remarks !== undefined ? String(remarks).trim() : (current.remarks || '');

  await pool.execute(
    `UPDATE cone_item_codes 
     SET cone_item_code = ?, item_name = ?, cone_no = ?, shade = ?, unit = ?, brand = ?, rate = ?, remarks = ?
     WHERE id = ?`,
    [newCode, newName, newConeNo, newShade, newUnit, newBrand, newRate, newRemarks, current.id]
  );

  try {
    const matName = `${newName}${newConeNo ? ' — ' + newConeNo : ''}${newShade ? ' (Shade: ' + newShade + ')' : ''}`;
    await pool.execute(
      `INSERT INTO cone_materials (cone_item_code, cone_material_name, unit, description)
       VALUES (?, ?, 'CONE', ?)
       ON DUPLICATE KEY UPDATE cone_material_name = VALUES(cone_material_name)`,
      [newCode, matName, newRemarks || newBrand || '']
    );
  } catch (_) { }

  return {
    id: current.id,
    cone_item_code: newCode,
    item_name: newName,
    cone_no: newConeNo,
    shade: newShade,
    unit: newUnit,
    brand: newBrand,
    rate: newRate,
    remarks: newRemarks
  };
};

/**
 * Delete a Cone Item Code by ID
 */
export const deleteConeItemCodeSql = async (id) => {
  const [existing] = await pool.execute('SELECT * FROM cone_item_codes WHERE id = ? LIMIT 1', [String(id)]);
  if (!existing || existing.length === 0) {
    throw new Error(`Cone item code with ID ${id} not found`);
  }
  await pool.execute('DELETE FROM cone_item_codes WHERE id = ?', [String(id)]);
  return { success: true, deletedCode: existing[0].cone_item_code };
};

/**
 * Bulk add Cone Item Codes (e.g., CSV/Excel import)
 */
export const bulkAddConeItemCodesSql = async (items = []) => {
  if (!Array.isArray(items) || items.length === 0) return { success: true, inserted: 0 };
  let count = 0;
  for (const it of items) {
    if (it.item_name && String(it.item_name).trim()) {
      await addConeItemCodeSql(it);
      count++;
    }
  }
  return { success: true, inserted: count };
};

/**
 * Resequence Cone Item Codes into strict sequential CN00001, CN00002...
 */
export const resequenceConeItemCodesSql = async () => {
  const [rows] = await pool.execute('SELECT * FROM cone_item_codes ORDER BY id ASC');
  if (!rows || rows.length === 0) {
    return { count: 0, updatedCount: 0, coneItemCodes: [] };
  }
  for (let i = 0; i < rows.length; i++) {
    const newCode = `CN${String(i + 1).padStart(5, '0')}`;
    await pool.execute('UPDATE cone_item_codes SET cone_item_code = ? WHERE id = ?', [newCode, rows[i].id]);
  }
  const [updated] = await pool.execute('SELECT * FROM cone_item_codes ORDER BY id DESC');
  return { count: rows.length, coneItemCodes: updated };
};

let _zipDoriTableReady = false;
const ensureZipDoriIssuesTable = async () => {
  if (_zipDoriTableReady) return;
  await pool.execute(`
    CREATE TABLE IF NOT EXISTS zip_dori_issues (
      id INT AUTO_INCREMENT PRIMARY KEY,
      slip_no VARCHAR(60) UNIQUE,
      po_type VARCHAR(20) NOT NULL,
      po_number VARCHAR(100),
      order_id INT,
      lot_number VARCHAR(60),
      version VARCHAR(20),
      garment_type VARCHAR(120),
      style VARCHAR(160),
      fabric VARCHAR(160),
      supplier_name VARCHAR(160),
      receiver_name VARCHAR(160) NOT NULL,
      department VARCHAR(120),
      issued_by VARCHAR(120),
      issue_date VARCHAR(40),
      pieces_issued DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_po_pieces DECIMAL(12,2) DEFAULT 0,
      placements_summary TEXT,
      remarks TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  _zipDoriTableReady = true;
};

export const getAllZipDoriIssues = async () => {
  await ensureZipDoriIssuesTable();
  const [rows] = await pool.execute('SELECT * FROM zip_dori_issues ORDER BY id DESC');
  return rows;
};

export const createZipDoriIssue = async (data) => {
  await ensureZipDoriIssuesTable();
  const [maxRows] = await pool.execute('SELECT COALESCE(MAX(id), 0) AS maxId FROM zip_dori_issues');
  const nextSeq = Number(maxRows?.[0]?.maxId || 0) + 1;
  const slipNo = (data.slip_no && String(data.slip_no).trim())
    ? String(data.slip_no).trim()
    : `ZD-ISS-${String(nextSeq).padStart(4, '0')}`;

  const params = [
    slipNo,
    String(data.po_type || 'ZIP').toUpperCase(),
    data.po_number || '',
    data.order_id ? Number(data.order_id) : null,
    data.lot_number || '',
    data.version || '',
    data.garment_type || '',
    data.style || '',
    data.fabric || '',
    data.supplier_name || '',
    String(data.receiver_name || '').trim(),
    data.department || '',
    data.issued_by || '',
    data.issue_date || new Date().toISOString().slice(0, 10),
    Number(data.pieces_issued) || 0,
    Number(data.total_po_pieces) || 0,
    data.placements_summary || '',
    data.remarks || ''
  ];

  const [result] = await pool.execute(
    `INSERT INTO zip_dori_issues (
      slip_no, po_type, po_number, order_id, lot_number, version,
      garment_type, style, fabric, supplier_name, receiver_name,
      department, issued_by, issue_date, pieces_issued, total_po_pieces,
      placements_summary, remarks
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params
  );

  const [created] = await pool.execute('SELECT * FROM zip_dori_issues WHERE id = ?', [result.insertId]);
  return created[0];
};

export const deleteZipDoriIssue = async (id) => {
  await ensureZipDoriIssuesTable();
  await pool.execute('DELETE FROM zip_dori_issues WHERE id = ?', [id]);
  return { deleted: true, id };
};

// ── Export pool as default ────────────────────────────────────────────────────
export default pool;




