# Security

## Reporting a vulnerability

Use **Security → Report a vulnerability** on this repository when private reporting is available. Include the affected revision, prerequisites, reproduction steps, observed impact, and a minimal example you have permission to share.

If private reporting is unavailable, open an issue requesting a private contact route without posting the vulnerability details. Do not attach credentials, private books, generated private narration, or live exploit links to a public issue.

## Scope

Cadence is under active development. Fixes are developed against `main`; there is no maintained release series or response-time commitment yet.

Relevant boundaries include document and article parsing, browser storage, model downloads, the native companion's process and filesystem access, and hosted speech credentials. Source and test review do not constitute an independent security audit.

## Operating the services

The Python companion is a local service. Keep it bound to loopback and configure only the reader origins you use. Its initial bootstrap is separate from a website; a browser model cache is not a native installation.

The optional Node voice service and hosted web routes require deployment configuration. Keep provider tokens on the server. Origin checks and per-process concurrency limits do not provide user authentication, account quotas, or protection against unrestricted public inference use. Add those controls at the deployment boundary before enabling a publicly accessible paid or shared backend.

Article import performs outbound server requests. Its URL, redirect, size, and public-address checks are application defenses; enforce appropriate network egress restrictions in a public deployment as well.

For data flow and deletion controls, see [models and storage](docs/user/models.md). For the supported local setup, see [development](docs/operations/development.md).
