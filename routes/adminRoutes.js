import { Router } from "express";
import * as admin from "../controllers/adminController.js";
import { allow, authenticate } from "../middleware/auth.js";
import { body, idParam, role, ticketSeen } from "../middleware/validate.js";

export default (stripe) =>
  Router()
    .param("ticketId", idParam)
    .param("userId", idParam)
    .use(authenticate, allow("admin"))
    .get("/tickets", admin.getAllTickets)
    .patch("/tickets/:ticketId/approve", body(ticketSeen), admin.approveTicket)
    .patch("/tickets/:ticketId/reject", body(ticketSeen), admin.rejectTicket)
    .patch("/tickets/:ticketId/cancel", admin.cancelAnyTrip(stripe))
    .patch("/tickets/:ticketId/advertise", admin.toggleAdvertisement)
    .get("/users", admin.getAllUsers)
    .patch("/users/:userId/role", body(role), admin.updateUserRole)
    .patch("/users/:userId/fraud", admin.blockVendor)
    .patch("/users/:userId/remove-fraud", admin.unblockVendor)
    .get("/bookings", admin.getAllBookings)
    .post("/refunds/send", admin.sendWaitingRefunds(stripe));
