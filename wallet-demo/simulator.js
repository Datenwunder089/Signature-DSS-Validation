/**
 * Simulierte Wallet für die Demo. Sie steht für die echte Wallet-App auf dem Handy der Person:
 * QR-Code scannen, Anfrage ansehen, freigeben oder ablehnen.
 *
 * WalletSimulator(element, { requestId, onScan, onAnswer }) zeigt sie in einem Element an.
 * Ohne requestId läuft sie ohne Server und meldet die Entscheidung nur an onAnswer.
 */
window.WalletSimulator = function (root, options) {
    'use strict';

    var API = '/api/v1/presentation/';
    var LABELS = { given_name: 'Vorname', family_name: 'Nachname', birthdate: 'Geburtsdatum' };
    var CARD = { given_name: 'ERIKA', family_name: 'MUSTERMANN', birthdate: '26.01.1984' };
    var OFFLINE = { client_metadata: { client_name: 'SIGN8 Wallet-Demo' }, dcql_query: { credentials: [{ claims: [{ path: ['given_name'] }, { path: ['family_name'] }] }] } };
    var closed = false;

    function esc(value) {
        return String(value).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
    }

    function show(html, focus) {
        if (closed) return;
        root.innerHTML = '<p class="sim-bar"><strong>Test-Wallet</strong> <span class="wallet-state unknown">Simulation</span></p><div class="sim-body">' + html + '</div>';
        var title = root.querySelector('h3');
        if (focus && title) { title.tabIndex = -1; title.focus({ preventScroll: true }); }
    }

    // Meldungen kommen auch von außen, dann bleibt der Fokus, wo er ist
    function message(title, text) {
        show('<h3>' + esc(title) + '</h3><p>' + esc(text) + '</p>', root.contains(document.activeElement));
    }

    function failed(error, retry) {
        message('Das hat nicht geklappt', error.message);
        if (error.final || closed) return;
        root.querySelector('.sim-body').insertAdjacentHTML('beforeend', '<div class="sim-actions"><button class="btn btn-primary" type="button" data-sim="retry">Erneut versuchen</button></div>');
        root.querySelector('[data-sim="retry"]').addEventListener('click', retry);
    }

    async function call(path, init) {
        var response;
        try { response = await fetch(path, init); } catch (e) { throw new Error('Die Webseite ist gerade nicht erreichbar.'); }
        var body = await response.json().catch(function () { return {}; });
        if (!response.ok) {
            var text = response.status === 429 ? 'Gerade sind zu viele Anfragen unterwegs. Bitte warten Sie einen Moment.' : 'Die Webseite antwortet mit einem Fehler (HTTP ' + response.status + ').';
            throw Object.assign(new Error(body.error || text), { final: response.status === 410 });
        }
        return body;
    }

    async function scan() {
        show('<h3>Anfrage wird geladen …</h3>', true);
        try {
            var request = options.requestId ? await call(API + 'request/' + encodeURIComponent(options.requestId)) : OFFLINE;
            if (options.onScan && !closed) options.onScan();
            consent(request);
        } catch (e) {
            failed(e, scan);
        }
    }

    function consent(request) {
        var asked = request.dcql_query.credentials[0].claims.map(function (claim) { return claim.path[0]; });
        var kept = Object.keys(CARD).filter(function (name) { return asked.indexOf(name) < 0; });
        show('<h3>Daten freigeben?</h3>' +
            '<p><strong>' + esc(request.client_metadata.client_name) + '</strong> möchte sehen:</p>' +
            '<dl class="wallet-claims">' + asked.map(function (name) {
                return '<div><dt>' + esc(LABELS[name] || name) + '</dt><dd>' + esc(CARD[name] || 'nicht vorhanden') + '</dd></div>';
            }).join('') + '</dl>' +
            '<p class="sim-small">Nicht angefragt, wird nicht geteilt: ' + esc(kept.map(function (name) { return LABELS[name]; }).join(', ')) + '</p>' +
            '<fieldset class="sim-cards"><legend>Zum Ausprobieren: Welcher Ausweis steckt in der Wallet?</legend>' +
                '<label><input type="radio" name="simCard" value="gueltig" checked> Gültiger Ausweis</label>' +
                '<label><input type="radio" name="simCard" value="widerrufen"> Gesperrter Ausweis</label></fieldset>' +
            '<div class="sim-actions"><button class="btn btn-primary" type="button" data-sim="allow">Freigeben</button>' +
                '<button class="btn btn-secondary" type="button" data-sim="deny">Ablehnen</button></div>', true);
        root.querySelector('[data-sim="allow"]').addEventListener('click', function () {
            answer(request, root.querySelector('[name="simCard"]:checked').value, asked);
        });
        root.querySelector('[data-sim="deny"]').addEventListener('click', function () { answer(request, null, asked); });
    }

    // card = null bedeutet: abgelehnt
    async function answer(request, card, asked) {
        show('<h3>' + (card ? 'Nachweis wird gesendet …' : 'Wird abgelehnt …') + '</h3>', true);
        try {
            if (options.requestId) {
                var fields = { state: request.state };
                if (card) {
                    var signed = await call(API + 'test-wallet', {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ card: card, nonce: request.nonce, audience: request.client_id, claims: asked })
                    });
                    fields.vp_token = JSON.stringify({ pid: [signed.credential] });
                } else {
                    fields.error = 'access_denied';
                }
                // Nur an die eigene Seite senden, auch wenn sie unter einer anderen Adresse geöffnet wurde
                await call(new URL(request.response_uri).pathname, { method: 'POST', body: new URLSearchParams(fields) });
            }
            var preview = !options.requestId && !options.onAnswer;
            message(card ? 'Freigegeben' : 'Abgelehnt', !card ? 'Es wurden keine Daten geteilt.'
                : preview ? 'Das ist nur eine Vorschau. Es wurde nichts gesendet, am anderen Bildschirm erscheint kein Ergebnis.'
                    : 'Der Nachweis ist unterwegs.' + (options.onAnswer ? '' : ' Weiter geht es am anderen Bildschirm.'));
            if (options.onAnswer && !closed) options.onAnswer(card);
        } catch (e) {
            failed(e, function () { answer(request, card, asked); });
        }
    }

    function start() {
        show('<h3>Bereit zum Scannen</h3><p>In echt scannt die Person den QR-Code mit ihrem Handy. Hier genügt ein Klick.</p>' +
            '<div class="sim-actions"><button class="btn btn-primary" type="button" data-sim="scan">QR-Code scannen</button></div>');
        root.querySelector('[data-sim="scan"]').addEventListener('click', scan);
    }

    if (options.autoScan) scan(); else start();
    return { scan: scan, message: message, close: function () { closed = true; } };
};
