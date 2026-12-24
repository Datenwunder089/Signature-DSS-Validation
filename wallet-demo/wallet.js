/**
 * Wallet-Demo: zeigt, wie Nachweise aus der EUDI-Wallet geprüft werden.
 * Läuft der Prüfdienst (siehe wallet-demo/README.md), wird live geprüft. Sonst erscheinen die
 * aufgezeichneten Ergebnisse aus data.js, die derselbe Dienst vorher erzeugt hat.
 */
(function () {
    'use strict';

    var API = '/api/v1/credential/';
    var demo = window.WALLET_DEMO;
    var $ = function (id) { return document.getElementById(id); };
    var live = false;
    var current = 0;
    var selected = 0;

    var CHECKS = {
        signature: 'Unterschrift', issuer: 'Aussteller', data: 'Angaben unverändert',
        validity: 'Gültigkeit', status: 'Nicht widerrufen', holder: 'Gehört dem Absender'
    };
    var STATES = { ok: 'Bestanden', failed: 'Nicht bestanden', unknown: 'Nicht bestätigt' };
    var RESULTS = {
        confirmed: { cls: 'status-valid', icon: 'ok', label: 'Nachweis bestätigt', text: 'Alle sechs Prüfungen sind bestanden.' },
        rejected: { cls: 'status-invalid', icon: 'failed', label: 'Nachweis abgelehnt', text: 'Nicht akzeptieren: Mindestens eine Prüfung ist nicht bestanden.' },
        unconfirmed: { cls: 'status-warning', icon: 'unknown', label: 'Nachweis nicht bestätigt', text: 'Nicht akzeptieren: Mindestens eine Prüfung ist offen.' }
    };
    var CLAIMS = {
        given_name: 'Vorname', family_name: 'Nachname', birth_family_name: 'Geburtsname', birthdate: 'Geburtsdatum', birth_date: 'Geburtsdatum',
        place_of_birth: 'Geburtsort', birth_place: 'Geburtsort', nationality: 'Staatsangehörigkeit', nationalities: 'Staatsangehörigkeit',
        address: 'Adresse', resident_street: 'Straße', street_address: 'Straße', resident_postal_code: 'Postleitzahl', postal_code: 'Postleitzahl',
        resident_city: 'Wohnort', locality: 'Ort', resident_country: 'Land', country: 'Land', age_in_years: 'Alter', age_birth_year: 'Geburtsjahr',
        age_equal_or_over: 'Mindestalter', issuing_authority: 'Ausstellende Behörde', issuing_country: 'Ausstellendes Land',
        issuance_date: 'Ausgestellt am', expiry_date: 'Läuft ab am', source_document_type: 'Quelldokument'
    };
    var PATHS = { ok: 'M5 10.5l3.5 3.5L15 7', failed: 'M6 6l8 8M14 6l-8 8', unknown: 'M10 5v6M10 14.5v.01' };

    function icon(state) {
        return '<svg class="wallet-icon ' + state + '" width="28" height="28" viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
            '<circle cx="10" cy="10" r="9" fill="currentColor"/><path d="' + PATHS[state] + '" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }

    function esc(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function claimLabel(name) {
        var age = /^(?:age_over_)?(\d+)$/.exec(name);
        return age ? 'Mindestens ' + age[1] + ' Jahre alt' : Object.prototype.hasOwnProperty.call(CLAIMS, name) ? CLAIMS[name] : name;
    }

    // Bekannte Angaben in der Reihenfolge von oben, danach Altersangaben und alles Übrige
    function claimOrder(a, b) {
        var names = Object.keys(CLAIMS);
        var rank = function (claim) { return names.indexOf(claim.name) < 0 ? names.length : names.indexOf(claim.name); };
        return rank(a) - rank(b) || a.name.localeCompare(b.name, 'de', { numeric: true });
    }

    function flat(value) {
        return value && typeof value === 'object' ? Object.values(value).map(flat).join(', ') : String(value);
    }

    function claimValue(value) {
        var date = /^(\d{4})-(\d\d)-(\d\d)(T00:00:00Z)?$/.exec(value);
        if (date) return date[3] + '.' + date[2] + '.' + date[1];
        if (value === 'true' || value === 'false') return value === 'true' ? 'Ja' : 'Nein';
        try {
            var parsed = JSON.parse(value);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).every(function (key) { return /^\d+$/.test(key); })) {
                return Object.keys(parsed).map(function (age) { return age + ': ' + (parsed[age] ? 'Ja' : 'Nein'); }).join(', ');
            }
            if (parsed && typeof parsed === 'object') return flat(parsed);
        } catch (e) { /* normaler Text */ }
        return value;
    }

    function dateTime(iso) {
        return new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' }) + ' Uhr';
    }

    // ── Auswahl ──────────────────────────────────────────────

    function renderSamples() {
        [['ownSamples', false], ['officialSamples', true]].forEach(function (group) {
            $(group[0]).innerHTML = demo.samples.map(function (sample, i) {
                return sample.official !== group[1] ? '' :
                    '<li><button class="wallet-sample" type="button" data-sample="' + i + '" aria-pressed="false">' +
                    '<strong>' + esc(sample.title) + '</strong><span>' + esc(sample.text) + '</span></button></li>';
            }).join('');
        });
        document.querySelectorAll('[data-sample]').forEach(function (button) {
            button.addEventListener('click', function () { select(Number(button.dataset.sample), true); });
        });
    }

    function markSelected(index) {
        document.querySelectorAll('[data-sample]').forEach(function (button) {
            button.setAttribute('aria-pressed', String(Number(button.dataset.sample) === index));
        });
    }

    async function select(index, byUser) {
        selected = index;
        markSelected(index);
        await run(demo.samples[index], byUser);
    }

    // ── Prüfung ──────────────────────────────────────────────

    // Eingebaute Fälle haben immer ein aufgezeichnetes Ergebnis, eigene Nachweise nur das vom Prüfdienst
    async function run(request, byUser) {
        var ticket = ++current;
        var result = null, error = null;
        if (live) {
            $('walletResult').setAttribute('aria-busy', 'true');
            try {
                var response = await fetch(API + 'validate', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ credential: request.credential, nonce: request.nonce, audience: request.audience, validationTime: request.validationTime })
                });
                var body = await response.json();
                if (response.ok && body.checks) result = body;
                else error = response.status === 503 ? 'Der Prüfdienst ist gerade nicht erreichbar. Bitte versuchen Sie es später erneut.' : body.error || 'Die Prüfung ist fehlgeschlagen.';
            } catch (e) {
                error = 'Der Prüfdienst ist gerade nicht erreichbar. Bitte versuchen Sie es später erneut.';
            }
        }
        if (ticket !== current) return; // inzwischen wurde etwas anderes ausgewählt
        $('walletResult').removeAttribute('aria-busy');
        if (result) render(request, result, true);
        else if (request.recorded) render(request, request.recorded, false, error);
        else renderError(error);
        if (byUser) {
            var top = $('walletResultTitle').getBoundingClientRect().top;
            if (top > window.innerHeight * 0.6 || top < 0) $('walletResult').scrollIntoView();
            $('walletAnnouncement').textContent = $('walletResultTitle').textContent + '. ' + $('walletResultBody').querySelector('.status-label').textContent;
        }
    }

    function renderError(message) {
        $('walletResultTitle').textContent = 'Ergebnis: Eigener Nachweis';
        $('walletResultBody').innerHTML = '<div class="overall-status status-warning">' + icon('unknown') +
            '<div class="status-body"><p class="status-label">Prüfung nicht möglich</p><p class="status-desc">' + esc(message) + '</p></div></div>';
    }

    function render(request, result, isLive, problem) {
        var view = RESULTS[result.result];
        var open = result.checks.filter(function (c) { return c.status !== 'ok'; });
        var text = open.length || result.result === 'confirmed' ? view.text : 'Nicht akzeptieren: EU DSS bestätigt den Nachweis insgesamt nicht, siehe Technische Details.';
        var confirmed = result.result === 'confirmed';
        $('walletResultTitle').textContent = 'Ergebnis' + (request.title ? ': ' + request.title : '');
        $('walletResultBody').innerHTML =
            '<p class="wallet-origin">' + (problem ? esc(problem) + '<br>' : '') + (isLive ? '<strong>Live geprüft</strong> mit EU DSS 6.5.2'
                : '<strong>Aufgezeichnetes Ergebnis</strong> einer Prüfung mit EU DSS 6.5.2 vom ' + esc(dateTime(demo.recordedAt))) +
                '. Prüfzeitpunkt: ' + esc(dateTime(result.validationTime)) + '.' + (request.recorded ? '<br>Testdaten, keine echte Person.' : '') + '</p>' +
            '<div class="overall-status ' + view.cls + '">' + icon(view.icon) + '<div class="status-body"><p class="status-label">' + view.label + '</p>' +
                '<p class="status-desc">' + text + '</p></div></div>' +
            '<ul class="wallet-checks">' + result.checks.map(function (check) {
                return '<li>' + icon(check.status) + '<div><strong>' + CHECKS[check.id] + '</strong> <span class="wallet-state ' + check.status + '">' + STATES[check.status] + '</span>' +
                    '<p>' + esc(check.text) + '</p></div></li>';
            }).join('') + '</ul>' +
            '<h3 class="wallet-subtitle">Freigegebene Angaben' + (confirmed ? '' : ' <span class="wallet-state unknown">Nicht bestätigt</span>') + '</h3>' +
            (result.claims.length ? '<dl class="wallet-claims">' + result.claims.slice().sort(claimOrder).map(function (claim) {
                return '<div' + (claim.intact ? '' : ' class="changed"') + '><dt>' + esc(claimLabel(claim.name)) + '</dt><dd>' + esc(claimValue(claim.value)) +
                    (claim.intact ? '' : ' <span class="wallet-state failed">Nicht vom Aussteller</span>') + '</dd></div>';
            }).join('') + '</dl>' : '<p>Keine.</p>') +
            (request.official ? '<p class="wallet-note">Warum „nicht bestätigt“? Dieses Muster ist mit einem Testschlüssel unterschrieben, der nicht auf der Vertrauensliste der Demo steht. ' +
                'Unterschrift und Angaben lassen sich trotzdem prüfen. <a href="' + esc(request.source) + '" target="_blank" rel="noopener">Quelle des Musters</a></p>' : '') +
            '<details class="wallet-details"><summary>Technische Details</summary>' +
                '<p>Gesamturteil von EU DSS: <code>' + esc(result.dss.indication) + (result.dss.subIndication !== 'null' ? ' / ' + esc(result.dss.subIndication) : '') + '</code></p>' +
                (open.length && result.dss.indication === 'PASSED' ? '<p>DSS meldet hier trotzdem PASSED. Das Problem findet erst die zusätzliche Prüfung der Demo.</p>' : '') +
                '<pre tabindex="0">' + esc(JSON.stringify(result, null, 2)) + '</pre></details>';
    }

    // ── Eigener Nachweis (nur mit laufendem Prüfdienst) ──────

    $('ownForm').addEventListener('submit', function (e) {
        e.preventDefault();
        selected = -1;
        markSelected(-1);
        run({
            title: 'Eigener Nachweis', credential: $('ownCredential').value,
            nonce: $('ownNonce').value.trim() || undefined, audience: $('ownAudience').value.trim() || undefined
        }, true);
    });

    async function detectService() {
        if (!/^https?:$/.test(location.protocol) || /\.github\.io$/i.test(location.hostname)) return;
        try {
            var response = await fetch(API + 'health', { signal: AbortSignal.timeout(4000) });
            live = response.ok && (await response.json()).status === 'ok';
        } catch (e) { /* ohne Dienst bleiben die aufgezeichneten Ergebnisse */ }
        $('ownForm').hidden = !live;
    }

    var toggle = $('navToggle'), nav = $('siteNav');
    function setNav(open) {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open ? 'Menü schließen' : 'Menü öffnen');
        nav.classList.toggle('open', open);
    }
    toggle.addEventListener('click', function () { setNav(toggle.getAttribute('aria-expanded') !== 'true'); });
    document.addEventListener('keydown', function (e) { 
        if (e.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') { setNav(false); toggle.focus(); }
    });
    nav.addEventListener('click', function (e) { if (e.target.closest('a')) setNav(false); });

    renderSamples();
    select(0, false);
    detectService().then(function () { if (live && selected >= 0) select(selected, false); });
})();
