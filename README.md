# SAGE-BOT LINK

**SAGE-BOT V4 WhatsApp Pair Code & QR Linker**

Created by **Sage Dickson**  
Powered by **Digital Dynamo Lab**

This project keeps the original Knight Bot pairing and QR connection flow with minimal changes. The visible branding and user-facing messages have been updated for SAGE-BOT. The Baileys connection and pairing logic have intentionally been left unchanged.

## Run locally

1. Install Node.js 20 or newer.
2. Install dependencies:

```bash
npm install
```

3. Start the server:

```bash
npm start
```

4. Open `http://localhost:8000` in your browser.

## Important session compatibility note

This original pairing project currently sends a `creds.json` file. SAGE-BOT V4's `SAGE1:` importer expects a complete multi-file Baileys auth bundle. Rebranding does not convert the session format. Do not assume the downloaded credentials file can be imported into V4 until the compatibility adapter has been implemented and tested.

## Credits and license

Branding and SAGE-BOT integration by **Sage Dickson / Digital Dynamo Lab**. The original project license is retained in `LICENSE`; third-party license obligations remain applicable.
