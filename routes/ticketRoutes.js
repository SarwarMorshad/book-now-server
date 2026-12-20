import { Router } from "express";
import * as tickets from "../controllers/ticketController.js";
import { allow, authenticate, notBlocked } from "../middleware/auth.js";
import { body, idParam, newTicket, ticketChanges } from "../middleware/validate.js";

const vendor = [authenticate, allow("vendor")];

export default () =>
  Router()
    .param("ticketId", idParam)
    .get("/", tickets.getAllTickets)
    .get("/classes", tickets.getClassGuide)
    .get("/latest", tickets.getLatestTickets)
    .get("/advertised", tickets.getAdvertisedTickets)
    .get("/vendor/my-tickets", vendor, tickets.getVendorTickets)
    .get("/:ticketId", tickets.getTicketById)
    .get("/:ticketId/seats", tickets.getSeatPlan)
    .post("/", vendor, notBlocked, body(newTicket), tickets.addTicket)
    .patch("/:ticketId", vendor, notBlocked, body(ticketChanges), tickets.updateTicket)
    .delete("/:ticketId", vendor, notBlocked, tickets.deleteTicket);
