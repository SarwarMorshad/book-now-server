import { SignJWT, jwtVerify } from "jose";

// Tokens from the old server have no issuer, so they stop working. They could be had without a password.
const ISSUER = "book-now-server";
const secret = () => new TextEncoder().encode(process.env.JWT_SECRET);

export const createSession = (userId) =>
  new SignJWT()
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId.toString())
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret());

/** The id of the person this token was given to, or null when the token is not good. */
export const readSession = async (token) => {
  try {
    const { payload } = await jwtVerify(token, secret(), { algorithms: ["HS256"], issuer: ISSUER });
    return payload.sub;
  } catch {
    return null;
  }
};
