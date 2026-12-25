import { SignJWT, jwtVerify } from "jose";

// Tokens from the old server have no issuer, so they stop working. They could be had without a password.
const ISSUER = "book-now-server";
const secret = () => new TextEncoder().encode(process.env.JWT_SECRET);

/** Everyone's sessions carry a number. Logging out raises it on the person, which ends all their older sessions. */
export const versionOf = (user) => user.sessionVersion ?? 0;

export const createSession = (user) =>
  new SignJWT({ version: versionOf(user) })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(user._id.toString())
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret());

/** The id of the person this token was given to and its number, or null when the token is not good. */
export const readSession = async (token) => {
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ["HS256"], issuer: ISSUER });
    // Tokens from before sessions had a number count as the first ones.
    return { userId: payload.sub, version: payload.version ?? 0 };
  } catch {
    return null;
  }
};
