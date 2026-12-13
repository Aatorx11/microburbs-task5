# Sydney apartment valuation

A sale closed in July but appeared in the source in September. Should it inform an estimate made on 31 August? This sample separates the date of a transaction from the first date it was available, then estimates a price using only eligible sales.

## My contribution

I worked on data cleaning, feature extraction and clustering design for a team project in the Microburbs Hackathon. I also co-authored the [technical report](https://github.com/machiyuan03/history-aware-apartment-valuation-hackathon-2026#technical-report). The team lists its contributors [here](https://github.com/machiyuan03/history-aware-apartment-valuation-hackathon-2026/blob/main/CONTRIBUTORS.md).

This repository presents my separate preparation code, developed with AI assistance. It includes the original JavaScript baseline and a smaller version of the sales filter. The team's final modelling pipeline, raw data and collection tools are outside this sample.

## Trace one decision

The [first integration test](policy.test.mjs) supplies two fictional sales in one suburb. Both occurred on 2 July 2026.

| Price | First available | Decision on 31 August |
| ---: | --- | --- |
| $600,000 | 12 July | Include |
| $900,000 | 1 September | Exclude and record the reason |

Only one price is visible, so the estimate for a third property is **$600,000**. This example checks the date rule. It gives no measure of real-world accuracy.

## Architecture

1. [`prepareSales`](policy.mjs) reads standardised transactions. It converts timestamps to Sydney dates, rejects missing or late publication dates and removes undated bedroom counts. It merges identical transactions and stops on conflicting duplicates. The caller supplies the suburb and property type as known at the cutoff.
2. [`fitBaseline`](model.mjs) indexes eligible sales by property and location. It assumes the caller has applied the availability check. Its date check alone cannot catch delayed publication.
3. `predictBaseline` combines a local median, the property's previous sale and comparable sales. The default weights are 50%, 30% and 20%. It redistributes weight across available components and returns the breakdown for each estimate.

## Run the tests

Use Node.js 22 or later. The tests run offline without dependencies.

```sh
node --test model.test.mjs policy.test.mjs
```

The [model tests](model.test.mjs) cover missing history, duplicate sales, evaluation metrics and prediction order. One test builds 181,712 synthetic targets and verifies that prediction uses the indexes without reading the original sales again. The [policy tests](policy.test.mjs) cover publication delays, time zones, invalid dates and feature availability.
