import { Router } from "express";
import * as regular from "../controllers/regularTripController.js";
import { allow, authenticate, notBlocked } from "../middleware/auth.js";
import { body, idParam, regularTrip } from "../middleware/validate.js";

export default Router()
  .param("regularId", idParam)
  .use(authenticate, allow("vendor"))
  .get("/", regular.getOwn)
  .get("/:regularId", regular.getOne)
  .post("/", notBlocked, body(regularTrip), regular.add)
  .put("/:regularId", notBlocked, body(regularTrip), regular.change)
  .patch("/:regularId/stop", notBlocked, regular.stop);
