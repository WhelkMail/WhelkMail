# Security policy

WhelkMail stores mail account credentials and gives access to entire mailboxes,
so security reports are taken seriously and handled privately.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability. Use the repository's
GitHub Security Advisories ("Report a vulnerability" under the Security tab) to
report it privately, including:

- the affected version and deployment target (Workers, Pages or Docker),
- a description of the issue and the impact,
- reproduction steps or a proof of concept, if available.

You can expect an acknowledgement within a few days. Please allow time for a fix
and a release before publishing details.

## Supported versions

Only the latest released version receives security fixes.

## Deployment hardening

- Set a long random `APP_PASSWORD` and a unique 32-byte `TOKEN_ENC_KEY`.
- Enable two-factor authentication in Settings → Security.
- Disable `UPDATE_CHECK` if the deployment must not contact GitHub.
- Put Docker deployments behind an HTTPS reverse proxy and set
  `TRUSTED_PROXY_HOPS` to the number of proxies that actually append to
  `X-Forwarded-For` (default `1`; use `0` when exposed directly).
- Review active sessions periodically in Settings → Security and revoke the ones
  you do not recognize.

Dependencies are scanned automatically by Dependabot and `npm audit` in CI.
