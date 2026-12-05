import { createHash, timingSafeEqual } from "node:crypto";
import process from "node:process";

/**
 * Constant-time comparison that does not leak key length through early exit.
 * @param {string} provided Candidate key.
 * @param {string} expected Configured key.
 * @returns {boolean} Whether both keys match.
 */
const safeEqual = (provided, expected) => {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

/**
 * Protect backend API routes with the configured shared API key.
 * @param {Function} getApiKey Retrieves the current key without retaining a stale environment value.
 * @returns {Function} Express middleware accepting x-api-key or Bearer credentials.
 */
export function createApiKeyMiddleware(getApiKey = () => process.env.API_KEY) {
  return (req, res, next) => {
    const provided =
      req.header("x-api-key") ||
      req.header("authorization")?.replace(/^Bearer\s+/i, "");
    const expected = getApiKey();
    if (!expected || !safeEqual(provided, expected)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  };
}
