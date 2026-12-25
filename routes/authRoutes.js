import { Router } from "express";
import { logIn, logOut, updateProfile } from "../controllers/authController.js";
import { authenticate } from "../middleware/auth.js";
import { logins } from "../middleware/rateLimits.js";
import { body, login, profile } from "../middleware/validate.js";

export default (verifyIdToken) =>
  Router()
    .post("/register-or-login", logins(), body(login), logIn(verifyIdToken))
    .post("/logout", authenticate, logOut)
    .patch("/update-profile", authenticate, body(profile), updateProfile);
