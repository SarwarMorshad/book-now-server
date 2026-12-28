import { Router } from "express";
import { confirmPayment, createPaymentIntent, getUserTransactions } from "../controllers/paymentController.js";
import { authenticate } from "../middleware/auth.js";
import { byPerson } from "../middleware/rateLimits.js";
import { body, paymentDone, paymentStart } from "../middleware/validate.js";

export default (stripe) =>
  Router()
    .use(authenticate)
    .post("/create-payment-intent", byPerson("pay", 40), body(paymentStart), createPaymentIntent(stripe))
    .post("/confirm-payment", byPerson("confirm", 40), body(paymentDone), confirmPayment(stripe))
    .get("/transactions", getUserTransactions);
