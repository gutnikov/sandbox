export const REDACTED = '[redacted]';

/** Keys whose value is never safe to keep, whatever it looks like. */
const SECRET_KEY = /(token|secret|password|passwd|credential|authorization|cookie|api[_-]?key)/i;

/**
 * Values that look like credentials wherever they appear - provider errors echo them
 * into messages, and specs/provider-connections forbids storing or showing that.
 */
const SECRET_VALUE = [
  /gh[pousr]_[A-Za-z0-9]{16,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sbp_[A-Za-z0-9]{20,}/g, // Supabase access tokens
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  // Long opaque strings are the shape most provider tokens share - but so are enum names like
  // CERTIFICATE_STATUS_TYPE_VALIDATING_OWNERSHIP, which are worth keeping readable.
  /\b(?![A-Z0-9_]+\b)[A-Za-z0-9_-]{40,}\b/g,
];

export function redactString(value: string): string {
  return SECRET_VALUE.reduce((acc, pattern) => acc.replace(pattern, REDACTED), value);
}

/** Deep-redact any value before it reaches a log, an audit row, or an API response. */
export function redact<T>(value: T, depth = 0): T {
  if (depth > 8) return REDACTED as unknown as T;
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1)) as unknown as T;
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) } as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? REDACTED : redact(item, depth + 1);
    }
    return out as unknown as T;
  }
  return value;
}
