/** An error whose message is safe, and written, for the person using the site. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
