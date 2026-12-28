# SAGE-BOT LINK

Standalone WhatsApp pairing portal and SAGE1 session generator for SAGE-BOT V4.

**Created by Sage Dickson · Powered by Digital Dynamo Lab**

## What it does

- Requests a WhatsApp pairing code using the same Baileys Git dependency as the supplied SAGE-BOT V4 project.
- Displays a QR fallback if the installed Baileys build emits a QR code.
- Waits for the WhatsApp connection to open.
- Exports the complete multi-file auth state using the exact V4 portable format:

`SAGE1:` + `gzip(JSON.stringify({ version: 1, files }))` encoded as base64url, where each auth JSON file is base64 encoded.

This matches the `restoreSessionFromEnv()` implementation in the SAGE-BOT V4 project archive inspected for this build.

## Run locally

Requires Node.js 20 or newer and Git.

```bash
npm install
cp .env.example .env
npm start
```

Open `http://localhost:3000`.

## Deploy

1. Create a private GitHub repository named `SAGE-BOT-LINK`.
2. Upload the contents of this folder (not the ZIP itself), keeping `package.json`, `server.js`, `Dockerfile`, and `public/` at the repository root.
3. Create a Web Service on your host and connect the repository.
4. Choose the Dockerfile builder and deploy.
5. Expose HTTP port `3000`; use `/health` for the health check.
6. Keep one service instance. Pairing jobs are held in memory and temporary auth files live on that instance's local disk.

## Important deployment limitations

This first version is a single-instance pairing service. It uses in-memory job state and temporary local auth directories. Do not run multiple replicas or autoscaling. A restart, redeploy, or instance move can interrupt active pairing jobs. For a public production service, add durable job storage, distributed rate limiting, abuse controls, monitoring, and a secure session-delivery design before opening it widely.

The Baileys dependency is the same custom Bitbucket Git dependency referenced by the V4 project. Its actual pairing-code API support depends on the exact remote revision available at install time. If `requestPairingCode()` is absent, the page attempts to offer the QR flow. If the Git repository is private or inaccessible to your host, installation will fail until valid dependency access is configured.

## Security

- Sessions are treated as credentials and shown only once to the browser holding the random per-job token.
- Pairing requests are rate-limited and temporary records expire automatically.
- The session is not written to the public repository or server logs.
- Never send a session to anyone, paste it into screenshots, or expose it in a public issue.
- Do not use this as an unrestricted public multi-user service until the production hardening listed above is implemented.

## Licence

GPL-3.0-only. Preserve applicable third-party notices for dependencies.
