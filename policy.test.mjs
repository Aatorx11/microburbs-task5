import test from 'node:test';
import assert from 'node:assert/strict';
import { asDate, prepareSales } from './policy.mjs';
import { fitBaseline, predictBaseline } from './model.mjs';

const sample = {
  gnaf_id: 'unit-a', sold_date: '2026-07-02', sold_price: 600000,
  available_at: '2026-07-12', suburb: 'Example', property_type: 'unit',
};

test('a late publication must not move a historical estimate', () => {
  const late = { ...sample, gnaf_id: 'unit-b', available_at: '2026-09-01', sold_price: 900000 };
  const { records, cutoff, audit } = prepareSales([sample, late]);
  assert.deepEqual(audit.reasons, { published_after_cutoff: 1 });
  const model = fitBaseline(records, { cutoff });
  const [prediction] = predictBaseline(model, [{ gnaf_id: 'unit-c', suburb: 'Example' }]);
  assert.equal(prediction.value, 600000);
});

test('UTC timestamps use the Sydney calendar, including daylight saving', () => {
  assert.equal(asDate('2026-08-31T13:59:59Z'), '2026-08-31');
  assert.equal(asDate('2026-08-31T14:00:00Z'), '2026-09-01');
  assert.equal(asDate('2026-01-01T13:00:00Z'), '2026-01-02');
  assert.equal(asDate('2026-01-01T13:00:00'), null);
  assert.equal(asDate('2026-02-30'), null);
});

test('no publication assumption is made when dates are missing', () => {
  const { audit } = prepareSales([
    { ...sample, available_at: undefined }, { ...sample, available_at: 'unknown' },
    { ...sample, sold_date: '2026-09-01' }, { ...sample, sold_price: 0 },
  ]);
  assert.deepEqual(audit.reasons, {
    availability_unknown: 1, invalid_availability: 1, after_cutoff: 1, invalid_price: 1,
  });
});

test('an earlier cutoff is supported and a later one is rejected', () => {
  assert.equal(prepareSales([sample], { cutoff: '2026-07-09' }).records.length, 0);
  assert.throws(() => prepareSales([], { cutoff: '2026-09-01' }), /cutoff/);
});

test('future bedroom counts are suppressed and a dated zero remains a studio', () => {
  const prepare = attributes_date =>
    prepareSales([{ ...sample, bedrooms: 0, attributes_date }]).records[0].bedrooms;
  assert.equal(prepare('2026-09-01'), null);
  assert.equal(prepare(null), null);
  assert.equal(prepare('2026-08-31'), 0);
});

test('duplicates do not change the estimate or mask disagreement', () => {
  const { audit } = prepareSales([sample, { ...sample }]);
  assert.equal(audit.duplicates, 1);
  assert.equal(audit.accepted, 1);
  assert.throws(() => prepareSales([sample, { ...sample, sold_price: 700000 }]), /Conflicting/);
});
