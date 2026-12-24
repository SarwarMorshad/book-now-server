import "dotenv/config";
import Stripe from "stripe";
import { createApp } from "./app.js";
import { connectDB } from "./config/db.js";
import { createTokenVerifier } from "./utils/firebaseToken.js";

const PORT = process.env.PORT || 5000;

const start = async () => {
  if ((process.env.JWT_SECRET ?? "").length < 32) throw new Error("JWT_SECRET must have at least 32 characters.");
  if ((process.env.PASSPORT_KEY ?? "").length < 32) {
    console.warn("PASSPORT_KEY is missing or too short, so nobody can book flights abroad.");
  }
  await connectDB();
  const app = createApp({
    verifyIdToken: createTokenVerifier(),
    stripe: new Stripe(process.env.STRIPE_SECRET_KEY),
  });
  app.listen(PORT, () => console.log(`Book Now API on port ${PORT}, database ${process.env.DB_NAME}`));
};

start().catch((error) => {
  console.error("The server could not start:", error);
  process.exit(1);
});
