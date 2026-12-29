import { Router } from "express";
import * as tickets from "../controllers/ticketController.js";
import { allow, authenticate, notBlocked } from "../middleware/auth.js";
import { body, idParam, newTicket, ticketChanges } from "../middleware/validate.js";

const vendor = [authenticate, allow("vendor")];

export default (stripe) =>
  Router()
    .param("ticketId", idParam)
    .get("/", tickets.getAllTickets)
    .get("/search", tickets.search)
    .get("/home", tickets.getHomeTrips)
    .get("/timetable", tickets.getTimetable)
    .get("/classes", tickets.getClassGuide)
    .get("/latest", tickets.getLatestTickets)
    .get("/advertised", tickets.getAdvertisedTickets)
    .get("/vendor/my-tickets", vendor, tickets.getVendorTickets)
    .get("/:ticketId", tickets.getTicketById)
    .get("/:ticketId/days", tickets.getOtherDays)
    .get("/:ticketId/seats", tickets.getSeatPlan)
    .post("/", vendor, notBlocked, body(newTicket), tickets.addTicket)
    .patch("/:ticketId", vendor, notBlocked, body(ticketChanges), tickets.updateTicket)
    .patch("/:ticketId/cancel", vendor, notBlocked, tickets.cancelVendorTrip(stripe))
    .delete("/:ticketId", vendor, notBlocked, tickets.deleteTicket);
