import test from 'node:test';
import assert from 'node:assert/strict';
import { fitBaseline, predictBaseline, evaluatePredictions } from './model.mjs';

// All examples in this file are synthetic; no measured property-model accuracy.
const cutoff = '2026-08-31';
const medianOnly = { median: 1, last_sale: 0, comps: 0 };
const sale = (gnaf_id, sold_price, sold_date = '2026-07-01', attrs = {}) => ({
  gnaf_id, sold_price, sold_date, suburb: 'Example', bedrooms: 3,
  property_type: 'house', ...attrs,
});
const target = (gnaf_id, attrs = {}) => ({
  gnaf_id, suburb: 'Example', bedrooms: 3, property_type: 'house', ...attrs,
});

test('excludes future events, invalid dates, nonpositive and nonnumeric prices', () => {
  const model = fitBaseline([
    sale('good', 900000, cutoff), sale('future', 9900000, '2026-09-01'),
    sale('bad-date', 100, '2026-02-30'), sale('zero', 0), sale('negative', -1),
    sale('string', '100000'),
  ], { cutoff });
  assert.equal(predictBaseline(model, [target('new')])[0].value, 900000);
  assert.equal(model.metadata.usable_sales, 1);
  assert.equal(model.metadata.rejected_sales, 5);
});

test('rejects absent, malformed and post-competition cutoffs', () => {
  for (const date of [undefined, '2026-2-01', '2026-02-30', '2026-09-01']) {
    assert.throws(() => fitBaseline([sale('a', 1)], { cutoff: date }), /cutoff/i);
  }
});

test('uses latest eligible repeat sale without admitting later target labels', () => {
  const model = fitBaseline([
    sale('repeat', 400000, '2021-01-01'), sale('repeat', 900000, cutoff),
    sale('repeat', 10000000, '2026-09-01'), sale('peer', 700000),
  ], { cutoff, weights: { median: 0, last_sale: 1, comps: 0 } });
  const result = predictBaseline(model, [target('repeat')])[0];
  assert.equal(result.value, 900000);
  assert.equal(result.components.last_sale, 900000);
  assert.equal(result.component_details.last_sale.sold_date, cutoff);
  assert.match(result.warning, /UNCALIBRATED/);
});

test('deduplicates an identical transaction and does not overweight repeat properties', () => {
  const a = sale('a', 200000);
  const model = fitBaseline([a, a, sale('a', 100000, '2020-01-01'), sale('b', 800000)], {
    cutoff, weights: medianOnly,
  });
  assert.equal(predictBaseline(model, [target('new')])[0].value, 500000);
  assert.equal(model.metadata.duplicate_sales, 1);
  assert.equal(model.metadata.unique_properties, 2);
});

test('rejects conflicting prices for the same property and date', () => {
  assert.throws(() => fitBaseline([sale('a', 1), sale('a', 2)], { cutoff }), /conflict/i);
});

test('missing bedrooms falls back to region while zero bedrooms remains a studio', () => {
  const model = fitBaseline([
    sale('studio', 200000, undefined, { bedrooms: 0 }), sale('house1', 800000),
    sale('house2', 1000000),
  ], { cutoff, weights: medianOnly });
  const rows = predictBaseline(model, [target('unknown', { bedrooms: null }), target('zero', { bedrooms: 0 })]);
  assert.equal(rows[0].value, 800000);
  assert.equal(rows[0].components.comps, null);
  assert.equal(rows[0].component_details.median.method, 'suburb');
  assert.equal(rows[1].value, 200000);
});

test('retains every target in order with empirical global fallback and no 1.2m cap', () => {
  const model = fitBaseline([sale('a', 2000000), sale('b', 3000000)], { cutoff });
  const rows = predictBaseline(model, [target('z', { suburb: null, bedrooms: null }), target('a-new')]);
  assert.deepEqual(rows.map(row => row.gnaf_id), ['z', 'a-new']);
  assert.equal(rows[0].value, 2500000);
  assert.equal(rows[1].value, 2500000);
  assert.equal(rows[0].component_details.median.method, 'global');
});

test('same-building comps require an explicit matching building identifier', () => {
  const model = fitBaseline([
    sale('same', 400000, undefined, { building_id: 'A' }),
    sale('other', 2000000, undefined, { building_id: 'B' }),
  ], { cutoff, weights: { median: 0, last_sale: 0, comps: 1 } });
  const [same, unknown] = predictBaseline(model, [target('t1', { building_id: 'A' }), target('t2', { unit_number: 'A' })]);
  assert.equal(same.value, 400000);
  assert.equal(same.component_details.comps.method, 'same_building');
  assert.equal(unknown.value, 1200000);
  assert.notEqual(unknown.component_details.comps.method, 'same_building');
});

test('comps and cohort medians exclude all history of the target itself', () => {
  const model = fitBaseline([sale('self', 100000), sale('peer', 900000)], { cutoff });
  const row = predictBaseline(model, [target('self')])[0];
  assert.equal(row.components.median, 900000);
  assert.equal(row.components.comps, 900000);
  assert.equal(row.components.last_sale, 100000);
});

test('nearby comps use geographic neighbors instead of an unrelated regional outlier', () => {
  const model = fitBaseline([
    sale('near', 650000, undefined, { latitude: -33.85, longitude: 151.21 }),
    sale('far', 2500000, undefined, { latitude: -34.85, longitude: 150.21 }),
  ], { cutoff, weights: { median: 0, last_sale: 0, comps: 1 } });
  const row = predictBaseline(model, [target('t', { latitude: -33.8501, longitude: 151.2101 })])[0];
  assert.equal(row.value, 650000);
  assert.equal(row.component_details.comps.method, 'nearby');
});

test('with only self history, last-sale fallback remains positive and visible', () => {
  const model = fitBaseline([sale('self', 735000)], { cutoff, weights: medianOnly });
  const row = predictBaseline(model, [target('self')])[0];
  assert.equal(row.value, 735000);
  assert.equal(row.weights_used.last_sale, 1);
  assert.match(row.warning, /fallback/i);
});

test('optional market adjustment is supported solely by pre-cutoff other properties', () => {
  const rows = [sale('self', 400000, '2020-06-01')];
  for (let i = 0; i < 5; i += 1) {
    rows.push(sale(`old${i}`, 500000, '2020-05-01'));
    rows.push(sale(`new${i}`, 1000000, '2026-05-01'));
    rows.push(sale(`future${i}`, 100000000, '2026-09-01'));
  }
  const options = { cutoff, weights: { median: 0, last_sale: 1, comps: 0 } };
  assert.equal(predictBaseline(fitBaseline(rows, options), [target('self')])[0].value, 400000);
  const adjusted = predictBaseline(fitBaseline(rows, { ...options, marketAdjustment: true }), [target('self')])[0];
  assert.equal(adjusted.value, 800000);
  assert.equal(adjusted.component_details.last_sale.market_ratio, 2);
  assert.equal(adjusted.component_details.last_sale.method, 'last_sale_market_adjusted');
});

test('insufficient market cohorts leave last sale unchanged', () => {
  const model = fitBaseline([sale('self', 500000, '2020-06-01'), sale('peer', 1000000)], {
    cutoff, marketAdjustment: true, weights: { median: 0, last_sale: 1, comps: 0 },
  });
  const row = predictBaseline(model, [target('self')])[0];
  assert.equal(row.value, 500000);
  assert.equal(row.component_details.last_sale.method, 'last_sale');
});

test('fails empty usable history and invalid sales or target identifiers', () => {
  assert.throws(() => fitBaseline([], { cutoff }), /usable.*sales|sales.*empty/i);
  assert.throws(() => fitBaseline([sale('a', 0)], { cutoff }), /usable.*sales|sales.*empty/i);
  for (const id of ['', ' ', null, 123, ' padded ']) {
    assert.throws(() => fitBaseline([sale(id, 1)], { cutoff }), /gnaf_id/i);
  }
  const model = fitBaseline([sale('a', 1)], { cutoff });
  assert.throws(() => predictBaseline(model, [target('')]), /gnaf_id/i);
  assert.throws(() => predictBaseline(model, [target('same'), target('same')]), /duplicate/i);
  assert.deepEqual(predictBaseline(model, []), []);
});

test('validates component weights and normalizes supplied positive weights', () => {
  for (const weights of [{ median: -1 }, { median: NaN }, { median: 0, last_sale: 0, comps: 0 }, { nonsense: 1 }]) {
    assert.throws(() => fitBaseline([sale('a', 1)], { cutoff, weights }), /weight/i);
  }
  const model = fitBaseline([sale('self', 100000), sale('peer', 900000)], {
    cutoff, weights: { median: 1, last_sale: 1, comps: 0 },
  });
  const row = predictBaseline(model, [target('self')])[0];
  assert.equal(row.value, 500000);
  assert.equal(row.weights_used.median, 0.5);
  assert.equal(row.weights_used.last_sale, 0.5);
  assert.equal(model.metadata.calibration, 'UNCALIBRATED');
});

test('closed Hit10 boundary includes exactly ten percent and counts missing predictions as misses', () => {
  const metrics = evaluatePredictions([
    { gnaf_id: 'a', value: 110 }, { gnaf_id: 'b', value: 90 },
    { gnaf_id: 'c', value: 110.0001 }, { gnaf_id: 'extra', value: 1 },
  ], ['a', 'b', 'c', 'missing'].map(gnaf_id => ({ gnaf_id, sold_price: 100 })));
  assert.equal(metrics.Hit10, 0.5);
  assert.equal(metrics.coverage, 0.75);
  assert.deepEqual(metrics.counts, { truth: 4, predictions: 4, matched: 3, missing_predictions: 1, extra_predictions: 1, hits10: 2 });
  assert.equal(metrics.denominators.Hit10, 4);
  assert.equal(metrics.denominators.error_metrics, 3);
});

test('computes dollar medianAE, MAE and R2 on matched rows and supports truth value alias', () => {
  const metrics = evaluatePredictions([
    { gnaf_id: 'a', value: 90 }, { gnaf_id: 'b', value: 220 }, { gnaf_id: 'c', value: 330 },
  ], [{ gnaf_id: 'a', sold_price: 100 }, { gnaf_id: 'b', value: 200 }, { gnaf_id: 'c', sold_price: 300 }]);
  assert.equal(metrics.medianAE, 20);
  assert.equal(metrics.MAE, 20);
  assert.ok(Math.abs(metrics.R2 - 0.93) < 1e-12);
  assert.equal(metrics.Hit10, 1);
});

test('undefined metrics remain null for no matched rows or constant truth', () => {
  const empty = evaluatePredictions([], []);
  assert.equal(empty.Hit10, null);
  assert.equal(empty.coverage, null);
  assert.equal(empty.R2, null);
  const missing = evaluatePredictions([], [{ gnaf_id: 'a', sold_price: 100 }]);
  assert.equal(missing.Hit10, 0);
  assert.equal(missing.MAE, null);
  assert.equal(evaluatePredictions([{ gnaf_id: 'a', value: 110 }], [{ gnaf_id: 'a', sold_price: 100 }]).R2, null);
});

test('evaluation rejects duplicate IDs, invalid prices and conflicting truth aliases', () => {
  const truth = [{ gnaf_id: 'a', sold_price: 100 }];
  const prediction = { gnaf_id: 'a', value: 100 };
  assert.throws(() => evaluatePredictions([prediction, prediction], truth), /duplicate/i);
  assert.throws(() => evaluatePredictions([prediction], [...truth, ...truth]), /duplicate/i);
  assert.throws(() => evaluatePredictions([{ gnaf_id: 'a', value: 0 }], truth), /value/i);
  assert.throws(() => evaluatePredictions([], [{ gnaf_id: 'a', sold_price: 0 }]), /price|value/i);
  assert.throws(() => evaluatePredictions([], [{ gnaf_id: 'a', sold_price: 100, value: 200 }]), /conflict/i);
});

test('explicit null weights are invalid instead of being coerced to zero', () => {
  assert.throws(() => fitBaseline([sale('a', 1)], { cutoff, weights: { median: null, comps: 1 } }), /weight/i);
});

test('finite large positive labels do not make R2 overflow', () => {
  const metrics = evaluatePredictions([
    { gnaf_id: 'a', value: 1e200 }, { gnaf_id: 'b', value: 2e200 },
  ], [{ gnaf_id: 'a', sold_price: 1e200 }, { gnaf_id: 'b', sold_price: 3e200 }]);
  assert.ok(Math.abs(metrics.R2 - 0.5) < 1e-12);
  assert.equal(metrics.MAE, 5e199);
});

test('predicts more than 181711 distinct targets without rereading all raw sales', () => {
  let reads = 0;
  const sales = Array.from({ length: 1000 }, (_, i) => {
    const row = sale(`history${i}`, 700000 + i, undefined, { suburb: `region${i % 10}` });
    return new Proxy(row, { get(object, key) { reads += 1; return object[key]; } });
  });
  const model = fitBaseline(sales, { cutoff });
  const readsAfterFit = reads;
  const targets = Array.from({ length: 181712 }, (_, i) => target(`target${i}`, { bedrooms: null, suburb: `region${i % 10}` }));
  const rows = predictBaseline(model, targets);
  assert.equal(rows.length, 181712);
  assert.equal(rows[181711].gnaf_id, 'target181711');
  assert.ok(rows.every(row => Number.isFinite(row.value) && row.value > 0));
  assert.equal(reads, readsAfterFit, 'prediction must use copied indexes, not scan the raw sale objects');
});
