import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "../src/core/i18n.ts";
import { isHalftime, dayKey } from "../src/core/format.ts";
import { makeCtx, schema, eq } from "../src/data/runtime.ts";
import { PREDICTIONS_ENABLED } from "../src/features/predictions/types.ts";

test("interface strings translate, names pass through", () => {
  assert.equal(translate("المباريات", "en"), "Matches");
  assert.equal(translate("المباريات", "ar"), "المباريات");
  assert.equal(translate("Real Madrid", "fr"), "Real Madrid");
});

test("halftime only when the source says so", () => {
  assert.equal(isHalftime({ state: "in", statusLabel: "استراحة", clock: "45'" }), true);
  assert.equal(isHalftime({ state: "in", statusLabel: "2nd Half", clock: "45'" }), false);
  assert.equal(isHalftime({ state: "post", statusLabel: "استراحة", clock: null }), false);
});

test("day keys are Morocco days", () => {
  assert.match(dayKey("2026-12-13T20:00:00.000Z"), /^\d{4}-\d{2}-\d{2}$/);
});

test("on-device database round-trips snapshots and favorites", async () => {
  const ctx = makeCtx();
  const db = ctx.db();
  const big = "x".repeat(900_000); // larger than one AsyncStorage chunk
  await db.insert(schema.snapshots).values({ key: "k1", payload: big, fetchedAt: new Date() })
    .onConflictDoUpdate({ target: schema.snapshots.key, set: {} });
  const rows = await db.select().from(schema.snapshots).where(eq(schema.snapshots.key, "k1")).limit(1);
  assert.equal(rows[0]?.payload.length, 900_000);
  assert.ok(rows[0]?.fetchedAt instanceof Date);
  await db.insert(schema.favorites).values({ team: "Raja Casablanca", createdAt: new Date() });
  assert.equal((await db.select().from(schema.favorites)).length, 1);
  await db.delete(schema.favorites).where(eq(schema.favorites.team, "Raja Casablanca"));
  assert.equal((await db.select().from(schema.favorites)).length, 0);
});

test("paid predictions are not shipped yet", () => {
  assert.equal(PREDICTIONS_ENABLED, false);
});
