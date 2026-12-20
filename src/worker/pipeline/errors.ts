/**
 * An error that a retry cannot fix (private video, bad input, Gemini refused
 * the video). The workflow turns it into a NonRetryableError, and the message
 * is shown to the user, so keep it short and free of secrets.
 */
export class PermanentError extends Error {
  override name = "PermanentError";
}
