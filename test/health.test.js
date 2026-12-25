import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { startServer } from "./setup.js";

let s;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

// In this order: the last one takes the database away.
describe("the health check", () => {
  it("says all is good while the database answers and saves", async () => {
    const { status, body } = await s.call("GET", "/health");
    assert.deepEqual([status, body.success], [200, true]);
  });

  it("keeps one small document, however often it is asked", async () => {
    await Promise.all([1, 2, 3].map(() => s.call("GET", "/health")));
    assert.equal(await s.db.health.countDocuments(), 1);
  });

  it("answers 503 when the database can be read but not saved in", async () => {
    const log = mock.method(console, "error", () => {});
    await s.refuseSaving("health", true);
    const refused = await s.call("GET", "/health");
    await s.refuseSaving("health", false);
    log.mock.restore();
    assert.equal(refused.status, 503);
    assert.deepEqual(refused.body, { success: false, message: "The database can't save anything." });
    assert.equal((await s.call("GET", "/health")).status, 200);
  });

  it("answers 503 soon, without details, when the database is gone", async () => {
    const log = mock.method(console, "error", () => {});
    await s.stopDatabase();
    const started = Date.now();
    const { status, body } = await s.call("GET", "/health");
    log.mock.restore();
    assert.equal(status, 503);
    assert.deepEqual(body, { success: false, message: "The database does not answer." });
    assert.ok(Date.now() - started < 6000);
  });
});
