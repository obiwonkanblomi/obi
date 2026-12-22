# Security Policy

Obi stores account credentials and ownership evidence, so we take reports
seriously and prefer private disclosure.

## Reporting a vulnerability

Email **security@obi.lat** with:

- a description of the issue and its impact,
- steps to reproduce (a proof of concept helps),
- the affected component (app, API, deploy scripts).

Please do **not** open a public issue for a vulnerability.

We aim to acknowledge within 72 hours and to ship a fix or mitigation within
30 days for confirmed critical issues. We're happy to credit you in the
release notes unless you prefer otherwise.

## In scope

- Authentication, session handling, recovery keys
- Ownership certificates, fingerprints, and the verification flow
- Upload and media processing paths
- Any server-side request forgery, injection, or authorization bypass

## Out of scope

- Findings that require a compromised device or leaked credentials
- Denial of service through resource exhaustion on unauthenticated endpoints
  (report it anyway if it's cheap to trigger)
- Third-party services we merely link to

## Safe harbour

We will not pursue legal action against researchers who act in good faith,
stay within their own accounts, avoid privacy violations, and give us
reasonable time to fix the issue before disclosure.
