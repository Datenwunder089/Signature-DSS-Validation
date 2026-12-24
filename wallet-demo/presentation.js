'use strict';
/**
 * Wallet-Demo: Ausweisen per QR-Code, angelehnt an OpenID for Verifiable Presentations 1.0 (OpenID4VP).
 *
 *   1. Die Seite legt eine Anfrage an und zeigt den QR-Code.             POST /
 *   2. Die Wallet scannt ihn und holt die Anfrage ab, genau einmal.      GET  /request/:requestId
 *   3. Die Wallet schickt den Nachweis oder eine Absage, genau einmal.   POST /response/:requestId
 *   4. Die Seite fragt den Stand ab. Die Kennung dafür kennt nur sie.    GET  /:transactionId
 *
 * Was gegenüber einer echten Wallet-Anbindung fehlt, steht in der README.
 */
const crypto = require('crypto');
const os = require('os');
const express = require('express');
const testWallet = require('./test-wallet.json');

const LIFETIME = 5 * 60 * 1000;
const MAX_OPEN = 5000;
const REQUESTED = { type: 'urn:eudi:pid:de:1', claims: ['given_name', 'family_name'] };
const LABELS = { given_name: 'Vorname', family_name: 'Nachname' };
const EXPIRED = 'Dieser QR-Code ist abgelaufen oder wurde schon benutzt. Bitte zeigen Sie einen neuen an.';

const secret = () => crypto.randomBytes(24).toString('base64url');

/** Unter dieser Adresse erreicht das Handy die Seite. "localhost" gilt dort nicht, deshalb dann die Adresse im WLAN. */
function publicUrl(req) {
    if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, '');
    let host = req.get('host');
    if (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) && !process.env.HOST) {
        const addresses = Object.values(os.networkInterfaces()).flat().filter(a => a.address.includes('.') && !a.internal).map(a => a.address);
        const lan = addresses.find(a => a.startsWith('192.168.')) || addresses.find(a => a.startsWith('10.')) || addresses[0];
        if (lan) host = host.replace(/^[^:]+/, lan);
    }
    return req.protocol + '://' + host;
}

/** Auch ein bestätigter Nachweis nützt nichts, wenn er etwas anderes enthält als angefragt. */
function compareWithRequest(result) {
    if (result.result !== 'confirmed') return result;
    const received = result.claims.filter(c => c.intact && c.value).map(c => c.name);
    const missing = REQUESTED.claims.filter(name => !received.includes(name));
    if (result.type === REQUESTED.type && !missing.length) return result;
    const text = missing.length ? 'Es fehlt: ' + missing.map(name => LABELS[name]).join(', ') + '.' : 'Die Wallet hat eine andere Art von Nachweis geschickt.';
    return { ...result, result: 'rejected', checks: [...result.checks, { id: 'request', status: 'failed', text }] };
}

/** @param validate prüft { credential, nonce, audience } mit dem Prüfdienst und liefert { status, body } */
module.exports = function (validate) {
    const router = express.Router();
    const transactions = new Map(); // Kennung der Seite -> Vorgang
    const requests = new Map();     // Kennung im QR-Code -> derselbe Vorgang

    function removeExpired() {
        for (const [id, t] of transactions) {
            if (Date.now() < t.expires) continue;
            transactions.delete(id);
            requests.delete(t.requestId);
        }
    }

    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        removeExpired();
        next();
    });

    router.post('/', (req, res) => {
        if (transactions.size >= MAX_OPEN) {
            return res.status(503).json({ error: 'Gerade sind zu viele Anfragen offen. Bitte versuchen Sie es in einigen Minuten erneut.', code: 'TOO_MANY_REQUESTS' });
        }
        const base = publicUrl(req);
        const transactionId = secret(), requestId = secret(), state = secret();
        const responseUri = base + '/api/v1/presentation/response/' + requestId;
        const t = {
            requestId, state, status: 'waiting', expires: Date.now() + LIFETIME,
            request: {
                response_type: 'vp_token', response_mode: 'direct_post',
                client_id: 'redirect_uri:' + responseUri, response_uri: responseUri,
                nonce: secret(), state,
                client_metadata: { client_name: 'SIGN8 Wallet-Demo', vp_formats_supported: { 'dc+sd-jwt': { 'sd-jwt_alg_values': ['ES256'], 'kb-jwt_alg_values': ['ES256'] } } },
                dcql_query: { credentials: [{
                    id: 'pid', format: 'dc+sd-jwt', meta: { vct_values: [REQUESTED.type] }, claims: REQUESTED.claims.map(name => ({ path: [name] }))
                }] }
            }
        };
        transactions.set(transactionId, t);
        requests.set(requestId, t);
        res.status(201).json({ transactionId, requestId, walletUrl: base + '/wallet-demo/simulator.html?id=' + requestId, expiresIn: LIFETIME / 1000 });
    });

    router.get('/request/:requestId', (req, res) => {
        const t = requests.get(req.params.requestId);
        if (!t || t.status !== 'waiting') return res.status(410).json({ error: EXPIRED, code: 'REQUEST_EXPIRED' });
        t.status = 'opened';
        res.json(t.request);
    });

    router.post('/response/:requestId', express.urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
        const t = requests.get(req.params.requestId);
        if (!t || t.status !== 'opened') return res.status(410).json({ error: EXPIRED, code: 'REQUEST_EXPIRED' });
        if (req.body.state !== t.state) return res.status(400).json({ error: 'Die Antwort gehört nicht zu dieser Anfrage.', code: 'WRONG_STATE' });
        if (req.body.error) {
            t.status = 'denied';
            return res.json({});
        }
        let credentials;
        try { credentials = JSON.parse(req.body.vp_token).pid; } catch (e) { /* wird unten abgelehnt */ }
        if (!Array.isArray(credentials) || credentials.length !== 1 || typeof credentials[0] !== 'string') {
            return res.status(400).json({ error: 'Die Antwort enthält keinen Nachweis (vp_token).', code: 'INVALID_RESPONSE' });
        }
        t.status = 'checking';
        t.expires = Date.now() + LIFETIME; // damit die Seite das Ergebnis noch abholen kann
        res.json({}); // Die Wallet ist fertig, das Ergebnis erfährt nur die Seite
        try {
            const answer = await validate({ credential: credentials[0], nonce: t.request.nonce, audience: t.request.client_id });
            if (answer.status === 200) t.result = compareWithRequest(answer.body);
            if (answer.status === 400) t.error = answer.body.error;
        } catch (e) {
            console.error('Wallet-Demo: Prüfung fehlgeschlagen', e);
        }
        t.status = t.result ? 'done' : 'failed';
        if (!t.result && !t.error) t.error = 'Der Prüfdienst ist gerade nicht erreichbar. Bitte versuchen Sie es später erneut.';
    });

    /** Ersetzt den Schlüsselspeicher der Wallet: unterschreibt mit dem öffentlich bekannten Testschlüssel. */
    router.post('/test-wallet', (req, res) => {
        const { card, nonce, audience, claims } = req.body || {};
        const chosen = Object.hasOwn(testWallet.cards, card) && testWallet.cards[card];
        if (!chosen || typeof nonce !== 'string' || typeof audience !== 'string' || !Array.isArray(claims)) {
            return res.status(400).json({ error: 'Erforderlich sind "card" (gueltig oder widerrufen), "nonce", "audience" und "claims".', code: 'INVALID_REQUEST' });
        }
        const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
        const shown = Object.keys(chosen.disclosures).filter(name => claims.includes(name)).map(name => chosen.disclosures[name]);
        const credential = [chosen.jwt, ...shown].join('~') + '~';
        const proof = encode({ alg: 'ES256', typ: 'kb+jwt' }) + '.' + encode({
            iat: Math.floor(Date.now() / 1000), aud: audience, nonce, sd_hash: crypto.createHash('sha256').update(credential).digest('base64url')
        });
        const key = crypto.createPrivateKey({ key: testWallet.key, format: 'jwk' });
        res.json({ credential: credential + proof + '.' + crypto.sign('sha256', Buffer.from(proof), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url') });
    });

    router.get('/:transactionId', (req, res) => {
        const t = transactions.get(req.params.transactionId);
        if (!t) return res.status(404).json({ error: EXPIRED, code: 'REQUEST_EXPIRED' });
        res.json({ status: t.status, result: t.result, error: t.error });
    });

    router.use((err, req, res, next) => {
        const tooLarge = err.status === 413;
        res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Die Antwort ist zu groß (maximal 64 KB).' : 'Die Antwort konnte nicht gelesen werden.', code: 'INVALID_RESPONSE' });
    });
    return router;
};
