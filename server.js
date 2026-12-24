'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const openApiSpec = require('./api/openapi.json');
const { version } = require('./package.json');
const { checkAdditions, buildMatchResponse, buildValidationSummary } = require('./api/match-logic');
const presentation = require('./wallet-demo/presentation');

const app = express();
const PORT = process.env.PORT || 3000;
const SVA_API_URL = process.env.SVA_API_URL || 'https://api.uat.sign8.eu/sva/v1/validation/document/raw';
const WALLET_SERVICE_URL = process.env.WALLET_SERVICE_URL || 'http://127.0.0.1:8090';

// Behind a local reverse proxy (deploy/nginx.conf.example) use the protocol the visitor actually sees
app.set('trust proxy', 'loopback');
app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(function (err, req, res, next) {
    res.status(err.status || 400).json({ error: err.status === 413 ? 'Das Dokument ist zu groß.' : 'Die Anfrage konnte nicht gelesen werden.', code: 'INVALID_REQUEST' });
});

app.use(express.static(path.join(__dirname), {
    index: 'index.html',
    extensions: ['html']
}));

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, {
    customCss: '.swagger-ui .topbar { background-color: #1E6568; }',
    customSiteTitle: 'SIGN8 Signature-DSS-Validation API'
}));

app.get('/api/v1/openapi.json', function (req, res) {
    var spec = JSON.parse(JSON.stringify(openApiSpec));
    spec.servers = [{ url: req.protocol + '://' + req.get('host'), description: 'Aktueller Server' }];
    res.json(spec);
});

function svaUnavailable() {
    throw Object.assign(new Error('Die SIGN8 SVA API ist nicht erreichbar. Bitte versuchen Sie es später erneut.'), { statusCode: 502 });
}

async function callSvaApi(document) {
    var resp = await fetch(SVA_API_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ document: document })
    }).catch(svaUnavailable);
    if (!resp.ok) {
        var body;
        try { body = await resp.json(); } catch (e) { body = {}; }
        var err = new Error(body.message || body.error || 'Der Prüfdienst konnte das Dokument nicht verarbeiten (HTTP ' + resp.status + '). Möglicherweise ist die PDF-Datei beschädigt oder mit einem Passwort geschützt. Sonst versuchen Sie es bitte später erneut.');
        err.statusCode = resp.status >= 500 ? 502 : resp.status;
        throw err;
    }
    return checkAdditions(await resp.json().catch(svaUnavailable), document);
}

// ── POST /api/v1/validate ───────────────────────────────

app.post('/api/v1/validate', async function (req, res) {
    try {
        if (!req.body.document) {
            return res.status(400).json({ error: 'Feld "document" (Base64-kodiertes PDF) ist erforderlich.', code: 'MISSING_DOCUMENT' });
        }
        var dssData = await callSvaApi(req.body.document);
        res.json(dssData);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message, code: 'VALIDATION_ERROR' });
    }
});

// ── POST /api/v1/validate/summary ───────────────────────

app.post('/api/v1/validate/summary', async function (req, res) {
    try {
        if (!req.body.document) {
            return res.status(400).json({ error: 'Feld "document" (Base64-kodiertes PDF) ist erforderlich.', code: 'MISSING_DOCUMENT' });
        }
        var dssData = await callSvaApi(req.body.document);
        res.json(buildValidationSummary(dssData));
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message, code: 'VALIDATION_ERROR' });
    }
});

// ── POST /api/v1/match/organization ─────────────────────

app.post('/api/v1/match/organization', async function (req, res) {
    try {
        if (!req.body.document) {
            return res.status(400).json({ error: 'Feld "document" (Base64-kodiertes PDF) ist erforderlich.', code: 'MISSING_DOCUMENT' });
        }
        if (!req.body.organization || !req.body.organization.name) {
            return res.status(400).json({ error: 'Feld "organization.name" ist erforderlich.', code: 'MISSING_ORG_NAME' });
        }

        var dssData = await callSvaApi(req.body.document);
        var matchInput = {
            type: 'org',
            name: req.body.organization.name,
            country: req.body.organization.country || '',
            orgId: req.body.organization.organizationId || ''
        };
        var matchResult = buildMatchResponse(dssData, matchInput);
        matchResult.validation = buildValidationSummary(dssData);
        res.json(matchResult);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message, code: 'MATCH_ERROR' });
    }
});

// ── POST /api/v1/match/person ───────────────────────────

app.post('/api/v1/match/person', async function (req, res) {
    try {
        if (!req.body.document) {
            return res.status(400).json({ error: 'Feld "document" (Base64-kodiertes PDF) ist erforderlich.', code: 'MISSING_DOCUMENT' });
        }
        if (!req.body.person || !req.body.person.givenName || !req.body.person.surname) {
            return res.status(400).json({ error: 'Felder "person.givenName" und "person.surname" sind erforderlich.', code: 'MISSING_PERSON_DATA' });
        }

        var dssData = await callSvaApi(req.body.document);
        var matchInput = {
            type: 'person',
            givenName: req.body.person.givenName || '',
            surname: req.body.person.surname || '',
            country: req.body.person.country || '',
            serialNumber: req.body.person.serialNumber || ''
        };
        var matchResult = buildMatchResponse(dssData, matchInput);
        matchResult.validation = buildValidationSummary(dssData);
        res.json(matchResult);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message, code: 'MATCH_ERROR' });
    }
});

// ── GET /api/v1/health ──────────────────────────────────

app.get('/api/v1/health', async function (req, res) {
    var svaStatus = 'unknown';
    try {
        var resp = await fetch(SVA_API_URL, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
        svaStatus = resp.ok || resp.status === 405 ? 'reachable' : 'error (' + resp.status + ')';
    } catch (e) {
        svaStatus = 'unreachable';
    }
    res.json({ status: 'ok', version: version, svaApi: svaStatus, timestamp: new Date().toISOString() });
});

// ── Wallet-Demo: leitet an den Prüfdienst aus wallet-demo/service weiter ──

async function callWalletService(path, options) {
    try {
        var resp = await fetch(WALLET_SERVICE_URL + path, Object.assign({ signal: AbortSignal.timeout(20000) }, options));
        return { status: resp.status, body: await resp.json() };
    } catch (e) {
        return { status: 503, body: { error: 'Der Prüfdienst der Wallet-Demo läuft nicht.', code: 'WALLET_SERVICE_UNAVAILABLE' } };
    }
}

app.get('/api/v1/credential/health', async function (req, res) {
    var answer = await callWalletService('/health');
    res.status(answer.status).json(answer.body);
});

app.post('/api/v1/credential/validate', async function (req, res) {
    var body = JSON.stringify(req.body);
    if (Buffer.byteLength(body) > 1024 * 1024) {
        return res.status(413).json({ error: 'Der Nachweis ist zu groß (maximal 1 MB).', code: 'CREDENTIAL_TOO_LARGE' });
    }
    var answer = await callWalletService('/validate', { method: 'POST', body: body });
    if (answer.body.error && !answer.body.code) answer.body.code = 'CREDENTIAL_ERROR';
    res.status(answer.status).json(answer.body);
});

app.use('/api/v1/presentation', presentation(function (request) {
    return callWalletService('/validate', { method: 'POST', body: JSON.stringify(request) });
}));

app.listen(PORT, process.env.HOST, function () {
    console.log('SIGN8 Signature-DSS-Validation API running on port ' + PORT);
    console.log('  Frontend:  http://localhost:' + PORT + '/');
    console.log('  API Docs:  http://localhost:' + PORT + '/api-docs');
    console.log('  OpenAPI:   http://localhost:' + PORT + '/api/v1/openapi.json');
    console.log('  Health:    http://localhost:' + PORT + '/api/v1/health');
});

module.exports = app;
