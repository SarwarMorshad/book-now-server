import { Router } from "express";
import * as bookings from "../controllers/bookingController.js";
import { allow, authenticate, notBlocked } from "../middleware/auth.js";
import { byPerson } from "../middleware/rateLimits.js";
import { body, booking, idParam } from "../middleware/validate.js";

export default () =>
  Router()
    .param("ticketId", idParam)
    .param("bookingId", idParam)
    .use(authenticate)
    .post("/", byPerson(40), body(booking), bookings.createBooking)
    .get("/my-bookings", bookings.getUserBookings)
    .get("/seats/:ticketId", bookings.getBookedSeats)
    .get("/vendor/requests", allow("vendor"), bookings.getVendorBookings)
    .get("/:bookingId", bookings.getBookingById)
    .patch("/:bookingId/accept", allow("vendor"), notBlocked, bookings.acceptBooking)
    .patch("/:bookingId/reject", allow("vendor"), bookings.rejectBooking)
    .patch("/:bookingId/cancel", bookings.cancelBooking);
