import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { startServer } from "./setup.js";

let s;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

// In this order: the second one takes the database away.
describe("the health check", () => {
  it("says all is good while the database answers", async () => {
    const { status, body } = await s.call("GET", "/health");
    assert.deepEqual([status, body.success], [200, true]);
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
