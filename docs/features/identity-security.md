# Identity and security

## Accounts Service

The browser authenticates with Accounts Service directly. Registration, unified login, optional OAuth, logout, refresh, profile changes and session management are not proxied through the commerce backend. The Accounts Service contract supports POST /auth/login with the existing role code. CreamyCream Core does not call login or registration endpoints. Accounts Service is the identity authority and signs access tokens using RSA private keys. Commerce stores only the corresponding public key and verifies JWT claims locally. No commerce-side password or refresh token is needed.

## Role and permission pipeline

CUSTOMER is the default shopper role; STORE_ADMIN is the default store-management role. They are configured by ROLE_CUSTOMER and ROLE_STORE_ADMIN and must be provisioned in Accounts Service before use. On a fresh Accounts Service database only ACCOUNT_ADMIN and GUEST are seeded; existing legacy CUSTOMER and STORE_ADMIN retain their user assignments. Core does not create roles. ACCOUNT_ADMIN, GUEST and PASSWORD_CHANGE_REQUIRED are explicitly excluded from commerce role mapping. Other application roles (e.g. JOBIS) cannot enter commerce routes unless intentionally mapped as a commerce role. Incoming requests pass through shared Redis rate limiting, JWT validation, role guard, permission guard (only where explicitly required), Zod validation, resource ownership and business logic. Public endpoints are explicitly decorated; unclassified protected routes fail closed. The verified sub is the resource owner, never an untrusted userId.

AccountsClient still fetches the current profile for review snapshots and validates targeted user IDs for admin voucher/notification assignment. The latter uses the caller's bearer token and requires the Accounts Service user.read permission; grant it intentionally to STORE_ADMIN through Accounts Service RBAC if those features are required. The commerce endpoint guard checks this permission before forwarding. Account profile and target validation require an active non-guest account with one of the two configured commerce role codes; unrelated application roles cannot receive commerce vouchers or notifications. The backend does not bypass Accounts Service permissions. The shared Accounts Service user.read permission itself is not scoped to an application, so grant it only where necessary. Public registration roles must not have account-administration permissions.

Browser security: explicit CORS origins, Authorization header, no credentialed CORS, Helmet, no cache on authenticated responses, no x-powered-by, limited JSON bodies. There are no cookie-authenticated commerce mutations; CSRF protection for Accounts Service remains in that service. JWT logout/revocation may take effect at commerce only when the current access token expires (at most 15 minutes); no introspection or JWKS rotation is introduced.

## Rate limiting and logs

Redis shares a fixed-window counter and block period across instances (atomic Lua). The global default is 120 requests/minute per route/IP; checkout and Snap initiation have tighter IP limits. Additionally, authenticated checkout, Snap and cancel are limited to 10 requests per account per minute; sync to 20. Forwarded IPs are trusted only from explicitly configured ingress IPs. Rate limiting fails closed when Redis is unavailable. Production logging uses structured stdout with redacted sensitive HTTP headers. Provider server keys are server-only.

## Accounts Service migration compatibility

Source reviewed against Accounts Service Axum revision c0fe0e0a1337793c62203c7a5eed3b9eca645b82. RS256 claims, user UUIDs and profile response envelope remain compatible. No new authentication service, database migration, endpoint, token type, or environment variable is required in Core. Existing offline JWT revocation behavior remains unchanged. Production Accounts Service CI has not been validated; this review does not establish live deployment compatibility.
