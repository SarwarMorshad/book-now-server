import { Router } from "express";
import * as bookings from "../controllers/bookingController.js";
import { allow, authenticate } from "../middleware/auth.js";
import { byPerson } from "../middleware/rateLimits.js";
import { body, booking, idParam, ticketCheck, ticketReturn } from "../middleware/validate.js";

export default (stripe) =>
  Router()
    .param("bookingId", idParam)
    .use(authenticate)
    .post("/", byPerson("book", 40), body(booking), bookings.createBooking)
    .get("/my-bookings", bookings.getUserBookings)
    .get("/vendor", allow("vendor"), bookings.getVendorBookings)
    .post("/check", allow("vendor"), body(ticketCheck), bookings.checkVendorTicket)
    .patch("/:bookingId/board", allow("vendor"), bookings.boardPassengers)
    .get("/:bookingId", bookings.getBookingById)
    .patch("/:bookingId/cancel", byPerson("let-go", 40), bookings.cancelBooking(stripe))
    .patch("/:bookingId/cancel-ticket", byPerson("cancel", 40), body(ticketReturn), bookings.cancelPaidTicket(stripe));
