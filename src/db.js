const Database = require('better-sqlite3');
const path = require('path');
const { app } = require('electron');
const fs = require('fs');

let db = null;

function dbPath() {
  const dir = app.getPath('userData');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'ultra.db');
}

function init() {
  db = new Database(dbPath());
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      name TEXT,
      localAddress TEXT,
      interfaceIndex INTEGER,
      enabled INTEGER DEFAULT 1,
      capKbps INTEGER DEFAULT 0,
      lastSpeed REAL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS downloads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      filename TEXT,
      savePath TEXT,
      totalSize INTEGER DEFAULT 0,
      downloaded INTEGER DEFAULT 0,
      status TEXT DEFAULT 'queued',
      connections INTEGER DEFAULT 1,
      createdAt INTEGER,
      updatedAt INTEGER,
      error TEXT,
      etag TEXT,
      lastModified TEXT,
      acceptRanges INTEGER DEFAULT 0,
      partsDir TEXT,
      activeMs INTEGER DEFAULT 0,
      finishedAt INTEGER
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      downloadId INTEGER,
      idx INTEGER,
      start INTEGER,
      end INTEGER,
      downloaded INTEGER DEFAULT 0,
      connectionId TEXT,
      status TEXT DEFAULT 'pending',
      FOREIGN KEY(downloadId) REFERENCES downloads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS torrents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      infoHash TEXT UNIQUE,
      name TEXT,
      saveDir TEXT,
      totalSize INTEGER DEFAULT 0,
      downloaded INTEGER DEFAULT 0,
      uploaded INTEGER DEFAULT 0,
      progress REAL DEFAULT 0,
      downKbps REAL DEFAULT 0,
      upKbps REAL DEFAULT 0,
      peers INTEGER DEFAULT 0,
      seeds INTEGER DEFAULT 0,
      pieces INTEGER DEFAULT 0,
      piecesTotal INTEGER DEFAULT 0,
      state TEXT DEFAULT 'queued',
      files TEXT DEFAULT '',
      error TEXT,
      createdAt INTEGER,
      updatedAt INTEGER,
      finishedAt INTEGER,
      seeding INTEGER DEFAULT 1,
      ratioLimit REAL DEFAULT 0
    );
  `);
  // Part files used to always live next to the destination file; the folder is
  // now configurable, so each download records where its own parts are kept.
  const cols = db.prepare('PRAGMA table_info(downloads)').all().map((c) => c.name);
  if (!cols.includes('partsDir')) {
    db.exec('ALTER TABLE downloads ADD COLUMN partsDir TEXT');
    const legacy = db.prepare('SELECT id, savePath FROM downloads WHERE savePath IS NOT NULL').all();
    const upd = db.prepare('UPDATE downloads SET partsDir=? WHERE id=?');
    db.transaction(() => {
      for (const r of legacy) upd.run(path.join(path.dirname(r.savePath), '.ud-parts', String(r.id)), r.id);
    })();
  }
  if (!cols.includes('activeMs')) db.exec('ALTER TABLE downloads ADD COLUMN activeMs INTEGER DEFAULT 0');
  // Time actually spent transferring (pauses excluded) and when it finished.
  if (!cols.includes('finishedAt')) db.exec('ALTER TABLE downloads ADD COLUMN finishedAt INTEGER');
  // Torrent speed limits and the richer uTorrent-style status fields were
  // added after the first torrent build, so existing databases get them here.
  const torrentCols = db.prepare('PRAGMA table_info(torrents)').all().map((c) => c.name);
  const torrentAdditions = {
    uploadLimitKbps: 'INTEGER DEFAULT 0',
    downloadLimitKbps: 'INTEGER DEFAULT 0',
    etaSeconds: 'INTEGER DEFAULT -1',
    totalDone: 'INTEGER DEFAULT 0',
    totalWantedDone: 'INTEGER DEFAULT 0',
    allTimeUpload: 'INTEGER DEFAULT 0',
    allTimeDownload: 'INTEGER DEFAULT 0',
    currentTracker: "TEXT DEFAULT ''",
    nextAnnounceSec: 'INTEGER DEFAULT 0',
    numComplete: 'INTEGER DEFAULT -1',
    numIncomplete: 'INTEGER DEFAULT -1',
    listPeers: 'INTEGER DEFAULT 0',
    distributedCopies: 'REAL DEFAULT 0',
    numConnections: 'INTEGER DEFAULT 0',
    numUploads: 'INTEGER DEFAULT 0',
    activeSeconds: 'INTEGER DEFAULT 0',
    seedingSeconds: 'INTEGER DEFAULT 0',
    // Payload rates exclude protocol overhead, so they can stay under a cap
    // while the total (wire) rate shown elsewhere is higher.
    uploadPayloadKbps: 'REAL DEFAULT 0',
    downloadPayloadKbps: 'REAL DEFAULT 0'
  };
  for (const [name, type] of Object.entries(torrentAdditions)) {
    if (!torrentCols.includes(name)) db.exec(`ALTER TABLE torrents ADD COLUMN ${name} ${type}`);
  }
  // default settings
  const defaults = {
    downloadDir: path.join(app.getPath('downloads'), 'UltraDownloader'),
    // Empty means "keep the temporary chunk files next to the download".
    tempDir: '',
    maxConcurrentJobs: '3',
    chunkSizeMB: '32',
    // Big chunks keep a TLS connection alive for ~a minute instead of ~1s,
    // which cuts handshake/TCP-slow-start churn on long transfers.
    maxChunkSizeMB: '512',
    targetStreams: '4',
    maxStreamsPerConnection: '32',
    maxConnectionsPerDownload: '4',
    globalSpeedLimitKbps: '0',
    speedUnit: 'mbps',
    // 1.2.0 enables the Firefox bridge; 1.1.0 shipped it disabled.
    browserBridgeEnabled: '1',
    autoCheckUpdates: '1',
    startWithWindows: '0',
    autoStartPromptShown: '0',
    updateSkipVersion: '',
    updateLastCheck: '',
    extensionPromptShown: '0',
    updateBannerDismissed: '',
    pendingWhatsNewVersion: '',
    whatsNewShownVersion: '',
    // Torrent engine. An empty torrentSaveDir means "use downloadDir".
    torrentSaveDir: '',
    torrentMaxActive: '2',
    torrentPort: '6881',
    torrentUploadLimitKbps: '0',
    torrentDownloadLimitKbps: '0',
    // Unit shown in the torrent limit fields (storage stays kbps).
    torrentLimitUnit: 'kb',
    torrentSeeding: '1',
    torrentRatioLimit: '0',
    torrentUseAdapters: '1'
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);
  // One-off migration: earlier builds shipped a 64 MB chunk ceiling.
  if (!db.prepare("SELECT value FROM settings WHERE key='mig_chunk512'").get()) {
    db.prepare("UPDATE settings SET value='512' WHERE key='maxChunkSizeMB' AND value='64'").run();
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('mig_chunk512','1')").run();
  }
  // 1.1.0 wrote browserBridgeEnabled=0. 1.2.0 turns the bridge on once for
  // existing installs as well as new ones.
  if (!db.prepare("SELECT value FROM settings WHERE key='mig_bridge_enabled'").get()) {
    db.prepare("UPDATE settings SET value='1' WHERE key='browserBridgeEnabled'").run();
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('mig_bridge_enabled','1')").run();
  }
}

function getSettings() {
  const rows = db.prepare('SELECT key,value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}
function setSettings(s) {
  const up = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const tx = db.transaction((obj) => { for (const [k, v] of Object.entries(obj)) up.run(k, String(v)); });
  tx(s);
  return getSettings();
}

function listDownloads() {
  return db.prepare('SELECT * FROM downloads ORDER BY id DESC').all();
}
function getDownload(id) { return db.prepare('SELECT * FROM downloads WHERE id=?').get(id); }
function createDownload(d) {
  const info = db.prepare(`INSERT INTO downloads(url,filename,savePath,totalSize,status,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)`)
    .run(d.url, d.filename, d.savePath, d.totalSize || 0, 'queued', Date.now(), Date.now());
  return info.lastInsertRowid;
}
function updateDownload(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const set = keys.map(k => `${k}=?`).join(',');
  try {
    db.prepare(`UPDATE downloads SET ${set}, updatedAt=? WHERE id=?`).run(...keys.map(k => patch[k]), Date.now(), id);
  } catch (e) {
    console.error('updateDownload err', id, JSON.stringify(patch), e.message);
    throw e;
  }
}
function deleteDownload(id) {
  // Remove the chunk rows and the download together: a crash between the two
  // statements must never leave orphaned ranges behind.
  db.transaction(() => {
    db.prepare('DELETE FROM chunks WHERE downloadId=?').run(id);
    db.prepare('DELETE FROM downloads WHERE id=?').run(id);
  })();
}
function getChunks(downloadId) { return db.prepare('SELECT * FROM chunks WHERE downloadId=? ORDER BY idx').all(downloadId); }
function replaceChunks(downloadId, chunks) {
  db.prepare('DELETE FROM chunks WHERE downloadId=?').run(downloadId);
  const ins = db.prepare('INSERT INTO chunks(downloadId,idx,start,end,downloaded,connectionId,status) VALUES(?,?,?,?,?,?,?)');
  const tx = db.transaction((arr) => { for (const c of arr) ins.run(downloadId, c.idx, c.start, c.end, c.downloaded || 0, c.connectionId || null, c.status || 'pending'); });
  tx(chunks);
}
function updateChunk(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const set = keys.map(k => `${k}=?`).join(',');
  try {
    db.prepare(`UPDATE chunks SET ${set} WHERE id=?`).run(...keys.map(k => patch[k]), id);
  } catch (e) {
    console.error('updateChunk err', id, JSON.stringify(patch), e.message);
    throw e;
  }
}

function listTorrents() { return db.prepare('SELECT * FROM torrents ORDER BY id DESC').all(); }
function getTorrent(id) { return db.prepare('SELECT * FROM torrents WHERE id=?').get(id); }
function getTorrentByHash(infoHash) { return db.prepare('SELECT * FROM torrents WHERE infoHash=?').get(infoHash); }
function createTorrent(t) {
  const info = db.prepare(`INSERT INTO torrents(source,infoHash,name,saveDir,totalSize,downloaded,uploaded,progress,downKbps,upKbps,uploadPayloadKbps,downloadPayloadKbps,peers,seeds,pieces,piecesTotal,state,files,error,createdAt,updatedAt,finishedAt,seeding,ratioLimit,uploadLimitKbps,downloadLimitKbps,etaSeconds,totalDone,totalWantedDone,allTimeUpload,allTimeDownload,currentTracker,nextAnnounceSec,numComplete,numIncomplete,listPeers,distributedCopies,numConnections,numUploads,activeSeconds,seedingSeconds)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    t.source, t.infoHash || null, t.name || '', t.saveDir || '', t.totalSize || 0, t.downloaded || 0,
    t.uploaded || 0, t.progress || 0, t.downKbps || 0, t.upKbps || 0,
    t.uploadPayloadKbps || 0, t.downloadPayloadKbps || 0, t.peers || 0, t.seeds || 0,
    t.pieces || 0, t.piecesTotal || 0, t.state || 'queued', t.files || '', t.error || null,
    Date.now(), Date.now(), t.finishedAt || null, t.seeding == null ? 1 : (t.seeding ? 1 : 0),
    t.ratioLimit || 0, t.uploadLimitKbps || 0, t.downloadLimitKbps || 0,
    t.etaSeconds == null ? -1 : t.etaSeconds, t.totalDone || 0, t.totalWantedDone || 0,
    t.allTimeUpload || 0, t.allTimeDownload || 0, t.currentTracker || '',
    t.nextAnnounceSec || 0, t.numComplete == null ? -1 : t.numComplete,
    t.numIncomplete == null ? -1 : t.numIncomplete, t.listPeers || 0,
    t.distributedCopies || 0, t.numConnections || 0, t.numUploads || 0,
    t.activeSeconds || 0, t.seedingSeconds || 0);
  return info.lastInsertRowid;
}
function updateTorrent(id, patch) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const set = keys.map(k => `${k}=?`).join(',');
  try {
    db.prepare(`UPDATE torrents SET ${set}, updatedAt=? WHERE id=?`).run(...keys.map(k => patch[k]), Date.now(), id);
  } catch (e) {
    console.error('updateTorrent err', id, JSON.stringify(patch), e.message);
    throw e;
  }
}
function deleteTorrent(id) { db.prepare('DELETE FROM torrents WHERE id=?').run(id); }

function listConnections() { return db.prepare('SELECT * FROM connections').all(); }
function upsertConnection(c) {
  db.prepare(`INSERT INTO connections(id,name,localAddress,interfaceIndex,enabled,capKbps,lastSpeed) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name, localAddress=excluded.localAddress, interfaceIndex=excluded.interfaceIndex`).run(
    c.id, c.name, c.localAddress, c.interfaceIndex, c.enabled ? 1 : 0, c.capKbps || 0, c.lastSpeed || 0);
}
function setConnectionEnabled(id, enabled) { db.prepare('UPDATE connections SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id); }
function setConnectionCap(id, cap) { db.prepare('UPDATE connections SET capKbps=? WHERE id=?').run(cap, id); }

module.exports = {
  init, getSettings, setSettings,
  listDownloads, getDownload, createDownload, updateDownload, deleteDownload,
  getChunks, replaceChunks, updateChunk,
  listTorrents, getTorrent, getTorrentByHash, createTorrent, updateTorrent, deleteTorrent,
  listConnections, upsertConnection, setConnectionEnabled, setConnectionCap
};
