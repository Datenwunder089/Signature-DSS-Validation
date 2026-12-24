'use strict';
// Prüft alle Testfälle mit dem laufenden Prüfdienst und schreibt die Ergebnisse für die Seite nach data.js
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const url = (process.env.WALLET_SERVICE_URL || 'http://127.0.0.1:8090') + '/validate';

(async function () {
    const samples = JSON.parse(fs.readFileSync(path.join(root, 'samples.json'), 'utf8'));
    for (const sample of samples) {
        // Muster ohne festen Prüfzeitpunkt bekommen den Zeitpunkt der Aufzeichnung
        const response = await fetch(url, { method: 'POST', body: JSON.stringify(sample) });
        if (!response.ok) throw new Error(sample.id + ': ' + await response.text());
        sample.recorded = await response.json();
        console.log(sample.id.padEnd(14), sample.recorded.result);
    }
    const data = { recordedAt: new Date().toISOString(), samples };
    fs.writeFileSync(path.join(root, 'data.js'), '// Erzeugt mit wallet-demo/tools/record.js, bitte nicht von Hand ändern\nwindow.WALLET_DEMO = ' +
        JSON.stringify(data, null, 1).replace(/</g, '\\u003c') + ';\n');
})();
