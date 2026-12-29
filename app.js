import compression from "compression";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import morgan from "morgan";
import { HttpError } from "./utils/httpError.js";
import { health } from "./controllers/healthController.js";
import { getPlaces } from "./controllers/placeController.js";
import { stripeWebhook } from "./controllers/webhookController.js";
import { byAddress } from "./middleware/rateLimits.js";
import adminRoutes from "./routes/adminRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import regularTripRoutes from "./routes/regularTripRoutes.js";
import ticketRoutes from "./routes/ticketRoutes.js";

const ORIGINS = [
  "http://localhost:5173",
  "https://book-now-acaca.web.app",
  "https://book-now-acaca.firebaseapp.com",
  "https://booknowbyshovon.netlify.app",
];

// Express knows it is an error handler by its four parameters.
const onError = (error, req, res, next) => {
  const status = error.status ?? 500;
  if (status < 500 || error instanceof HttpError) {
    // Ours are written for people. Others, such as broken JSON, are not.
    const message = error instanceof HttpError ? error.message : "This request does not look right.";
    return res.status(status).json({ success: false, message });
  }
  // No request body and no database message here: both can hold personal data.
  console.error(
    `${req.method} ${req.baseUrl}${req.path}:`,
    error.name,
    error.code ?? "",
    error.stack?.split("\n").slice(1, 5).join("\n"),
  );
  res.status(500).json({ success: false, message: "Something went wrong on our side. Try again soon." });
};

/** `verifyIdToken` and `stripe` are passed in so tests can use their own. */
export const createApp = ({ verifyIdToken, stripe }) => {
  const app = express();
  // Vercel puts one proxy in front. Without this every visitor has the same address.
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(cors({ origin: [...ORIGINS, process.env.CLIENT_URL].filter(Boolean) }));
  app.use(compression());
  if (process.env.NODE_ENV === "development") app.use(morgan("dev"));

  app.get("/", (req, res) => res.json({ success: true, message: "Book Now API is running" }));

  // Before the limits and the JSON reader: all of Stripe's messages come from a few addresses, and its
  // signature is made over the exact bytes it sent.
  app.post("/api/payments/webhook", express.raw({ type: () => true, limit: "500kb" }), stripeWebhook(stripe));
  app.use("/api", byAddress(), express.json({ limit: "50kb" }));
  app.get("/api/health", health);
  app.get("/api/places", getPlaces);
  app.use("/api/auth", authRoutes(verifyIdToken));
  app.use("/api/tickets", ticketRoutes(stripe));
  app.use("/api/regular-trips", regularTripRoutes);
  app.use("/api/bookings", bookingRoutes(stripe));
  app.use("/api/payments", paymentRoutes(stripe));
  app.use("/api/admin", adminRoutes(stripe));

  app.use((req, res) => res.status(404).json({ success: false, message: "We can't find this." }));
  app.use(onError);
  return app;
};
