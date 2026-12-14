const levels = Object.freeze({ connecting: 'info', online: 'info', offline: 'warn', error: 'error' });
const retentionMs = 7 * 86400000;

function createDeviceLogHistory() {
  let records = [];
  function recent(now) {
    return records.filter(row => row.ts >= now - retentionMs && row.ts <= now);
  }
  return Object.freeze({
    record(event, now = Date.now()) {
      if (typeof event !== 'string' || !Object.hasOwn(levels, event) || !Number.isSafeInteger(now)) return;
      records = recent(now);
      if (records[0]?.event === event) return;
      records.unshift(Object.freeze({ ts: now, event, level: levels[event] }));
      records = records.slice(0, 50);
    },
    snapshot(now = Date.now()) { return recent(now); },
  });
}

module.exports = { createDeviceLogHistory };