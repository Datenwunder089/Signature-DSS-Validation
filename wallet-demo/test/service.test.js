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
            '{"credential":"aGFsbG8="}', '{"credential":"ey","validationTime":"gestern"}']) {
            const { status, json } = await check(body);
            assert.strictEqual(status, 400, body);
            assert.ok(json.error, body);
        }
        assert.strictEqual((await check({ credential: 'ey' + 'A'.repeat(1100000) })).status, 413);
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
