// Unit sanity for sizing/tagging/signal. Run: node --test src/bot.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSignal, targetFor, trancheDeltaUsd, makeTag, qtyString } from "./bot.ts";

test("tag format mf1.<commit8>.<n>", () => {
  assert.equal(makeTag("abc12345", 7), "mf1.abc12345.7");
  assert.throws(() => makeTag("short", 1));
  assert.throws(() => makeTag("has.dot!", 1));
});

test("tranche sizing: 2% cap, min-trade deadband, exits", () => {
  const eq = 100000;
  assert.equal(trancheDeltaUsd(eq, 0, 0.10), 2000); // first tranche toward 10%
  assert.equal(trancheDeltaUsd(eq, 9000, 0.10), 1000); // final partial tranche
  assert.equal(trancheDeltaUsd(eq, 9800, 0.10), 0); // gap $200 < $500 deadband: hold
  assert.equal(trancheDeltaUsd(eq, 10000, 0), -2000); // exit in tranches too
  assert.equal(trancheDeltaUsd(eq, 0, 0), 0);
  // full cycle on one asset: 5 buys + 5 sells = 10 fills
  let pos = 0, fills = 0;
  while (trancheDeltaUsd(eq, pos, 0.10) !== 0) { pos += trancheDeltaUsd(eq, pos, 0.10); fills++; }
  while (trancheDeltaUsd(eq, pos, 0) !== 0) { pos += trancheDeltaUsd(eq, pos, 0); fills++; }
  assert.equal(pos, 0);
  assert.equal(fills, 10);
});

test("qty string is a plain decimal", () => {
  assert.equal(qtyString(2000, 50000), "0.04");
  assert.match(qtyString(2000, 48187.61), /^\d+\.\d+$/);
});

test("signal + target: uptrend holds, downtrend/vol-spike flat", () => {
  const up: number[] = Array.from({ length: 30 }, (_, i) => 100 * (1.001 ** i)); // steady +0.1%/h
  const sigUp = computeSignal(up);
  assert.ok(sigUp.ret24h > 0.02 && sigUp.hourlyVol < 0.001);
  assert.equal(targetFor(sigUp).target, 0.10);

  const down: number[] = Array.from({ length: 30 }, (_, i) => 100 * (0.998 ** i));
  assert.equal(targetFor(computeSignal(down)).target, 0);

  const wild: number[] = Array.from({ length: 30 }, (_, i) => 100 * (i % 2 ? 1.03 : 0.99));
  assert.equal(targetFor(computeSignal(wild)).target, 0); // vol spike filter

  const flat: number[] = Array.from({ length: 30 }, () => 100);
  assert.equal(targetFor(computeSignal(flat)).target, 0); // no trend, no churn
});
