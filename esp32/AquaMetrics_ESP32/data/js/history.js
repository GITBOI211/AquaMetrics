/**
 * AquaMetrics Local Storage & IndexedDB Persistence Module
 * Stores real ESP32 consumption readings and system events locally in the browser.
 * Never stores simulated Demo Mode data in production history.
 */
(function (global) {
  'use strict';

  const DB_NAME = 'AquaMetricsDB';
  const DB_VERSION = 1;
  const STORE_READINGS = 'readings';
  const STORE_EVENTS = 'events';

  const LS_READINGS_KEY = 'aquametrics_readings_v1';
  const LS_EVENTS_KEY = 'aquametrics_events_v1';
  const LS_SETTINGS_KEY = 'aquametrics_settings_v3';

  const MAX_LOCAL_READINGS = 2000;
  const MAX_LOCAL_EVENTS = 500;

  let dbPromise = null;

  function openDatabase() {
    if (dbPromise) return dbPromise;
    if (!('indexedDB' in global)) {
      return Promise.resolve(null);
    }

    dbPromise = new Promise((resolve) => {
      try {
        const req = global.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (event) {
          const db = event.target.result;
          if (!db.objectStoreNames.contains(STORE_READINGS)) {
            const readingStore = db.createObjectStore(STORE_READINGS, { keyPath: 'id', autoIncrement: true });
            readingStore.createIndex('timestamp', 'timestamp', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_EVENTS)) {
            const eventStore = db.createObjectStore(STORE_EVENTS, { keyPath: 'id', autoIncrement: true });
            eventStore.createIndex('timestamp', 'timestamp', { unique: false });
          }
        };
        req.onsuccess = function () {
          resolve(req.result);
        };
        req.onerror = function () {
          resolve(null);
        };
      } catch (_err) {
        resolve(null);
      }
    });

    return dbPromise;
  }

  function safeGetLocal(key, fallback) {
    try {
      const raw = global.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_err) {
      return fallback;
    }
  }

  function safeSetLocal(key, value) {
    try {
      global.localStorage.setItem(key, JSON.stringify(value));
    } catch (_err) {
      // Ignore quota errors gracefully
    }
  }

  async function idbAdd(storeName, item) {
    const db = await openDatabase();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        store.add(item);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (_err) {
        resolve(false);
      }
    });
  }

  async function idbGetAll(storeName) {
    const db = await openDatabase();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const store = tx.objectStore(storeName);
        const req = store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve(null);
      } catch (_err) {
        resolve(null);
      }
    });
  }

  async function idbClear(storeName) {
    const db = await openDatabase();
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      } catch (_err) {
        resolve(false);
      }
    });
  }

  async function trimStoreIfNeeded(storeName, maxItems) {
    const db = await openDatabase();
    if (!db) return;
    try {
      const all = await idbGetAll(storeName);
      if (!all || all.length <= maxItems) return;
      const toDelete = all.slice(0, all.length - maxItems);
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const rec of toDelete) {
        if (rec.id !== undefined) store.delete(rec.id);
      }
    } catch (_err) {
      // Ignore trim error
    }
  }

  const HistoryStore = {
    loadSettings(defaults) {
      return Object.assign({}, defaults, safeGetLocal(LS_SETTINGS_KEY, {}));
    },

    saveSettings(settings) {
      safeSetLocal(LS_SETTINGS_KEY, settings);
    },

    async addReading(reading) {
      const record = {
        timestamp: reading.timestamp || Date.now(),
        flowRate: Number(reading.flowRate) || 0,
        totalLitres: Number(reading.totalLitres) || 0,
        deltaLitres: Math.max(0, Number(reading.deltaLitres) || 0),
        status: reading.status || 'NO WATER FLOW',
        leakage: Boolean(reading.leakage),
        valveOpen: Boolean(reading.valveOpen),
        source: reading.source || 'ESP32'
      };

      const savedIdb = await idbAdd(STORE_READINGS, record);
      if (savedIdb) {
        trimStoreIfNeeded(STORE_READINGS, MAX_LOCAL_READINGS);
      }

      // Mirror compact buffer in localStorage as universal fallback
      const list = safeGetLocal(LS_READINGS_KEY, []);
      list.push(record);
      if (list.length > MAX_LOCAL_READINGS) {
        list.splice(0, list.length - MAX_LOCAL_READINGS);
      }
      safeSetLocal(LS_READINGS_KEY, list);
      return record;
    },

    async getReadings() {
      const idbRows = await idbGetAll(STORE_READINGS);
      if (Array.isArray(idbRows) && idbRows.length > 0) {
        return idbRows.sort((a, b) => a.timestamp - b.timestamp);
      }
      const lsRows = safeGetLocal(LS_READINGS_KEY, []);
      return lsRows.sort((a, b) => a.timestamp - b.timestamp);
    },

    async mergeEspHistory(espRecords) {
      if (!Array.isArray(espRecords) || espRecords.length === 0) return 0;
      const existing = await this.getReadings();
      const existingKeys = new Set(
        existing.map((r) => `${Math.floor(r.timestamp / 1000)}_${r.totalLitres.toFixed(2)}`)
      );

      let addedCount = 0;
      for (const item of espRecords) {
        const ts = typeof item.timestamp === 'number'
          ? (item.timestamp < 1e12 ? Date.now() - Math.max(0, item.timestamp) * 1000 : item.timestamp)
          : Date.now();
        const total = Number(item.totalLitres ?? item.total ?? 0);
        const key = `${Math.floor(ts / 1000)}_${total.toFixed(2)}`;
        if (existingKeys.has(key)) continue;

        existingKeys.add(key);
        await this.addReading({
          timestamp: ts,
          flowRate: Number(item.flowRate ?? 0),
          totalLitres: total,
          deltaLitres: Number(item.deltaLitres ?? 0),
          status: item.status || 'RECORDED',
          leakage: Boolean(item.leakage),
          valveOpen: item.valveOpen !== undefined ? Boolean(item.valveOpen) : true,
          source: 'ESP32 Sync'
        });
        addedCount += 1;
      }
      return addedCount;
    },

    async clearReadings() {
      await idbClear(STORE_READINGS);
      safeSetLocal(LS_READINGS_KEY, []);
    },

    async addEvent(evt) {
      const entry = {
        timestamp: evt.timestamp || Date.now(),
        category: evt.category || 'system', // connection | warning | valve | critical | system
        severity: evt.severity || 'info',   // info | success | warning | critical
        title: evt.title || 'System Event',
        description: evt.description || ''
      };

      const savedIdb = await idbAdd(STORE_EVENTS, entry);
      if (savedIdb) {
        trimStoreIfNeeded(STORE_EVENTS, MAX_LOCAL_EVENTS);
      }

      const events = safeGetLocal(LS_EVENTS_KEY, []);
      events.push(entry);
      if (events.length > MAX_LOCAL_EVENTS) {
        events.splice(0, events.length - MAX_LOCAL_EVENTS);
      }
      safeSetLocal(LS_EVENTS_KEY, events);
      return entry;
    },

    async getEvents() {
      const idbRows = await idbGetAll(STORE_EVENTS);
      if (Array.isArray(idbRows) && idbRows.length > 0) {
        return idbRows.sort((a, b) => b.timestamp - a.timestamp);
      }
      const lsRows = safeGetLocal(LS_EVENTS_KEY, []);
      return lsRows.sort((a, b) => b.timestamp - a.timestamp);
    },

    async clearEvents() {
      await idbClear(STORE_EVENTS);
      safeSetLocal(LS_EVENTS_KEY, []);
    },

    aggregateConsumption(readings) {
      const now = new Date();
      const currentHourKey = formatHourKey(now);
      const currentDayKey = formatDayKey(now);

      const hourlyMap = new Map();
      const dailyMap = new Map();

      let latestTotal = 0;
      let hourlyLitres = 0;
      let dailyLitres = 0;

      for (let i = 0; i < readings.length; i++) {
        const r = readings[i];
        const d = new Date(r.timestamp);
        const hKey = formatHourKey(d);
        const dKey = formatDayKey(d);

        let delta = Number(r.deltaLitres) || 0;
        if (delta === 0 && i > 0) {
          const diff = r.totalLitres - readings[i - 1].totalLitres;
          if (diff > 0) delta = diff;
        }

        hourlyMap.set(hKey, (hourlyMap.get(hKey) || 0) + delta);
        dailyMap.set(dKey, (dailyMap.get(dKey) || 0) + delta);
        latestTotal = Math.max(latestTotal, Number(r.totalLitres) || 0);
      }

      hourlyLitres = hourlyMap.get(currentHourKey) || 0;
      dailyLitres = dailyMap.get(currentDayKey) || 0;

      const hourlySeries = Array.from(hourlyMap.entries())
        .slice(-12)
        .map(([label, value]) => ({ label: label.slice(11) + ':00', value: Number(value.toFixed(3)) }));

      const dailySeries = Array.from(dailyMap.entries())
        .slice(-14)
        .map(([label, value]) => ({ label: label.slice(5), value: Number(value.toFixed(3)) }));

      return {
        totalLitres: latestTotal,
        hourlyLitres,
        dailyLitres,
        hourlySeries,
        dailySeries
      };
    },

    exportReadingsToCsv(readings) {
      const headers = ['Timestamp ISO', 'Flow Rate (L/min)', 'Total Litres (L)', 'Delta Litres (L)', 'Condition', 'Leakage Flag', 'Valve Open', 'Source'];
      const lines = [headers.join(',')];
      for (const r of readings) {
        const row = [
          new Date(r.timestamp).toISOString(),
          Number(r.flowRate).toFixed(3),
          Number(r.totalLitres).toFixed(3),
          Number(r.deltaLitres || 0).toFixed(4),
          `"${String(r.status || '').replace(/"/g, '""')}"`,
          r.leakage ? 'true' : 'false',
          r.valveOpen ? 'OPEN' : 'CLOSED',
          `"${String(r.source || 'ESP32').replace(/"/g, '""')}"`
        ];
        lines.push(row.join(','));
      }
      return lines.join('\n');
    }
  };

  function formatHourKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    const h = String(date.getHours()).padStart(2, '0');
    return `${y}-${m}-${d} ${h}`;
  }

  function formatDayKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  global.AquaHistory = HistoryStore;
})(window);
