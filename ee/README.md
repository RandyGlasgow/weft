# ee

Separately licensed — see ./LICENSE.

**Boundary rule:** code outside `ee/` must never import from `ee/`.
Imports go one direction only. `make layers` enforces it — alongside the
`packages/` → `fixtures/`,`harness/` rule, which has the same shape — so
wire that one target into CI before accepting outside contributions.
Trivial now, unfixable later.

What belongs here: SSO/SAML, RBAC, audit logging, retention policy
enforcement — things only an organisation needs. An individual engineer
should never hit a paywall.
