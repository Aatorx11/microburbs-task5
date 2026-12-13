// This extract accepts normalised sales. The source importer handles column aliases.
export const TASK_CUTOFF = '2026-08-31';

const sydneyCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
});

function realDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const midnight = new Date(s + 'T00:00:00Z');
  return Number.isFinite(midnight.valueOf()) && midnight.toISOString().slice(0, 10) === s;
}

// A bare calendar date is already local. A timestamp needs an explicit offset.
export function asDate(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (realDate(s)) return s;
  if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  if (!realDate(s.slice(0, 10)) || !Number.isFinite(Date.parse(s))) return null;
  const parts = sydneyCalendar.formatToParts(new Date(s));
  const get = key => parts.find(p => p.type === key).value;
  return [get('year'), get('month'), get('day')].join('-');
}

export function prepareSales(rows, { cutoff = TASK_CUTOFF } = {}) {
  if (typeof cutoff !== 'string' || !realDate(cutoff) || cutoff > TASK_CUTOFF) {
    throw new Error('Invalid cutoff date');
  }
  const audit = { input_rows: rows.length, accepted: 0, rejected: 0, duplicates: 0, reasons: {} };
  const seen = new Map();
  const records = [];

  function reject(reason) {
    audit.rejected++;
    audit.reasons[reason] = (audit.reasons[reason] ?? 0) + 1;
  }

  for (const row of rows) {
    const id = typeof row.gnaf_id === 'string' ? row.gnaf_id.trim() : '';
    if (!id) { reject('missing_id'); continue; }
    const date = asDate(row.sold_date);
    if (!date) { reject('invalid_event_date'); continue; }
    if (date > cutoff) { reject('after_cutoff'); continue; }
    if (row.type && row.type !== 'Sold') { reject('not_confirmed_sale'); continue; }

    const available = asDate(row.available_at);
    if (!available) {
      reject(row.available_at ? 'invalid_availability' : 'availability_unknown');
      continue;
    }
    if (available > cutoff) { reject('published_after_cutoff'); continue; }
    if (!Number.isFinite(row.sold_price) || row.sold_price <= 0) {
      reject('invalid_price');
      continue;
    }

    // Only the bedroom count is a dated feature in this reduced input schema.
    const attrDate = asDate(row.attributes_date);
    const dated = attrDate && attrDate <= cutoff;
    const record = {
      gnaf_id: id, sold_date: date, sold_price: row.sold_price, available_at: available,
      suburb: row.suburb ?? null, property_type: row.property_type ?? null,
      attributes_date: attrDate,
      bedrooms: dated && Number.isFinite(row.bedrooms) && row.bedrooms >= 0 ? row.bedrooms : null,
    };
    const key = JSON.stringify([id, date]);
    const encoded = JSON.stringify(record);
    if (seen.has(key)) {
      if (seen.get(key) !== encoded) throw new Error('Conflicting duplicate historical record');
      audit.duplicates++;
      continue;
    }
    seen.set(key, encoded);
    records.push(record);
  }
  audit.accepted = records.length;
  return { cutoff, records, audit };
}
