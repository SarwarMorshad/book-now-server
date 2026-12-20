import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { HttpError } from "./httpError.js";

// The project id is public: it is part of the website's address at Firebase.
const PROJECT_ID = "book-now-acaca";
const GOOGLE_KEYS = new URL(
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
);

// What jose throws when the token is at fault, rather than our connection to Google.
const BAD_TOKEN = [
  errors.JWTExpired,
  errors.JWTInvalid,
  errors.JWTClaimValidationFailed,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
];

/** Makes a function that checks a Firebase ID token really came from Firebase, for this project. */
export const createTokenVerifier = ({
  projectId = process.env.FIREBASE_PROJECT_ID || PROJECT_ID,
  keys = createRemoteJWKSet(GOOGLE_KEYS),
} = {}) => {
  return async (idToken) => {
    try {
      const { payload } = await jwtVerify(idToken, keys, {
        algorithms: ["RS256"],
        audience: projectId,
        issuer: `https://securetoken.google.com/${projectId}`,
        requiredClaims: ["sub", "exp", "email"],
      });
      return {
        uid: payload.sub,
        email: payload.email.toLowerCase(),
        emailConfirmed: payload.email_verified === true,
        name: payload.name,
        photoURL: payload.picture,
      };
    } catch (error) {
      if (BAD_TOKEN.some((type) => error instanceof type)) throw new HttpError(401, "Log in again to continue.");
      throw error;
    }
  };
};
