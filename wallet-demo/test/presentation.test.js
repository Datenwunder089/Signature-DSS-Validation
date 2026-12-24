'use strict';
// Ausweisen per QR-Code, hier mit einem Ersatz für den Prüfdienst. Mit echter Prüfung: service.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const skip = fs.existsSync(path.join(__dirname, '../../node_modules')) ? false : 'npm install fehlt';
const CONFIRMED = {
    result: 'confirmed', type: 'urn:eudi:pid:de:1', checks: [],
    claims: [{ name: 'given_name', value: 'ERIKA', intact: true }, { name: 'family_name', value: 'MUSTERMANN', intact: true }]
};

test('Ausweisen per QR-Code', { skip }, async t => {
    let answer, asked;
    const app = require('express')();
    app.use(require('express').json());
    app.use('/api/v1/presentation', require('../presentation')(async request => { asked = request; return answer; }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const base = 'http://127.0.0.1:' + server.address().port + '/api/v1/presentation';
    const call = async (url, init) => { const r = await fetch(base + url, init); return { status: r.status, json: await r.json() }; };
    const create = async () => (await call('', { method: 'POST' })).json;
    const respond = (id, fields) => call('/response/' + id, { method: 'POST', body: new URLSearchParams(fields) });
    const state = async id => {
        for (;;) {
            const { json } = await call('/' + id);
            if (json.status !== 'checking') return json;
        }
    };
    const scan = async () => { const session = await create(); return { ...session, request: (await call('/request/' + session.requestId)).json }; };
    t.beforeEach(() => { answer = { status: 200, body: CONFIRMED }; asked = null; });

    await t.test('Vom QR-Code bis zum Ergebnis', async () => {
        const session = await create();
        assert.ok(session.walletUrl.endsWith('/wallet-demo/simulator.html?id=' + session.requestId));
        assert.ok(!session.walletUrl.includes(session.transactionId), 'Der QR-Code darf den Zugang zum Ergebnis nicht verraten');
        assert.strictEqual((await state(session.transactionId)).status, 'waiting');
        const { json: request } = await call('/request/' + session.requestId);
        assert.strictEqual((await state(session.transactionId)).status, 'opened');
        assert.deepStrictEqual((await respond(session.requestId, { state: request.state, vp_token: '{"pid":["nachweis"]}' })).json, {});
        assert.deepStrictEqual(await state(session.transactionId), { status: 'done', result: CONFIRMED });
        assert.deepStrictEqual(asked, { credential: 'nachweis', nonce: request.nonce, audience: request.client_id });
    });

    await t.test('Jeder QR-Code gilt nur einmal, jede Anfrage ist anders', async () => {
        const a = await scan(), b = await scan();
        for (const key of ['nonce', 'state', 'client_id']) assert.notStrictEqual(a.request[key], b.request[key]);
        assert.strictEqual((await call('/request/' + a.requestId)).status, 410);
        const fields = { state: a.request.state, vp_token: '{"pid":["x"]}' };
        assert.strictEqual((await respond(b.requestId, fields)).status, 400, 'state einer anderen Anfrage');
        assert.strictEqual((await respond(a.requestId, fields)).status, 200);
        assert.strictEqual((await respond(a.requestId, fields)).status, 410);
        assert.strictEqual((await respond((await create()).requestId, fields)).status, 410, 'Anfrage nie abgeholt');
    });

    await t.test('Die Kennung aus dem QR-Code öffnet das Ergebnis nicht', async () => {
        const session = await scan();
        assert.strictEqual((await call('/' + session.requestId)).status, 404);
        assert.strictEqual((await call('/request/' + session.transactionId)).status, 410);
    });

    await t.test('Ablehnen, unbrauchbare Antworten und Ausfall', async t => {
        const denied = await scan();
        await respond(denied.requestId, { state: denied.request.state, error: 'access_denied' });
        assert.deepStrictEqual(await state(denied.transactionId), { status: 'denied' });
        assert.strictEqual(asked, null);

        const broken = await scan();
        for (const vp_token of ['', 'x', 'null', '[]', '{}', '{"pid":"x"}', '{"pid":[]}', '{"pid":["a","b"]}', '{"pid":[5]}']) {
            assert.strictEqual((await respond(broken.requestId, { state: broken.request.state, vp_token })).status, 400, vp_token);
        }
        assert.strictEqual((await respond(broken.requestId, { state: broken.request.state, vp_token: 'x'.repeat(70000) })).status, 413);
        t.mock.method(console, 'error', () => {});
        for (answer of [{ status: 503, body: { error: 'x' } }, { status: 200, body: null }, { status: 200, body: { result: 'confirmed' } }, undefined]) {
            const session = await scan();
            await respond(session.requestId, { state: session.request.state, vp_token: '{"pid":["x"]}' });
            const failed = await state(session.transactionId);
            assert.strictEqual(failed.status, 'failed');
            assert.match(failed.error, /nicht erreichbar/);
        }
    });

    await t.test('Ein bestätigter Nachweis muss auch zur Anfrage passen', async () => {
        for (const body of [{ ...CONFIRMED, claims: CONFIRMED.claims.slice(0, 1) }, { ...CONFIRMED, claims: [] }, { ...CONFIRMED, type: 'urn:eudi:pid:1' }]) {
            answer = { status: 200, body };
            const session = await scan();
            await respond(session.requestId, { state: session.request.state, vp_token: '{"pid":["x"]}' });
            const { result } = await state(session.transactionId);
            assert.strictEqual(result.result, 'rejected');
            assert.deepStrictEqual(result.checks.map(c => c.id + ':' + c.status), ['request:failed']);
        }
    });

    await t.test('Nach fünf Minuten ist Schluss', async t => {
        const session = await create();
        t.mock.method(Date, 'now', () => new Date().getTime() + 5 * 60 * 1000);
        assert.strictEqual((await call('/request/' + session.requestId)).status, 410);
        assert.strictEqual((await call('/' + session.transactionId)).status, 404);
    });

    await t.test('Die Test-Wallet gibt nur frei, was angefragt ist', async () => {
        const sign = body => call('/test-wallet', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const { json } = await sign({ card: 'gueltig', nonce: 'n', audience: 'a', claims: ['given_name'] });
        const parts = json.credential.split('~');
        assert.strictEqual(parts.length, 3);
        assert.strictEqual(JSON.parse(Buffer.from(parts[1], 'base64url'))[2], 'ERIKA');
        for (const body of [{}, { card: 'toString', nonce: 'n', audience: 'a', claims: [] }, { card: 'gueltig', nonce: 1, audience: 'a', claims: [] }]) {
            assert.strictEqual((await sign(body)).status, 400);
        }
    });
});
