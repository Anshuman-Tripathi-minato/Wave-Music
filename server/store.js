// Persistent device memory: deviceId -> { name, type, volume, muted, delayMs,
// forcedTier, lastSeen }. Reconnecting devices keep their settings, and
// offline devices appear under "Available devices" in the dashboard.

import fs from 'node:fs';
import path from 'node:path';

export class DeviceStore {
  constructor(dir, log) {
    this.file = path.join(dir, 'devices.json');
    this.log = log;
    this.devices = new Map();
    this.timer = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        for (const [id, d] of Object.entries(raw.devices || {})) {
          if (/^[A-Za-z0-9_-]{8,64}$/.test(id)) this.devices.set(id, d);
        }
      }
    } catch (err) {
      log.warn('could not read device store; starting empty', { err });
    }
  }

  get(id) { return this.devices.get(id); }

  upsert(id, patch) {
    const cur = this.devices.get(id) || {
      name: 'Device', type: 'unknown', volume: 1, muted: false, delayMs: 0, forcedTier: null, lastSeen: 0,
    };
    const next = { ...cur, ...patch };
    this.devices.set(id, next);
    this.saveSoon();
    return next;
  }

  remove(id) {
    this.devices.delete(id);
    this.saveSoon();
  }

  all() { return [...this.devices.entries()].map(([id, d]) => ({ deviceId: id, ...d })); }

  saveSoon() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.saveNow();
    }, 1000);
    this.timer.unref?.();
  }

  saveNow() {
    try {
      // Keep the 200 most recently seen devices.
      const entries = [...this.devices.entries()].sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0)).slice(0, 200);
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, devices: Object.fromEntries(entries) }, null, 1));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.log.warn('could not save device store', { err });
    }
  }
}
