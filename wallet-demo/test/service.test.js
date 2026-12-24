'use strict';
// Startet den gebauten Prüfdienst und spielt Beispiele und Angriffe durch: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const jar = path.join(root, 'service/target/wallet-demo.jar');
const skip = fs.existsSync(jar) ? false : 'Prüfdienst ist nicht gebaut (mvn package in wallet-demo/service)';
const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
const url = 'http://127.0.0.1:18090';

function start(env) {
    return spawn('java', ['-jar', jar], { env: { ...process.env, PORT: '18090', ...env }, stdio: ['ignore', 'pipe', env ? 'pipe' : 'inherit'] });
}

async function check(body) {
    const response = await fetch(url + '/validate', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
}

test('Prüfdienst', { skip }, async t => {
    const service = start();
    t.after(() => service.kill());
    await new Promise((resolve, reject) => {
        service.stdout.on('data', text => String(text).includes('bereit') && resolve());
        service.on('exit', code => reject(new Error('Dienst beendet: ' + code)));
    });

    await t.test('Beispiele liefern das erwartete Ergebnis', async () => {
        const expected = {
            gueltig: ['confirmed', []], gefaelscht: ['rejected', ['data']], unbekannt: ['unconfirmed', ['issuer']],
            widerrufen: ['rejected', ['status']], abgelaufen: ['rejected', ['validity']], kopie: ['rejected', ['holder']],
            datei: ['unconfirmed', ['holder']], 'muster-bmds': ['unconfirmed', ['issuer', 'status']], 'muster-mdoc': ['unconfirmed', ['issuer', 'status', 'holder']]
        };
        for (const sample of read('samples.json')) {
            const { json } = await check(sample);
            assert.deepStrictEqual([json.result, json.checks.filter(c => c.status !== 'ok').map(c => c.id)], expected[sample.id], sample.id);
        }
    });

    await t.test('Kein Angriff wird bestätigt', async () => {
        for (const attack of read('test/attacks.json')) {
            const { json } = await check(attack);
            if (attack.expect) assert.strictEqual(json.result, attack.expect, attack.id);
            if (attack.expect !== 'confirmed') assert.notStrictEqual(json.result, 'confirmed', attack.id);
            if (attack.check) assert.notStrictEqual(json.checks.find(c => c.id === attack.check).status, 'ok', attack.id);
        }
    });

    await t.test('Unlesbare Eingaben ergeben eine verständliche Meldung', async () => {
        for (const body of ['kein json', '[]', '{}', '{"credential":""}', '{"credential":5}', '{"credential":"ey.ey.ey~"}', '{"credential":"hallo welt!"}',
            '{"credential":"aGFsbG8="}', '{"credential":"ey","validationTime":"gestern"}', '['.repeat(200000)]) {
            const { status, json } = await check(body);
            assert.strictEqual(status, 400, body);
            assert.ok(json.error, body);
        }
        assert.strictEqual((await check({ credential: 'ey' + 'A'.repeat(1100000) })).status, 413);
    });

    const [issuerJwt] = read('samples.json')[0].credential.split('~');
    const withDisclosure = json => issuerJwt + '~' + Buffer.from(json).toString('base64url') + '~';

    await t.test('Tief verschachtelte Angaben legen den Dienst nicht lahm', { timeout: 30000 }, async () => {
        const answers = await Promise.all([12000, 30000, 100000].map(depth =>
            check({ credential: withDisclosure('["salz","x",' + '['.repeat(depth) + '1' + ']'.repeat(depth) + ']') })));
        assert.ok(answers.every(a => a.status === 400), JSON.stringify(answers.map(a => a.status)));
        assert.strictEqual((await check(read('samples.json')[0])).json.result, 'confirmed');
    });

    await t.test('Zeilenumbrüche aus der Zwischenablage stören nicht', async () => {
        const sample = read('samples.json')[0];
        assert.strictEqual((await check({ ...sample, credential: sample.credential.replace(/(.{64})/g, '$1\r\n') })).json.result, 'confirmed');
    });

    await t.test('Nur Angaben aus dem unterschriebenen Nachweis gelten als echt', async () => {
        const forged = (await check({ credential: withDisclosure('["salz","family_name","BEISPIEL"]') })).json;
        assert.deepStrictEqual(forged.claims, [{ name: 'family_name', value: 'BEISPIEL', intact: false }]);
        const unsigned = (await check(read('test/attacks.json').find(a => a.id === 'unterschrift-entfernt-alg-none'))).json;
        assert.ok(unsigned.claims.length && unsigned.claims.every(c => !c.intact));
        assert.ok(unsigned.checks.every(c => c.status !== 'ok'));
    });

    await t.test('Die Web-App reicht Ergebnisse und Fehler richtig weiter', { skip: fs.existsSync(path.join(root, '../node_modules')) ? false : 'npm install fehlt' }, async t => {
        const web = spawn('node', [path.join(root, '../server.js')], { env: { ...process.env, PORT: '18100', WALLET_SERVICE_URL: url }, stdio: ['ignore', 'pipe', 'inherit'] });
        t.after(() => web.kill());
        await new Promise(resolve => web.stdout.once('data', resolve));
        const post = body => fetch('http://127.0.0.1:18100/api/v1/credential/validate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.strictEqual((await (await post(read('samples.json')[0])).json()).result, 'confirmed');
        assert.strictEqual((await post({ credential: 'quatsch!' })).status, 400);

        // Ausweisen per QR-Code mit der simulierten Wallet, geprüft vom echten Prüfdienst
        const base = 'http://127.0.0.1:18100/api/v1/presentation';
        const present = async (card, change) => {
            const session = await (await fetch(base, { method: 'POST' })).json();
            const request = await (await fetch(base + '/request/' + session.requestId)).json();
            const signed = await (await fetch(base + '/test-wallet', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ card, nonce: request.nonce, audience: request.client_id, claims: ['given_name', 'family_name'], ...change })
            })).json();
            await fetch(base + '/response/' + session.requestId, { method: 'POST', body: new URLSearchParams({ state: request.state, vp_token: JSON.stringify({ pid: [signed.credential] }) }) });
            for (;;) {
                const { status, result } = await (await fetch(base + '/' + session.transactionId)).json();
                if (status !== 'checking') return [result.result, result.checks.filter(c => c.status !== 'ok').map(c => c.id)];
            }
        };
        assert.deepStrictEqual(await present('gueltig'), ['confirmed', []]);
        assert.deepStrictEqual(await present('widerrufen'), ['rejected', ['status']]);
        assert.deepStrictEqual(await present('gueltig', { nonce: 'alte-anfrage' }), ['rejected', ['holder']]);
        assert.deepStrictEqual(await present('gueltig', { audience: 'andere-seite' }), ['rejected', ['holder']]);
        assert.deepStrictEqual(await present('gueltig', { claims: ['birthdate'] }), ['rejected', ['request']]);
        for (let i = 0; i < 10; i++) assert.strictEqual((await post({ credential: 'ey' + 'A'.repeat(1500000) })).status, 413);
    });
});

test('Eine falsch unterschriebene Vertrauensliste wird abgelehnt', { skip }, async () => {
    const service = start({ PORT: '18091', WALLET_TRUST_LIST: path.join(__dirname, 'wrong-signature-list.jwt') });
    let output = '';
    service.stderr.on('data', text => { output += text; });
    const code = await new Promise(resolve => service.on('exit', resolve));
    assert.notStrictEqual(code, 0);
    assert.match(output, /Vertrauensliste abgelehnt/);
});

test('Die aufgezeichneten Ergebnisse gehören zu den aktuellen Beispielen', () => {
    const window = {};
    new Function('window', fs.readFileSync(path.join(root, 'data.js'), 'utf8'))(window);
    assert.deepStrictEqual(window.WALLET_DEMO.samples.map(({ recorded, ...sample }) => sample), read('samples.json'));
});
