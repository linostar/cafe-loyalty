import { apiMessage, apiText, ApiError, ERROR_CODES, type ApiText, type ErrorCode } from "@cafe-loyalty/shared";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";

/** Parses request input with a shared schema; a failure becomes VALIDATION_FAILED listing each field's problem. */
export function parseInput<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }
  throw new ApiError(
    "VALIDATION_FAILED",
    apiText("Some fields are missing or not valid. Check them and try again."),
    result.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), issue: issue.message })),
  );
}

/** A RATE_LIMITED error, with Retry-After set on the reply. */
export function rateLimited(reply: FastifyReply, retryAfterSeconds: number): ApiError {
  void reply.header("retry-after", String(retryAfterSeconds));
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return new ApiError("RATE_LIMITED", minutes === 1 ? apiText("Too many attempts. Wait 1 minute and try again.") : apiMessage("Too many attempts. Wait {n} minutes and try again.", { n: minutes }));
}

/** Envelopes for errors Fastify raises itself (unparseable JSON, oversized bodies, unsupported content types). */
const FRAMEWORK_ERRORS: Readonly<Partial<Record<number, { code: ErrorCode; message: ApiText }>>> = {
  400: { code: "VALIDATION_FAILED", message: apiText("The request could not be read. Reload the page and try again.") },
  404: { code: "NOT_FOUND", message: apiText("No such page or API route. Check the address.") },
  413: { code: "PAYLOAD_TOO_LARGE", message: apiText("The request is too large. Send less at once and try again.") },
  415: { code: "UNSUPPORTED_MEDIA_TYPE", message: apiText("Send the request as JSON.") },
  429: { code: "RATE_LIMITED", message: apiText("Too many requests. Wait a minute and try again.") },
};

/** Refusals worth a log line of their own: who was refused what (not signed in, not allowed, over a limit). */
const REFUSED_STATUSES = new Set([401, 403, 429]);

/**
 * The log record of a refused request (401, 403, 429): its status, the error code when there is one, the method, the
 * route's pattern (never the raw address, which can carry a secret, a serial number or a device identifier) and the
 * caller's ids when a session or device token named one. Never a token, a header, a body or a message. handleError
 * writes it for an ApiError; a route that answers a refusal itself (PassKit's empty 401, the pilot form's 403) calls it.
 */
export function logRefusal(request: FastifyRequest, status: number, code?: ErrorCode): void {
  // The request decorators exist only inside the API plugin (access.ts), hence the optional reads.
  const { owner, operator, device } = request as Partial<Pick<FastifyRequest, "owner" | "operator" | "device">>;
  request.log.info(
    {
      ...(code === undefined ? {} : { code }),
      status,
      method: request.method,
      route: request.routeOptions.url,
      ...(owner ? { cafeId: owner.cafeId, ownerId: owner.ownerId } : {}),
      ...(operator ? { operatorId: operator.operatorId } : {}),
      ...(device ? { cafeId: device.cafeId, deviceId: device.deviceId } : {}),
    },
    "request refused",
  );
}

/**
 * Sends every error as the shared envelope (AC 28). Client errors are not logged with their message, which can
 * quote the request body (a JSON parse error does); server errors are logged in full, redacted, and sent as INTERNAL.
 * A refused request (401, 403, 429) is logged by logRefusal.
 */
export function handleError(error: FastifyError | ApiError, request: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (error instanceof ApiError) {
    if (error.status >= 500) {
      request.log.error({ err: error }, "request failed");
    } else if (REFUSED_STATUSES.has(error.status)) {
      logRefusal(request, error.status, error.code);
    }
    return reply.code(error.status).send(error.toEnvelope());
  }
  const status = error.statusCode ?? 500;
  const known = FRAMEWORK_ERRORS[status];
  if (status < 500 && known !== undefined) {
    request.log.info({ code: known.code, frameworkCode: error.code }, "request rejected");
    return reply.code(ERROR_CODES[known.code].status).send(new ApiError(known.code, known.message).toEnvelope());
  }
  if (status < 500) {
    request.log.warn({ status, frameworkCode: error.code }, "request rejected with an unmapped status");
    return reply.code(400).send(new ApiError("VALIDATION_FAILED", apiText("The request is not valid. Reload the page and try again.")).toEnvelope());
  }
  request.log.error({ err: error }, "request failed");
  return reply.code(500).send(new ApiError("INTERNAL", apiText("Something went wrong on our side. Try again in a moment.")).toEnvelope());
}
