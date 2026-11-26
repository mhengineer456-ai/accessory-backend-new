import crypto from 'crypto';
import { pool } from './db.js';

/**
 * Parse a Google Sheet URL or ID from env (zip_google_sheet) into a CSV export URL.
 */
function buildZipCsvExportUrl(rawUrl) {
  const input = String(rawUrl || process.env.zip_google_sheet || process.env.ZIP_GOOGLE_SHEET || '').trim();
  if (!input) {
    throw new Error('Missing zip_google_sheet environment variable.');
  }
  const idMatch = input.match(/\/d\/([a-zA-Z0-9_-]+)/);
  const sheetId = idMatch ? idMatch[1] : input;
  const gidMatch = input.match(/[?&#]gid=([0-9]+)/);
  const gid = gidMatch ? gidMatch[1] : '0';
  return `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
}

/**
 * RFC-4180 compliant CSV parser handling quoted fields, escaped "" quotes, and embedded newlines.
 */
function parseCsvRows(csvText) {
  const rows = [];
  let currentRow = [];
  let currentVal = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentVal += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentVal += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentVal);
        currentVal = '';
      } else if (ch === '\r' && next === '\n') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        currentRow.push(currentVal);
        rows.push(currentRow);
        currentRow = [];
        currentVal = '';
      } else {
        currentVal += ch;
      }
    }
  }

  if (currentVal.length > 0 || currentRow.length > 0) {
    currentRow.push(currentVal);
    rows.push(currentRow);
  }

  return rows;
}

export async function ensureOldZipTable() {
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
}

/**
 * Sync Old Zip records from Google Sheet (env: zip_google_sheet) into MySQL `old_zip` table.
 * Checks `update_at` / `updated_at` and `row_hash` so only new or updated records are written.
 */
export async function syncOldZipFromGoogleSheet(options = {}) {
  await ensureOldZipTable();

  const csvUrl = buildZipCsvExportUrl(options.sheetUrl);
  console.log('[Old Zip Sync] Fetching Old Zip records from configured Google Sheet...');

  const res = await fetch(csvUrl);
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Failed to fetch Zip Google Sheet: HTTP ${res.status} - ${errText.slice(0, 150)}`);
  }

  const csvText = await res.text();
  const rows = parseCsvRows(csvText);

  if (rows.length < 2) {
    return {
      success: true,
      totalInSheet: 0,
      insertedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      syncedAt: new Date().toISOString()
    };
  }

  const headers = rows[0].map(h => String(h || '').trim());
  const colIdx = (...candidates) => {
    for (const c of candidates) {
      const idx = headers.findIndex(h => h.toLowerCase() === c.toLowerCase());
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const iTimestamp = colIdx('Timestamp');
  const iLot = colIdx('Lot Number', 'Lot_Number', 'Lot No');
  const iGarment = colIdx('Garment Type', 'Garment_Type');
  const iStyle = colIdx('Style');
  const iFabric = colIdx('Fabric');
  const iTotalPcs = colIdx('Total Pieces', 'Total_Pieces');
  const iIssueDate = colIdx('Issue Date', 'Issue_Date');
  const iSupervisor = colIdx('Supervisor');
  const iZipSel = colIdx('Zip Selections', 'Zip_Selections');
  const iPlacements = colIdx('Selected Placements', 'Selected_Placements');
  const iPlacementQty = colIdx('Placement Quantities', 'Placement_Quantities');
  const iPlacementTypes = colIdx('Placement Zip Types', 'Placement_Zip_Types');
  const iTotalCost = colIdx('Total Cost (₹)', 'Total Cost', 'Total_Cost');
  const iColorBreakdown = colIdx('Color Breakdown', 'Color_Breakdown');
  const iZipReq = colIdx('Zip Requirements', 'Zip_Requirements');
  const iPdfDate = colIdx('PDF Generated Date', 'PDF_Generated_Date');
  const iGatePerson = colIdx('Gate Entry Person', 'Gate_Entry_Person');
  const iGateDate = colIdx('Gate Entry Date', 'Gate_Entry_Date');
  const iMatRecBy = colIdx('Material Received By', 'Material_Received_By');
  const iMatRecDate = colIdx('Material Received Date', 'Material_Received_Date');
  const iSupplier = colIdx('Supplier Name', 'Supplier_Name');
  const iMatEntryDate = colIdx('Material Entry Date', 'Material_Entry_Date');
  const iApprovalId = colIdx('Approval ID', 'Approval_ID');
  const iApprovalStatus = colIdx('Approval Status', 'Approval_Status');
  const iApprovalReqDate = colIdx('Approval Request Date', 'Approval_Request_Date');
  const iApprovalDecDate = colIdx('Approval Decision Date', 'Approval_Decision_Date');
  const iApprovedBy = colIdx('Approved By', 'Approved_By');
  const iApproverComments = colIdx('Approver Comments', 'Approver_Comments');
  const iApprovalLink = colIdx('Approval Link', 'Approval_Link');
  const iUpdateAt = colIdx('update_at', 'updated_at', 'Updated At', 'Update At');

  // Load existing hashes from DB to detect only new / modified rows
  const [existingRows] = await pool.query('SELECT record_key, row_hash, sheet_updated_at FROM old_zip');
  const existingMap = new Map();
  for (const er of existingRows) {
    existingMap.set(er.record_key, {
      row_hash: er.row_hash,
      sheet_updated_at: er.sheet_updated_at || ''
    });
  }

  const getCell = (row, idx) => (idx >= 0 && row[idx] !== undefined ? String(row[idx]).trim() : '');
  const occurrenceCounter = new Map();

  const toUpsert = [];
  let insertedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let totalInSheet = 0;

  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every(cell => !String(cell || '').trim())) continue;

    const lotNumber = getCell(row, iLot);
    if (!lotNumber) continue;

    totalInSheet++;

    const timestamp = getCell(row, iTimestamp);
    const supervisor = getCell(row, iSupervisor);
    const style = getCell(row, iStyle);
    const garmentType = getCell(row, iGarment);
    const fabric = getCell(row, iFabric);
    const totalPiecesRaw = parseInt(getCell(row, iTotalPcs).replace(/,/g, ''), 10);
    const totalPieces = Number.isFinite(totalPiecesRaw) ? totalPiecesRaw : 0;
    const issueDate = getCell(row, iIssueDate);
    const zipSelections = getCell(row, iZipSel);
    const selectedPlacements = getCell(row, iPlacements);
    const placementQuantities = getCell(row, iPlacementQty);
    const placementZipTypes = getCell(row, iPlacementTypes);
    const totalCost = getCell(row, iTotalCost);
    const colorBreakdown = getCell(row, iColorBreakdown);
    const zipRequirements = getCell(row, iZipReq);
    const pdfGeneratedDate = getCell(row, iPdfDate);
    const gateEntryPerson = getCell(row, iGatePerson);
    const gateEntryDate = getCell(row, iGateDate);
    const materialReceivedBy = getCell(row, iMatRecBy);
    const materialReceivedDate = getCell(row, iMatRecDate);
    const supplierName = getCell(row, iSupplier);
    const materialEntryDate = getCell(row, iMatEntryDate);
    const approvalId = getCell(row, iApprovalId);
    const approvalStatus = getCell(row, iApprovalStatus);
    const approvalReqDate = getCell(row, iApprovalReqDate);
    const approvalDecDate = getCell(row, iApprovalDecDate);
    const approvedBy = getCell(row, iApprovedBy);
    const approverComments = getCell(row, iApproverComments);
    const approvalLink = getCell(row, iApprovalLink);
    const sheetUpdatedAt =
      getCell(row, iUpdateAt) || approvalDecDate || materialEntryDate || materialReceivedDate || gateEntryDate || pdfGeneratedDate || timestamp;

    const baseKey = `${lotNumber.toUpperCase()}__${timestamp}__${supervisor.toUpperCase()}`;
    const occ = (occurrenceCounter.get(baseKey) || 0) + 1;
    occurrenceCounter.set(baseKey, occ);
    const recordKey = `${baseKey}__${occ}`.slice(0, 250);

    const payloadFields = [
      recordKey,
      timestamp,
      lotNumber,
      garmentType,
      style,
      fabric,
      totalPieces,
      issueDate,
      supervisor,
      zipSelections,
      selectedPlacements,
      placementQuantities,
      placementZipTypes,
      totalCost,
      colorBreakdown,
      zipRequirements,
      pdfGeneratedDate,
      gateEntryPerson,
      gateEntryDate,
      materialReceivedBy,
      materialReceivedDate,
      supplierName,
      materialEntryDate,
      approvalId,
      approvalStatus,
      approvalReqDate,
      approvalDecDate,
      approvedBy,
      approverComments,
      approvalLink,
      sheetUpdatedAt
    ];

    const rowHash = crypto
      .createHash('sha256')
      .update(payloadFields.map(v => String(v ?? '')).join('|'))
      .digest('hex');

    const prev = existingMap.get(recordKey);
    if (prev && prev.row_hash === rowHash && prev.sheet_updated_at === sheetUpdatedAt) {
      skippedCount++;
      continue;
    }

    if (prev) updatedCount++;
    else insertedCount++;

    toUpsert.push([...payloadFields, rowHash]);
  }

  const CHUNK_SIZE = 100;
  for (let c = 0; c < toUpsert.length; c += CHUNK_SIZE) {
    const chunk = toUpsert.slice(c, c + CHUNK_SIZE);
    const placeholders = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .join(', ');
    const flatValues = chunk.flat();

    const sql = `
      INSERT INTO old_zip (
        record_key, Timestamp, Lot_Number, Garment_Type, Style, Fabric,
        Total_Pieces, Issue_Date, Supervisor, Zip_Selections, Selected_Placements,
        Placement_Quantities, Placement_Zip_Types, Total_Cost, Color_Breakdown,
        Zip_Requirements, PDF_Generated_Date, Gate_Entry_Person, Gate_Entry_Date,
        Material_Received_By, Material_Received_Date, Supplier_Name, Material_Entry_Date,
        Approval_ID, Approval_Status, Approval_Request_Date, Approval_Decision_Date,
        Approved_By, Approver_Comments, Approval_Link, sheet_updated_at, row_hash
      ) VALUES ${placeholders}
      ON DUPLICATE KEY UPDATE
        Timestamp = VALUES(Timestamp),
        Lot_Number = VALUES(Lot_Number),
        Garment_Type = VALUES(Garment_Type),
        Style = VALUES(Style),
        Fabric = VALUES(Fabric),
        Total_Pieces = VALUES(Total_Pieces),
        Issue_Date = VALUES(Issue_Date),
        Supervisor = VALUES(Supervisor),
        Zip_Selections = VALUES(Zip_Selections),
        Selected_Placements = VALUES(Selected_Placements),
        Placement_Quantities = VALUES(Placement_Quantities),
        Placement_Zip_Types = VALUES(Placement_Zip_Types),
        Total_Cost = VALUES(Total_Cost),
        Color_Breakdown = VALUES(Color_Breakdown),
        Zip_Requirements = VALUES(Zip_Requirements),
        PDF_Generated_Date = VALUES(PDF_Generated_Date),
        Gate_Entry_Person = VALUES(Gate_Entry_Person),
        Gate_Entry_Date = VALUES(Gate_Entry_Date),
        Material_Received_By = VALUES(Material_Received_By),
        Material_Received_Date = VALUES(Material_Received_Date),
        Supplier_Name = VALUES(Supplier_Name),
        Material_Entry_Date = VALUES(Material_Entry_Date),
        Approval_ID = VALUES(Approval_ID),
        Approval_Status = VALUES(Approval_Status),
        Approval_Request_Date = VALUES(Approval_Request_Date),
        Approval_Decision_Date = VALUES(Approval_Decision_Date),
        Approved_By = VALUES(Approved_By),
        Approver_Comments = VALUES(Approver_Comments),
        Approval_Link = VALUES(Approval_Link),
        sheet_updated_at = VALUES(sheet_updated_at),
        row_hash = VALUES(row_hash),
        synced_at = CURRENT_TIMESTAMP
    `;

    await pool.query(sql, flatValues);
  }

  console.log(
    `[Old Zip Sync] Total in sheet: ${totalInSheet} | Inserted: ${insertedCount} | Updated: ${updatedCount} | Unchanged/Skipped: ${skippedCount}`
  );

  return {
    success: true,
    totalInSheet,
    insertedCount,
    updatedCount,
    skippedCount,
    syncedAt: new Date().toISOString()
  };
}

/**
 * Fetch all Old Zip records from MySQL `old_zip` table for the frontend.
 */
export async function getOldZipOrders(filter = {}) {
  await ensureOldZipTable();

  const { search = '', limit = 5000, offset = 0 } = filter;
  let whereSql = '';
  const params = [];

  if (search && String(search).trim()) {
    const q = `%${String(search).trim()}%`;
    whereSql = `WHERE (Lot_Number LIKE ? OR Supervisor LIKE ? OR Style LIKE ? OR Garment_Type LIKE ? OR Supplier_Name LIKE ?)`;
    params.push(q, q, q, q, q);
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS totalCount, MAX(updated_at) AS lastUpdatedAt FROM old_zip ${whereSql}`,
    params
  );

  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 5000, 1), 10000);
  const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

  const [rows] = await pool.query(
    `SELECT * FROM old_zip ${whereSql} ORDER BY Issue_Date DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, parsedLimit, parsedOffset]
  );

  const records = rows.map(r => ({
    ...r,
    Cutting_Qty: r.Total_Pieces || 0,
    Date_of_Issue: r.Issue_Date || r.Timestamp || '',
    source: 'old_zip'
  }));

  return {
    success: true,
    totalCount: countRows[0]?.totalCount || 0,
    lastUpdatedAt: countRows[0]?.lastUpdatedAt || null,
    records
  };
}
