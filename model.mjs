// Dependency-free, deterministic preparation baseline. No coefficients are trained.
// Inputs must already satisfy source/availability and dated-attribute policy.
const COMPETITION_CUTOFF = '2026-08-31';
const DEFAULT_WEIGHTS = Object.freeze({ median: 0.5, last_sale: 0.3, comps: 0.2 });
const COMPONENTS = Object.keys(DEFAULT_WEIGHTS);
const CELL_DEGREES = 0.01;
const RECENT_BUCKET_LIMIT = 32;
const COMP_LIMIT = 16;
const MARKET_MIN_PROPERTIES = 5;
const states = new WeakMap();

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function requireId(row, source) {
  if (!row || typeof row.gnaf_id !== 'string' || row.gnaf_id.length === 0 || row.gnaf_id.trim() !== row.gnaf_id) {
    throw new TypeError(`${source}: gnaf_id must be a nonempty, unpadded string`);
  }
  return row.gnaf_id;
}

function requireArray(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array`);
}

function textKey(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

function identifier(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function coordinate(value, max) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= max ? value : null;
}

function locationOf(row) {
  return {
    gnaf_id: row.gnaf_id,
    suburb: textKey(row.suburb),
    mb: identifier(row.mb),
    // A unit number or shared street address is not a building identifier.
    building_id: identifier(row.building_id),
    bedrooms: Number.isInteger(row.bedrooms) && row.bedrooms >= 0 ? row.bedrooms : null,
    property_type: textKey(row.property_type),
    latitude: coordinate(row.latitude, 90),
    longitude: coordinate(row.longitude, 180),
  };
}

function key(...parts) { return JSON.stringify(parts); }

function weightsOf(weights) {
  if (weights === undefined) return { ...DEFAULT_WEIGHTS };
  if (!weights || typeof weights !== 'object' || Array.isArray(weights) ||
      Object.keys(weights).some(name => !COMPONENTS.includes(name))) {
    throw new TypeError('weights must contain only median, last_sale and comps');
  }
  const result = Object.fromEntries(COMPONENTS.map(name => [name, Object.hasOwn(weights, name) ? weights[name] : 0]));
  if (Object.values(result).some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0) ||
      !Object.values(result).some(value => value > 0)) {
    throw new TypeError('weights must be finite, nonnegative, with at least one positive weight');
  }
  // Scale first to avoid overflow when valid individual weights are very large.
  const max = Math.max(...Object.values(result));
  const total = Object.values(result).reduce((sum, value) => sum + value / max, 0);
  for (const name of COMPONENTS) result[name] = (result[name] / max) / total;
  return result;
}

function addGroup(groups, groupKey, row) {
  let bucket = groups.get(groupKey);
  if (!bucket) { bucket = []; groups.set(groupKey, bucket); }
  bucket.push(row);
}

function compareIds(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function compareRecent(a, b) {
  return compareIds(b.sold_date, a.sold_date) || compareIds(a.gnaf_id, b.gnaf_id);
}

function makeGroup(rows) {
  // A group has at most one row per property. Leave-one-property-out median is O(1).
  const sorted = [...rows].sort((a, b) => a.sold_price - b.sold_price || compareIds(a.gnaf_id, b.gnaf_id));
  return {
    prices: sorted.map(row => row.sold_price),
    positions: new Map(sorted.map((row, position) => [row.gnaf_id, position])),
    recent: rows.slice(0, RECENT_BUCKET_LIMIT),
  };
}

function finishGroups(rawGroups) {
  const result = new Map();
  for (const [groupKey, rows] of rawGroups) result.set(groupKey, makeGroup(rows));
  return result;
}

function groupMedian(group, excludeId) {
  if (!group) return null;
  const omitted = group.positions.get(excludeId);
  const count = group.prices.length - (omitted === undefined ? 0 : 1);
  if (!count) return null;
  const at = index => group.prices[index + (omitted !== undefined && index >= omitted ? 1 : 0)];
  const mid = Math.floor(count / 2);
  // Halving before summing keeps two large valid prices finite.
  return { value: count % 2 ? at(mid) : at(mid - 1) / 2 + at(mid) / 2, sample_size: count };
}

function cellOf(row) {
  return row.latitude === null || row.longitude === null ? null :
    [Math.floor(row.latitude / CELL_DEGREES), Math.floor(row.longitude / CELL_DEGREES)];
}

/**
 * Build an in-memory index from pre-gated normalized sales.
 * marketAdjustment defaults false: cross-sectional annual medians are not a price index.
 * A model is intentionally not JSON-restorable; save metadata and refit from gated history.
 */
export function fitBaseline(sales, { cutoff, weights, marketAdjustment = false } = {}) {
  requireArray(sales, 'sales');
  if (!validDate(cutoff) || cutoff > COMPETITION_CUTOFF) {
    throw new TypeError(`cutoff must be a valid YYYY-MM-DD date on or before ${COMPETITION_CUTOFF}`);
  }
  if (typeof marketAdjustment !== 'boolean') throw new TypeError('marketAdjustment must be boolean');
  const blendWeights = weightsOf(weights);
  const transactions = new Map();
  const latest = new Map();
  const marketProperties = new Map();
  let rejected = 0;
  let duplicates = 0;
  for (const input of sales) {
    requireId(input, 'sales');
    if (!validDate(input.sold_date) || input.sold_date > cutoff || !positive(input.sold_price)) {
      rejected += 1;
      continue;
    }
    const row = { ...locationOf(input), sold_date: input.sold_date, sold_price: input.sold_price };
    const transactionKey = key(row.gnaf_id, row.sold_date);
    const prior = transactions.get(transactionKey);
    if (prior) {
      if (prior.sold_price !== row.sold_price) throw new Error('Conflicting sale prices for the same gnaf_id and sold_date');
      // Conflicting dated property attributes should be resolved by the input pipeline.
      if (key(prior.suburb, prior.mb, prior.building_id, prior.bedrooms, prior.property_type, prior.latitude, prior.longitude) !==
          key(row.suburb, row.mb, row.building_id, row.bedrooms, row.property_type, row.latitude, row.longitude)) {
        throw new Error('Conflicting property attributes for duplicate sale transaction');
      }
      duplicates += 1;
      continue;
    }
    transactions.set(transactionKey, row);
    if (!latest.has(row.gnaf_id) || latest.get(row.gnaf_id).sold_date < row.sold_date) latest.set(row.gnaf_id, row);
    if (marketAdjustment && row.suburb !== null) {
      const marketPropertyKey = key(row.suburb, row.sold_date.slice(0, 4), row.gnaf_id);
      if (!marketProperties.has(marketPropertyKey) || marketProperties.get(marketPropertyKey).sold_date < row.sold_date) {
        marketProperties.set(marketPropertyKey, row);
      }
    }
  }
  if (!transactions.size) throw new Error('No usable sales remain after the cutoff and price gates');

  const rawGroups = new Map();
  const spatial = new Map();
  // Sorting once makes every bounded comp bucket recent-first, independent of input order.
  for (const row of [...latest.values()].sort(compareRecent)) {
    addGroup(rawGroups, key('global'), row);
    if (row.suburb !== null) addGroup(rawGroups, key('suburb', row.suburb), row);
    if (row.bedrooms === null) continue;
    const types = row.property_type === null ? [null] : [null, row.property_type];
    for (const type of types) {
      for (const [kind, location] of [['building', row.building_id], ['mb', row.mb], ['suburb_bed', row.suburb]]) {
        if (location !== null) addGroup(rawGroups, key(kind, location, row.bedrooms, type), row);
      }
      const cell = cellOf(row);
      if (cell) {
        const spatialKey = key(...cell, row.bedrooms, type);
        let bucket = spatial.get(spatialKey);
        if (!bucket) { bucket = []; spatial.set(spatialKey, bucket); }
        if (bucket.length < RECENT_BUCKET_LIMIT) bucket.push(row);
      }
    }
  }
  const rawMarket = new Map();
  for (const row of [...marketProperties.values()].sort(compareRecent)) {
    addGroup(rawMarket, key(row.suburb, row.sold_date.slice(0, 4)), row);
  }
  const metadata = Object.freeze({
    model: 'historical_heuristic_baseline_v1', calibration: 'UNCALIBRATED', cutoff,
    input_sales: sales.length, usable_sales: transactions.size,
    rejected_sales: rejected, duplicate_sales: duplicates, unique_properties: latest.size,
    market_adjustment: marketAdjustment, market_min_properties: MARKET_MIN_PROPERTIES,
    comp_bucket_limit: RECENT_BUCKET_LIMIT, comp_limit: COMP_LIMIT,
    spatial_cell_degrees: CELL_DEGREES, default_weights: { ...DEFAULT_WEIGHTS },
    weights: { ...blendWeights },
    warning: 'UNCALIBRATED: heuristic weights and cohorts; no fitted or validated accuracy claim.',
  });
  const model = Object.freeze({ cutoff, weights: Object.freeze({ ...blendWeights }), metadata });
  states.set(model, { latest, groups: finishGroups(rawGroups), spatial, market: finishGroups(rawMarket), marketAdjustment });
  return model;
}

function historicalMedian(state, target) {
  const groups = [];
  if (target.bedrooms !== null) {
    for (const [kind, location] of [['building', target.building_id], ['mb', target.mb], ['suburb_bed', target.suburb]]) {
      if (location !== null) groups.push([kind, key(kind, location, target.bedrooms, target.property_type)]);
    }
  }
  // Missing bedrooms is never coerced to a zero-bedroom property.
  if (target.suburb !== null) groups.push(['suburb', key('suburb', target.suburb)]);
  groups.push(['global', key('global')]);
  for (const [method, groupKey] of groups) {
    const result = groupMedian(state.groups.get(groupKey), target.gnaf_id);
    if (result) return { ...result, method };
  }
  return null;
}

function lastSale(state, target, cutoff) {
  const sale = state.latest.get(target.gnaf_id);
  if (!sale) return null;
  const result = { value: sale.sold_price, method: 'last_sale', sold_date: sale.sold_date, market_ratio: 1, sample_size: 1 };
  if (!state.marketAdjustment || sale.suburb === null || sale.sold_date.slice(0, 4) === cutoff.slice(0, 4)) return result;
  const oldLevel = groupMedian(state.market.get(key(sale.suburb, sale.sold_date.slice(0, 4))), target.gnaf_id);
  const newLevel = groupMedian(state.market.get(key(sale.suburb, cutoff.slice(0, 4))), target.gnaf_id);
  if (oldLevel?.sample_size >= MARKET_MIN_PROPERTIES && newLevel?.sample_size >= MARKET_MIN_PROPERTIES) {
    const ratio = newLevel.value / oldLevel.value;
    const adjusted = sale.sold_price * ratio;
    if (positive(adjusted) && positive(ratio)) {
      return { ...result, value: adjusted, method: 'last_sale_market_adjusted', market_ratio: ratio,
        old_market_count: oldLevel.sample_size, current_market_count: newLevel.sample_size };
    }
  }
  return result;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}

function compResult(rows, targetId, method) {
  const peers = rows.filter(row => row.gnaf_id !== targetId).slice(0, COMP_LIMIT);
  return peers.length ? { value: median(peers.map(row => row.sold_price)), method, sample_size: peers.length } : null;
}

function distanceKm(a, b) {
  const radians = Math.PI / 180;
  const latitudeDelta = (a.latitude - b.latitude) * radians;
  const longitudeDelta = (a.longitude - b.longitude) * radians;
  const h = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(a.latitude * radians) *
    Math.cos(b.latitude * radians) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function comparableSales(state, target) {
  if (target.bedrooms === null) return null;
  if (target.building_id !== null) {
    const group = state.groups.get(key('building', target.building_id, target.bedrooms, target.property_type));
    const sameBuilding = compResult(group?.recent ?? [], target.gnaf_id, 'same_building');
    if (sameBuilding) return sameBuilding;
  }
  const cell = cellOf(target);
  if (cell) {
    const nearby = [];
    // At most 9 * 32 rows considered; an approximate local window, not an exhaustive radius query.
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const candidates = state.spatial.get(key(cell[0] + dy, cell[1] + dx, target.bedrooms, target.property_type)) ?? [];
        for (const candidate of candidates) {
          if (candidate.gnaf_id === target.gnaf_id) continue;
          const distance = distanceKm(target, candidate);
          if (distance <= 1.5) nearby.push({ sale: candidate, distance });
        }
      }
    }
    nearby.sort((a, b) => a.distance - b.distance || compareRecent(a.sale, b.sale));
    const result = compResult(nearby.map(row => row.sale), target.gnaf_id, 'nearby');
    if (result) return result;
  }
  if (target.suburb !== null) {
    const group = state.groups.get(key('suburb_bed', target.suburb, target.bedrooms, target.property_type));
    return compResult(group?.recent ?? [], target.gnaf_id, 'suburb_comps');
  }
  return null;
}

/** Preserve target order and exact IDs; never filter a valid target out of the output. */
export function predictBaseline(model, targets) {
  const state = states.get(model);
  if (!state) throw new TypeError('model must be returned by fitBaseline in this process');
  requireArray(targets, 'targets');
  const seen = new Set();
  return targets.map(input => {
    const id = requireId(input, 'targets');
    if (seen.has(id)) throw new Error('Duplicate target gnaf_id');
    seen.add(id);
    const target = locationOf(input);
    const details = {
      median: historicalMedian(state, target), last_sale: lastSale(state, target, model.cutoff),
      comps: comparableSales(state, target),
    };
    const components = Object.fromEntries(COMPONENTS.map(name => [name, details[name]?.value ?? null]));
    const used = Object.fromEntries(COMPONENTS.map(name => [name, components[name] === null ? 0 : model.weights[name]]));
    const total = Object.values(used).reduce((sum, weight) => sum + weight, 0);
    let warning = model.metadata.warning;
    if (total > 0) {
      for (const name of COMPONENTS) used[name] /= total;
    } else {
      const fallback = COMPONENTS.find(name => components[name] !== null);
      if (!fallback) throw new Error('No empirical component available for target');
      used[fallback] = 1;
      warning += ' Configured components unavailable; empirical fallback used.';
    }
    const value = COMPONENTS.reduce((sum, name) => sum + (components[name] ?? 0) * used[name], 0);
    if (!positive(value)) throw new Error('Computed prediction is not finite and positive');
    return {
      gnaf_id: id, value, components, weights_used: used, method: 'heuristic_ensemble',
      warning, component_details: details,
    };
  });
}

function indexEvaluation(rows, source, truth) {
  requireArray(rows, source);
  const index = new Map();
  for (const row of rows) {
    const id = requireId(row, source);
    if (index.has(id)) throw new Error(`Duplicate ${source} gnaf_id`);
    if (truth && row.sold_price !== undefined && row.value !== undefined && row.sold_price !== row.value) {
      throw new Error('Conflicting truth sold_price and value aliases');
    }
    const value = truth ? (row.sold_price ?? row.value) : row.value;
    if (!positive(value)) throw new TypeError(`${source} ${truth ? 'sold_price/value' : 'value'} must be finite and positive`);
    index.set(id, value);
  }
  return index;
}

/** Hit10 and coverage use ALL truth rows; dollar errors and R2 use matched rows only. */
export function evaluatePredictions(predictions, truth) {
  const predicted = indexEvaluation(predictions, 'predictions', false);
  const actual = indexEvaluation(truth, 'truth', true);
  const errors = [];
  const matchedTruth = [];
  let hits = 0;
  let scale = 0;
  let squareError = 0;
  let truthMean = 0;
  let truthM2 = 0;
  for (const [id, price] of actual) {
    if (!predicted.has(id)) continue;
    const error = Math.abs(predicted.get(id) - price);
    errors.push(error);
    matchedTruth.push(price);
    scale = Math.max(scale, price, predicted.get(id));
    // Tiny floating-point tolerance preserves the closed boundary for decimal prices.
    if (error <= price * 0.1 + Number.EPSILON * Math.max(price, predicted.get(id)) * 4) hits += 1;
  }
  const matched = errors.length;
  // A common scale cancels out of R2 and prevents finite large prices from overflowing.
  for (let i = 0; i < matched; i += 1) {
    squareError += (errors[i] / scale) ** 2;
    const scaledTruth = matchedTruth[i] / scale;
    const delta = scaledTruth - truthMean;
    truthMean += delta / (i + 1);
    truthM2 += delta * (scaledTruth - truthMean);
  }
  const rSquared = matched >= 2 && truthM2 > 0 ? 1 - squareError / truthM2 : null;
  return {
    counts: {
      truth: actual.size, predictions: predicted.size, matched,
      missing_predictions: actual.size - matched, extra_predictions: predicted.size - matched, hits10: hits,
    },
    coverage: actual.size ? matched / actual.size : null,
    Hit10: actual.size ? hits / actual.size : null,
    medianAE: matched ? median(errors) : null,
    MAE: matched ? errors.reduce((sum, value) => sum + value / matched, 0) : null,
    R2: rSquared === null || !Number.isFinite(rSquared) ? null : rSquared,
    denominators: { coverage: actual.size, Hit10: actual.size, error_metrics: matched },
    units: { medianAE: 'AUD', MAE: 'AUD', Hit10: 'fraction', coverage: 'fraction' },
  };
}
