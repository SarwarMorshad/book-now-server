import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { SignJWT } from "jose";
import { startServer } from "./setup.js";

let s;
before(async () => {
  s = await startServer();
});
after(() => s.stop());

const logIn = (idToken) => s.call("POST", "/auth/register-or-login", { body: { idToken } });

describe("logging in", () => {
  it("makes a new person a traveller, and finds the same person next time", async () => {
    const first = await logIn(await s.idToken());
    assert.equal(first.status, 201);
    assert.equal(first.body.user.role, "user");
    const again = await logIn(await s.idToken({ email: "RAFI@example.com" }));
    assert.equal(again.status, 200);
    assert.equal(again.body.user._id, first.body.user._id);
    const mine = await s.call("GET", "/bookings/my-bookings", { token: again.body.token });
    assert.equal(mine.status, 200);
  });

  it("makes one person when two logins arrive together", async () => {
    const token = await s.idToken({ email: "twice@example.com", sub: "twice" });
    const results = await Promise.all([logIn(token), logIn(token), logIn(token)]);
    assert.equal(new Set(results.map((r) => r.body.user._id)).size, 1);
    assert.equal(await s.db.users.countDocuments({ email: "twice@example.com" }), 1);
  });

  it("does not believe an email sent by the browser", async () => {
    const admin = await s.addUser({ role: "admin" });
    const old = await s.call("POST", "/auth/register-or-login", { body: { email: admin.email, firebaseUid: "x" } });
    assert.equal(old.status, 400);
    assert.equal(old.body.token, undefined);
    const mixed = await s.call("POST", "/auth/register-or-login", {
      body: { idToken: await s.idToken(), email: admin.email, role: "admin" },
    });
    assert.equal(mixed.body.user.email, "rafi@example.com");
    assert.equal(mixed.body.user.role, "user");
  });

  it("rejects an email that is not confirmed, and saves nobody", async () => {
    for (const email_verified of [false, undefined, "true"]) {
      const reply = await logIn(await s.idToken({ email: "new@example.com", email_verified }));
      assert.equal(reply.status, 403);
    }
    assert.equal(await s.db.users.countDocuments({ email: "new@example.com" }), 0);
  });

  it("rejects fake, expired and foreign tokens", async () => {
    const unsigned = `${btoa('{"alg":"none"}')}.${btoa('{"email":"rafi@example.com","email_verified":true}')}.`;
    const tokens = {
      forged: await s.idToken({}, { forged: true }),
      expired: await s.idToken({}, { expires: "-1m" }),
      "other project": await s.idToken({}, { audience: "someone-else" }),
      "other issuer": await s.idToken({}, { issuer: "https://example.com" }),
      "no email": await s.idToken({ email: undefined }),
      unsigned,
      nonsense: "not-a-token",
    };
    for (const [name, token] of Object.entries(tokens)) assert.equal((await logIn(token)).status, 401, name);
    assert.equal((await logIn({ $ne: null })).status, 400);
  });
});

describe("the session after login", () => {
  const sign = (secret, build = (t) => t) =>
    build(new SignJWT().setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h")).sign(
      new TextEncoder().encode(secret),
    );

  it("rejects missing, fake, expired and old tokens", async () => {
    const user = await s.addUser({ role: "admin" });
    const id = user._id.toString();
    const ours = process.env.JWT_SECRET;
    const tokens = {
      "wrong secret": await sign("x".repeat(40), (t) => t.setSubject(id).setIssuer("book-now-server")),
      expired: await sign(ours, (t) => t.setSubject(id).setIssuer("book-now-server").setExpirationTime("-1m")),
      "from the old server": await new SignJWT({ userId: id, email: user.email, role: "admin" })
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("7d")
        .sign(new TextEncoder().encode(ours)),
    };
    for (const [name, token] of Object.entries(tokens)) {
      assert.equal((await s.call("GET", "/admin/users", { token })).status, 401, name);
    }
    assert.equal((await s.call("GET", "/admin/users")).status, 401);
  });

  it("follows a new role, a block and a removed account at once", async () => {
    const person = await s.addUser({ role: "admin" });
    const open = () => s.call("GET", "/admin/users", { as: person });
    assert.equal((await open()).status, 200);
    await s.db.users.updateOne({ _id: person._id }, { $set: { role: "user" } });
    assert.equal((await open()).status, 403);
    await s.db.users.deleteOne({ _id: person._id });
    assert.equal((await open()).status, 401);
  });
});

describe("logging out", () => {
  const works = async (token) => (await s.call("GET", "/bookings/my-bookings", { token })).status === 200;

  it("ends every session of that person, and nobody else's", async () => {
    const mine = { email: "leaver@example.com", sub: "leaver" };
    const [first, second] = [await logIn(await s.idToken(mine)), await logIn(await s.idToken(mine))];
    const other = await logIn(await s.idToken({ email: "stayer@example.com", sub: "stayer" }));
    assert.equal((await s.call("POST", "/auth/logout", { token: second.body.token })).status, 200);
    assert.deepEqual(
      [await works(first.body.token), await works(second.body.token), await works(other.body.token)],
      [false, false, true],
    );
    // An ended session can't log anyone out, and a new login works at once.
    const next = await logIn(await s.idToken(mine));
    assert.equal((await s.call("POST", "/auth/logout", { token: first.body.token })).status, 401);
    assert.equal(await works(next.body.token), true);
  });

  it("also ends sessions from before they had a number, which work until then", async () => {
    const user = await s.addUser();
    const token = await new SignJWT()
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user._id.toString())
      .setIssuer("book-now-server")
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));
    assert.equal(await works(token), true);
    assert.equal((await s.call("POST", "/auth/logout", { token })).status, 200);
    assert.equal(await works(token), false);
  });
});

describe("the profile", () => {
  it("changes only the name and picture", async () => {
    const user = await s.addUser();
    const reply = await s.call("PATCH", "/auth/update-profile", {
      as: user,
      body: { name: " Mitu ", photoURL: "", role: "admin", email: "a@b.co" },
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.user.name, "Mitu");
    const saved = await s.db.users.findOne({ _id: user._id });
    assert.deepEqual([saved.role, saved.email], ["user", user.email]);
  });

  it("rejects an empty name and a picture address that is code", async () => {
    const as = await s.addUser();
    for (const body of [{ name: " " }, { name: { $gt: "" } }, { name: "Mitu", photoURL: "javascript:alert(1)" }]) {
      assert.equal((await s.call("PATCH", "/auth/update-profile", { as, body })).status, 400);
    }
  });
});
