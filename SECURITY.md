# Security

## Report a vulnerability

Do not open a public issue for a security bug. Use GitHub Security Advisories on `patleeman/pitchfork` instead:

1. Open the repo's **Security** tab.
2. Choose **Report a vulnerability**.
3. Describe the issue, the affected version, and steps to reproduce it.

Keep the report private until a fix ships. We will confirm receipt, agree on a fix plan, and publish the advisory when the fix is ready.

## Trust boundaries

### The daemon (`fkd`)

`fkd` listens on loopback by default. Treat loopback as trusted only for the local user. Before binding beyond loopback:

- Set an API token with `PITCHFORK_API_TOKEN` or `PITCHFORK_API_TOKEN_FILE`. A missing or empty token file can leave authentication disabled.
- Restrict access to a private network, such as Tailscale, or an equivalent encrypted network with access rules.
- Check that an unauthenticated request to `/api/v1/approvals` returns HTTP 401 before allowing peers to connect.

Health checks and public extension routes can stay open even with a token. MCP uses separate scoped tokens.

### Clients

Desktop, Mobile, and Rex connect to `fkd` over the network. Use the same token for remote clients and runners. Pairing QR codes can carry a token, so treat shared QR codes as secrets.

### Extensions and panels

Extensions run in the daemon process. Trust them like code in the repo. Do not install untrusted extensions.

Web panels render in a sandboxed frame. Do not trust panel content as instructions. Panels must not be able to call the daemon API directly.

### Secrets

Secrets, such as API tokens and provider keys, live outside the repo. Store token files with `0600` permissions. Never log secrets to the ledger, chat, or logs. Never commit them. Use `PITCHFORK_API_TOKEN_FILE` for a private, nonempty file.

## Supported versions

Security fixes target the latest `main` branch and the newest released version. Older versions do not get backports unless we announce otherwise.

## Scope

In scope: the daemon, clients, and default extensions in this repo. Out of scope: third-party providers, your own private network setup, and issues that need a token you did not configure.
