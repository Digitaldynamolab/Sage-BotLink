
import express from 'express';
import fs from 'fs';
import pino from 'pino';
import {
    makeWASocket,
    useMultiFileAuthState,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import zlib from 'zlib';

const router = express.Router();

function removeFile(filePath) {
    try {
        if (!fs.existsSync(filePath)) return false;
        fs.rmSync(filePath, { recursive: true, force: true });
        return true;
    } catch (error) {
        console.error('Error removing file:', error);
        return false;
    }
}

// Convert the complete Baileys authentication folder
// into the SAGE1 format expected by Sage-Bot V4.
async function createSageSession(authDirectory) {
    const entries = await fs.promises.readdir(authDirectory, {
        withFileTypes: true
    });

    const files = {};

    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;

        const filePath = `${authDirectory}/${entry.name}`;
        const content = await fs.promises.readFile(filePath);

        files[entry.name] = content.toString('base64');
    }

    if (!files['creds.json']) {
        throw new Error('Session export failed: creds.json not found');
    }

    if (Object.keys(files).length < 2) {
        throw new Error('Session export incomplete: authentication key files not found');
    }

    const payload = Buffer.from(
        JSON.stringify({ version: 1, files }),
        'utf8'
    );

    return 'SAGE1:' + zlib.gzipSync(payload, {
        level: 9
    }).toString('base64url');
}

router.get('/', async (req, res) => {
    const sessionId =
        Date.now().toString() +
        Math.random().toString(36).substr(2, 9);

    const dirs = `./qr_sessions/session_${sessionId}`;

    if (!fs.existsSync('./qr_sessions')) {
        fs.mkdirSync('./qr_sessions', { recursive: true });
    }

    async function initiateSession() {
        if (!fs.existsSync(dirs)) {
            fs.mkdirSync(dirs, { recursive: true });
        }

        const { state, saveCreds } = await useMultiFileAuthState(dirs);

        try {
            const { version } = await fetchLatestBaileysVersion();

            let qrGenerated = false;
            let responseSent = false;
            let sessionDelivered = false;
            let reconnectAttempts = 0;
            const maxReconnectAttempts = 3;

            const handleQRCode = async (qr) => {
                if (qrGenerated || responseSent) return;

                qrGenerated = true;

                console.log('QR Code generated. Scan it with WhatsApp.');

                try {
                    const qrDataURL = await QRCode.toDataURL(qr, {
                        errorCorrectionLevel: 'M',
                        type: 'image/png',
                        quality: 0.92,
                        margin: 1,
                        color: {
                            dark: '#000000',
                            light: '#FFFFFF'
                        }
                    });

                    if (!responseSent) {
                        responseSent = true;

                        await res.send({
                            qr: qrDataURL,
                            message: 'QR Code Generated! Scan it with WhatsApp.',
                            instructions: [
                                '1. Open WhatsApp on your phone',
                                '2. Go to Settings > Linked Devices',
                                '3. Tap Link a Device',
                                '4. Scan the QR code above'
                            ]
                        });
                    }
                } catch (error) {
                    console.error('QR generation error:', error);

                    if (!responseSent) {
                        responseSent = true;
                        res.status(500).send({
                            code: 'Failed to generate QR code'
                        });
                    }
                }
            };

            const socketConfig = {
                version,
                logger: pino({ level: 'silent' }),
                browser: Browsers.windows('Chrome'),
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(
                        state.keys,
                        pino({ level: 'fatal' })
                    )
                },
                markOnlineOnConnect: false,
                generateHighQualityLinkPreview: false,
                defaultQueryTimeoutMs: 60000,
                connectTimeoutMs: 60000,
                keepAliveIntervalMs: 30000,
                retryRequestDelayMs: 250,
                maxRetries: 5
            };

            let sock = makeWASocket(socketConfig);

            const handleConnectionUpdate = async (update) => {
                const { connection, lastDisconnect, qr } = update;

                console.log(
                    `Connection update: ${connection || 'undefined'}`
                );

                if (qr && !qrGenerated) {
                    await handleQRCode(qr);
                }

                if (connection === 'open' && !sessionDelivered) {
                    console.log('WhatsApp connected successfully!');

                    try {
                        // Allow the latest credentials to be written.
                        await new Promise(resolve => setTimeout(resolve, 1500));

                        await saveCreds();

                        const sageSession = await createSageSession(dirs);

                        const meId = sock.authState?.creds?.me?.id;
                        const userJid = meId
                            ? jidNormalizedUser(meId)
                            : null;

                        if (!userJid) {
                            throw new Error(
                                'Could not determine linked WhatsApp account'
                            );
                        }

                        await sock.sendMessage(userJid, {
                            document: Buffer.from(sageSession, 'utf8'),
                            mimetype: 'text/plain',
                            fileName: 'SAGE-BOT-V4-SESSION.txt',
                            caption:
                                '🔐 *SAGE-BOT V4 SESSION*\n\n' +
                                'Copy the complete contents of this file into ' +
                                'the SESSION setting of your Sage-Bot V4 deployment.\n\n' +
                                'Never share this file with anyone.'
                        });

                        sessionDelivered = true;

                        console.log(
                            'Complete SAGE1 session delivered to:',
                            userJid
                        );

                        await sock.sendMessage(userJid, {
                            text:
                                '✅ *SAGE-BOT V4 CONNECTION SUCCESSFUL*\n\n' +
                                'Your session file has been generated.\n' +
                                'Powered by Digital Dynamo Lab.'
                        });

                        await sock.sendMessage(userJid, {
                            text:
                                '⚠️ *SECURITY WARNING*\n\n' +
                                'Never share your session file. ' +
                                'Anyone with it may gain access to your WhatsApp account.\n\n' +
                                'Created by Sage Dickson · Digital Dynamo Lab.'
                        });

                    } catch (error) {
                        console.error(
                            'Session creation or delivery failed:',
                            error
                        );
                    }

                    if (sessionDelivered) {
                        setTimeout(() => {
                            console.log('Cleaning temporary QR session files...');
                            removeFile(dirs);
                        }, 15000);
                    } else {
                        console.error(
                            'Session files retained because delivery failed:',
                            dirs
                        );
                    }
                }

                if (connection === 'close') {
                    console.log('WhatsApp connection closed.');

                    if (lastDisconnect?.error) {
                        console.log(
                            'Disconnect error:',
                            lastDisconnect.error
                        );
                    }

                    const statusCode =
                        lastDisconnect?.error?.output?.statusCode;

                    if (statusCode === 401) {
                        console.log('Logged out. A new QR code is required.');
                        removeFile(dirs);
                    } else if (
                        statusCode === 515 ||
                        statusCode === 503
                    ) {
                        reconnectAttempts++;

                        if (reconnectAttempts <= maxReconnectAttempts) {
                            console.log(
                                `Reconnect attempt ${reconnectAttempts}/${maxReconnectAttempts}`
                            );

                            setTimeout(() => {
                                try {
                                    sock = makeWASocket(socketConfig);
                                    sock.ev.on(
                                        'connection.update',
                                        handleConnectionUpdate
                                    );
                                    sock.ev.on('creds.update', saveCreds);
                                } catch (error) {
                                    console.error(
                                        'Reconnect failed:',
                                        error
                                    );
                                }
                            }, 2000);
                        } else {
                            console.error('Maximum reconnect attempts reached.');

                            if (!responseSent) {
                                responseSent = true;
                                res.status(503).send({
                                    code: 'Connection failed after multiple attempts'
                                });
                            }
                        }
                    }
                }
            };

            sock.ev.on('connection.update', handleConnectionUpdate);
            sock.ev.on('creds.update', saveCreds);

            setTimeout(() => {
                if (!responseSent) {
                    responseSent = true;

                    res.status(408).send({
                        code: 'QR generation timeout'
                    });

                    removeFile(dirs);
                }
            }, 30000);

        } catch (error) {
            console.error('Error initializing session:', error);

            if (!res.headersSent) {
                res.status(503).send({
                    code: 'Service Unavailable'
                });
            }

            removeFile(dirs);
        }
    }

    await initiateSession();
});

process.on('uncaughtException', (error) => {
    const message = String(error);

    const ignoredErrors = [
        'conflict',
        'not-authorized',
        'Socket connection timeout',
        'rate-overlimit',
        'Connection Closed',
        'Timed Out',
        'Value not found',
        'Stream Errored',
        'statusCode: 515',
        'statusCode: 503'
    ];

    if (ignoredErrors.some(item => message.includes(item))) return;

    console.log('Caught exception:', error);
});

export default router;
