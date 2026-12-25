# OpenCode v2.6.7 contract fixtures

This directory contains a small, pinned, anonymized subset of the OpenCode
`v2.6.7` API contract and synthetic response fixtures for Gateway tests.

- `provenance.json` records the upstream source URL/tag, full-source SHA-256,
  selected operations and the digest of `openapi-subset.json`. Digest values
  are computed over UTF-8 text with LF line endings; tests normalize CRLF
  introduced by a Windows checkout before hashing.
- `openapi-subset.json` contains only R1-relevant operations and the schemas
  transitively referenced by them. The full upstream document is not vendored.
- `responses/` contains synthetic JSON examples with no user data, credentials,
  session history or real machine paths.

Source: `https://github.com/anomalyco/opencode/blob/v2.6.7/packages/protocol/openapi.json`
(OpenAPI 3.1.0). The response fixtures are validated against the pinned subset.
If the contract is intentionally updated, regenerate the subset/provenance from
a newly reviewed OpenCode tag instead of editing the pinned values in place.
