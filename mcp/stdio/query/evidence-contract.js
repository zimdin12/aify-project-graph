

/**
 * Fields present but deprecated, with the reason a reader should stop consuming them.
 * Machine-readable on purpose: a consumer can assert it is not reading a deprecated field, and
 * the removal commit has a list it cannot forget to check.
 */
export const DEPRECATED_EVIDENCE_FIELDS = Object.freeze({
  degraded: 'true on EVERY successful answer under a standing cause, so it does not discriminate. '
    + 'Read `cause` (null = no known limitation) and `exhaustive` instead. Removed in contract 2.',
  operationallyDegraded: 'added 2026-08-25 as the wrong remedy to a correct diagnosis — a second '
    + 'overlapping boolean placed before the fields that govern action. Read `cause`. '
    + 'Removed in contract 2.',
});
