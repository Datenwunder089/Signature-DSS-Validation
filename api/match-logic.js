/**
 * Registration matching and DSS report evaluation.
 * Single source for both sides: required by server.js and loaded by index.html (window.MatchLogic).
 */
(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.MatchLogic = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ── DSS report access ───────────────────────────────────

    function toArray(v) {
        if (Array.isArray(v)) return v;
        return v ? [v] : [];
    }

    function getSimpleReport(data) {
        return data.SimpleReport || data.simpleReport || data.simpleReportJaxb || data;
    }

    function getDiagnosticData(data) {
        return data.DiagnosticData || data.diagnosticData || data.diagnosticDataJaxb || null;
    }

    // DSS wraps items in {Signature:…}, {Timestamp:…} or {EvidenceRecord:…}
    function getReportItems(simple) {
        return toArray(simple.signatureOrTimestampOrEvidenceRecord || simple.signatureOrTimestamp || simple.signatures || simple.Signature)
            .map(function (item) {
                if (item && item.Signature) return Object.assign({}, item.Signature, { _type: 'signature' });
                if (item && item.Timestamp) return Object.assign({}, item.Timestamp, { _type: 'timestamp' });
                if (item && item.EvidenceRecord) return Object.assign({}, item.EvidenceRecord, { _type: 'evidenceRecord' });
                return item;
            }).filter(Boolean);
    }

    function isSignature(item) {
        return item._type !== 'timestamp' && item._type !== 'evidenceRecord';
    }

    function getSignatureLevel(sig) {
        var level = sig.SignatureLevel || sig.signatureLevel || '';
        return typeof level === 'object' ? (level.value || '') : String(level);
    }

    function isPassed(sig) {
        return /^(TOTAL[_-])?PASSED$/i.test(sig.Indication || sig.indication || '');
    }

    function isFailed(sig) {
        return /^(TOTAL[_-])?FAILED$/i.test(sig.Indication || sig.indication || '');
    }

    // DSS keeps a signature TOTAL_PASSED when the PDF was changed afterwards (incremental update) and only
    // lists the changes. Extensions, further signatures and timestamps are legitimate and stay allowed.
    function isModifiedAfterSigning(sig, diag) {
        if (diag && diag.visibleAdditions) return true; // set by checkAdditions
        var id = sig.Id || sig.id;
        var diagSig = toArray(diag && (diag.Signature || diag.signature)).find(function (s) { return id && (s.Id || s.id) === id; });
        var changes = diagSig && diagSig.PDFRevision && diagSig.PDFRevision.ModificationDetection;
        if (!changes) {
            // Content was added after signing, but DSS sent no details about it: cannot be confirmed as unchanged
            return toArray(sig.SignatureScope || sig.signatureScope).some(function (s) { return s.scope === 'PARTIAL'; });
        }
        var objects = changes.ObjectModifications || {};
        var fieldChanges = toArray(objects.SignatureOrFormFill);
        // Signing a prepared field replaces its empty picture, and DSS lists e.g. the new picture size as undefined
        var signedPictures = fieldChanges.filter(function (c) { return c.action === 'CREATION' && c.type === 'Sig' && / \/V \d+ \d+ R$/.test(c.value); })
            .map(function (c) { return c.value.replace(/\/V \d+ \d+ R$/, '/AP '); });
        var undefinedChanges = toArray(objects.Undefined).filter(function (c) {
            return !signedPictures.some(function (path) { return String(c.value).indexOf(path) === 0; });
        });
        // AnnotationOverlap is not used: it describes the current page, even if the overlap was there before signing
        return [changes.VisualDifference, changes.PageDifference, objects.AnnotationChange, undefinedChanges]
            .some(function (list) { return toArray(list).length > 0; }) || hasFormFill(fieldChanges);
    }

    // DSS also lists filled-in form fields and everything it reaches via /Names (attachments, scripts, even page contents)
    // as "SignatureOrFormFill", and it compares page images only up to 10 pages. Only signing itself is harmless.
    function hasFormFill(changes) {
        var signedFields = [];
        changes.forEach(function (c) {
            if (c.type !== 'Sig' && !/\/(Annots|Fields)( \d+ \d+ R)+$/.test(c.value)) return; // the latter: value without /Type
            var field = c.value.replace(/ \/V( \d+ \d+ R)?$/, '').split(/\/(?:Annots|Fields)\b/).pop(); // field and its widget
            signedFields = signedFields.concat(field.match(/ \d+ \d+ R(?! \d)/g) || []);
        });
        return changes.some(function (c) {
            return /\/Rect$/.test(c.value) || // a field was moved
                !/\/AcroForm( \d+ \d+ R)? \/(DA|DR|SigFlags)\b|\/Annots$|^\/Catalog \/(Perms|PieceInfo|OutputIntents)\b/.test(c.value) &&
                !signedFields.some(function (id) { return c.value.indexOf(id) !== -1; });
        });
    }

    async function inflate(binary) {
        var text = '';
        try {
            var bytes = Uint8Array.from(binary, function (c) { return c.charCodeAt(0); });
            var reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
            var decoder = new TextDecoder('latin1');
            for (var part = await reader.read(); !part.done; part = await reader.read()) text += decoder.decode(part.value, { stream: true });
        } catch (e) { /* a missing or extra byte at the end does not matter */ }
        return text;
    }

    // Part of a PDF as text, with names in plain spelling (/#52ect is /Rect) and including compressed object streams
    async function readObjects(binary) {
        var plainNames = function (s) { return s.replace(/#([0-9a-f]{2})/gi, function (m, hex) { return String.fromCharCode(parseInt(hex, 16)); }); };
        var packed = /\/ObjStm\b|\/First\s+\d+\b(?!\s+\d+\s+R)/g;
        var parts = [plainNames(binary)];
        var unreadable = (parts[0].match(packed) || []).length !== (binary.match(packed) || []).length;
        for (var match of binary.matchAll(packed)) {
            var data = /stream\r?\n([\s\S]*?)\r?\n?endstream/.exec(binary.slice(match.index));
            var objects = data ? await inflate(data[1]) : '';
            if (!/^\s*\d+\s+\d+/.test(objects)) unreadable = true;
            parts.push(plainNames(objects));
        }
        return { text: parts.join('\n'), unreadable: unreadable };
    }

    // DSS also lists a new field as harmless if its value only looks like a signature or timestamp, even when it covers the
    // page, and in long documents it overlooks replaced fonts and images. Neither is visible in the report, so read the PDF:
    // after the last signature only what real document timestamps need may follow, i.e. fields and forms without any area.
    async function checkAdditions(dssData, base64) {
        var diag = getDiagnosticData(dssData);
        var end = Math.max.apply(null, toArray(diag && (diag.Signature || diag.signature)).map(function (s) {
            var dict = s.PDFRevision && s.PDFRevision.PDFSignatureDictionary;
            var range = dict && dict.SignatureByteRange && dict.SignatureByteRange.value;
            return range ? range[2] + range[3] : 0;
        }).concat(0));
        if (!end) return dssData;

        var pdf = atob(base64);
        var signed = await readObjects(pdf.slice(0, end)), added = await readObjects(pdf.slice(end));
        // Every occurrence of a key must be followed by an expected value, so that unusual spellings count as suspicious
        var values = function (text, key) {
            return text.split(new RegExp('/' + key + '(?![A-Za-z0-9])')).slice(1).map(function (rest) { return rest.slice(0, 300); });
        };
        var unexpected = function (key, expected) { return values(added.text, key).some(function (value) { return !expected.test(value); }); };
        var area = function (value) { return (/^\s*\[([-+.\d\s]+)\]/.exec(value) || ['', '?'])[1].trim().split(/\s+/).map(Number).join(); };
        // Adding a field writes the page again, including links that were already there when it was signed
        var signedAreas = values(signed.text, 'Rect').map(area);
        var newArea = values(added.text, 'Rect').map(area).some(function (a) { return /NaN/.test(a) || (!/^([^,]+),([^,]+),\1,\2$/.test(a) && signedAreas.indexOf(a) === -1); });
        // Chrome draws even a field without area if its appearance (/N) has no /BBox
        var space = '(?:[\\s\\0]|%[^\\r\\n]*[\\r\\n])';
        var appearances = added.text.matchAll(new RegExp('/N' + space + '*(?:<<(?=[\\s\\0/%])|(\\d+)' + space + '+(\\d+)' + space + '+R\\b)', 'g'));
        var withoutBox = Array.from(appearances).some(function (ref) {
            var forms = added.text.match(new RegExp('\\b' + ref[1] + '\\s+' + ref[2] + '\\s+obj\\b[^]*?(?:stream|endobj)', 'g')) || [];
            return !forms.length || forms.some(function (form) {
                var before = form.split('/BBox')[0]; // must be a key of the form itself, not of something nested in it
                return before === form || /[(%]/.test(before) || before.split('<<').length - before.split('>>').length !== 1;
            });
        });
        var suspicious = added.unreadable || newArea || withoutBox || unexpected('BBox', /^\s*\[\s*([-+.\d]+)\s+([-+.\d]+)\s+\1\s+\2\s*\]/) ||
            unexpected('Subtype', /^\s*\/(Widget|Link|Form|XML|Type1)\b/) || unexpected('Differences', /^\s*\[\s*24\s*\/breve\b/) || /\/FontFile/.test(added.text);
        // Not enumerable: the DSS report itself is shown and passed on unchanged
        if (suspicious) Object.defineProperty(diag, 'visibleAdditions', { value: true });
        return dssData;
    }

    function describeSignature(sig, diag) {
        return {
            signedBy: sig.SignedBy || sig.signedBy || '',
            indication: sig.Indication || sig.indication || '',
            subIndication: sig.SubIndication || sig.subIndication || '',
            signatureFormat: sig.SignatureFormat || sig.signatureFormat || '',
            signatureLevel: getSignatureLevel(sig),
            signingTime: sig.SigningTime || sig.signingTime || '',
            modifiedAfterSigning: isModifiedAfterSigning(sig, diag)
        };
    }

    // ── Certificate subject ─────────────────────────────────

    // Decodes the RFC 2253 "#<hex>" form DSS uses for attributes without a short name (e.g. 2.5.4.97)
    function decodeDnValue(value) {
        if (!/^#([0-9a-f]{2})+$/i.test(value)) return value;
        var bytes = value.slice(1).match(/../g).map(function (h) { return parseInt(h, 16); });
        var encoding = { 0x0c: 'utf-8', 0x13: 'utf-8', 0x16: 'utf-8', 0x12: 'utf-8', 0x14: 'iso-8859-1', 0x1e: 'utf-16be' }[bytes[0]];
        var length = bytes[1], start = 2;
        if (length > 0x80) { // long form: the low bits give the number of length bytes
            start = 2 + (length & 0x7f);
            length = bytes.slice(2, start).reduce(function (sum, b) { return sum * 256 + b; }, 0);
        }
        if (!encoding || bytes.length !== start + length) return value;
        return new TextDecoder(encoding).decode(new Uint8Array(bytes.slice(start)));
    }

    // RFC 2253: "," and "+" separate attributes, "\" escapes the next character (or a hex byte)
    function parseDn(dn) {
        var parts = String(dn).match(/(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|[^,+\\"])+/g) || [];
        return parts.map(function (part) {
            var eq = part.indexOf('=');
            if (eq < 1) return null;
            var value = part.slice(eq + 1).trim();
            if (/^"[\s\S]*"$/.test(value)) value = value.slice(1, -1);
            value = value.replace(/(?:\\[0-9a-f]{2})+/gi, function (hex) {
                return new TextDecoder().decode(new Uint8Array(hex.slice(1).split('\\').map(function (h) { return parseInt(h, 16); })));
            }).replace(/\\([\s\S])/g, '$1');
            return { key: part.slice(0, eq).trim().toUpperCase().replace(/^OID\./, ''), value: decodeDnValue(value) };
        }).filter(Boolean);
    }

    var ATTRIBUTES = [
        { name: 'commonName', dss: 'CommonName', dn: ['CN', '2.5.4.3'] },
        { name: 'organizationName', dss: 'OrganizationName', dn: ['O', '2.5.4.10'] },
        { name: 'organizationIdentifier', dss: 'OrganizationIdentifier', dn: ['ORGANIZATIONIDENTIFIER', '2.5.4.97'] },
        { name: 'country', dss: 'CountryName', dn: ['C', '2.5.4.6'] },
        { name: 'givenName', dss: 'GivenName', dn: ['GIVENNAME', 'G', '2.5.4.42'] },
        { name: 'surname', dss: 'Surname', dn: ['SURNAME', 'SN', '2.5.4.4'] },
        { name: 'serialNumber', dss: 'SubjectSerialNumber', dn: ['SERIALNUMBER', '2.5.4.5'] },
        { name: 'pseudonym', dss: 'Pseudonym', dn: ['PSEUDONYM', '2.5.4.65'] }
    ];

    var OID_LABELS = {
        '2.5.4.4': 'SURNAME', '2.5.4.5': 'SERIALNUMBER', '2.5.4.12': 'TITLE', '2.5.4.42': 'GIVENNAME', '2.5.4.65': 'PSEUDONYM',
        '2.5.4.97': 'organizationIdentifier', '1.2.840.113549.1.9.1': 'EMAIL'
    };

    // DSS reports the subject attributes in clear text; the DN is only parsed when a field is missing there
    function extractSubject(diagCert) {
        var dns = toArray(diagCert.SubjectDistinguishedName || diagCert.subjectDistinguishedName).map(function (dn) {
            return typeof dn === 'object' ? { value: dn.value || dn.Value || '', format: dn.Format || dn.format || '' } : { value: String(dn), format: '' };
        }).filter(function (dn) { return dn.value; });
        // CANONICAL is lower-cased, RFC2253 keeps the original spelling
        var best = dns.find(function (dn) { return dn.format === 'RFC2253'; }) || dns[0];
        var attributes = best ? parseDn(best.value) : [];

        var subject = {};
        ATTRIBUTES.forEach(function (attr) {
            var fromDn = attributes.find(function (a) { return attr.dn.indexOf(a.key) !== -1; });
            subject[attr.name] = String(diagCert[attr.dss] || diagCert[attr.dss.charAt(0).toLowerCase() + attr.dss.slice(1)] || (fromDn && fromDn.value) || '');
        });
        subject.dn = attributes.map(function (a) { return (OID_LABELS[a.key] || a.key) + '=' + a.value; }).join(', ');
        return subject;
    }

    function getCertificates(diag) {
        var certs = [];
        if (!diag) return certs;
        toArray(diag.UsedCertificates || diag.usedCertificates || diag.Certificate).forEach(function (c) {
            toArray(c.Certificate || c.certificate || c).forEach(function (item) { certs.push(item); });
        });
        return certs;
    }

    // The first certificate of the chain is the signer's own certificate
    function getSignerSubject(sig, certificates) {
        var chain = sig.CertificateChain || sig.certificateChain;
        var first = chain && toArray(chain.Certificate || chain.certificate || chain)[0];
        var id = first && (first.Id || first.id);
        var cert = id && certificates.find(function (c) { return (c.Id || c.id) === id; });
        return extractSubject(cert || {});
    }

    // ── Field comparison ────────────────────────────────────

    // Case, punctuation, accents and umlaut spelling (ü/ue) do not matter; the words themselves must be the same
    function words(s) {
        return String(s || '').normalize('NFC').toLowerCase()
            .replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/đ/g, 'd').replace(/ı/g, 'i').replace(/æ/g, 'ae').replace(/œ/g, 'oe')
            .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/&/g, ' und ')
            .normalize('NFD').replace(/\p{M}/gu, '')
            .split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    }

    function sameName(expected, actual) {
        var e = words(expected).join('');
        return e !== '' && e === words(actual).join('');
    }

    function containsWords(all, some) {
        return some.length > 0 && some.every(function (w) { return all.indexOf(w) !== -1; });
    }

    // Certificates list all given names, registrations often only the first one (or vice versa)
    function sameGivenName(expected, actual) {
        var e = words(expected), a = words(actual);
        return sameName(expected, actual) || containsWords(a, e) || containsWords(e, a);
    }

    function compactId(s) {
        return String(s || '').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
    }

    // ETSI EN 319 412-1 identifiers look like VATDE-123456789 or NTRDE-DEK1101R.HRB12345 (with register court)
    function idForms(id) {
        var etsi = /^\s*([A-Z]{3}|[A-Z]{2}:)([A-Z]{2})-(.+)$/i.exec(id || '');
        if (!etsi) return { number: [id], full: [id], hasScheme: false };
        var court = /^NTR$/i.test(etsi[1]) && /^[^.]+\.([^.]+)$/.exec(etsi[3]);
        return {
            number: [etsi[3], etsi[2] + etsi[3]].concat(court ? [court[1]] : []),
            full: [id].concat(court ? [etsi[1] + etsi[2] + '-' + court[1]] : []),
            hasScheme: true
        };
    }

    // One side may hold the full form and the other only the number (DE123456789, 123456789, HRB 12345).
    // If both state a scheme and country, these have to be the same.
    function sameId(expected, actual) {
        var e = idForms(expected), a = idForms(actual);
        function anyEqual(x, y) {
            return x.some(function (p) { return compactId(p) !== '' && y.some(function (q) { return compactId(p) === compactId(q); }); });
        }
        if (e.hasScheme && a.hasScheme) {
            // Two different register courts are two different entries
            return anyEqual([expected], a.full) || anyEqual(e.full, [actual]);
        }
        return anyEqual(e.number.concat(e.full), a.number.concat(a.full));
    }

    function performMatch(input, subject) {
        var fields = [];
        function check(field, label, expected, found, same) {
            fields.push({
                field: field, label: label, expected: expected || '', found: found,
                status: !expected ? 'skip' : (same(expected, found) ? 'ok' : 'fail')
            });
        }

        if (input.type === 'org') {
            check('organization', 'Organisation', input.name, subject.organizationName || subject.commonName, sameName);
            if (input.country) check('country', 'Land', input.country, subject.country, sameName);
            if (input.orgId) {
                // Older certificates carry the number in the subject's serialNumber
                var useSerial = subject.serialNumber && !sameId(input.orgId, subject.organizationIdentifier) &&
                    (!subject.organizationIdentifier || sameId(input.orgId, subject.serialNumber));
                check('orgId', 'Organisations-ID', input.orgId, useSerial ? subject.serialNumber : subject.organizationIdentifier, sameId);
            }
        } else {
            // A pseudonym can be chosen freely, so it must not count as the person's name
            var isPseudonym = subject.pseudonym || /:PN\s*$/i.test(subject.commonName);
            var inCommonName = function (expected, cn) { return !isPseudonym && containsWords(words(cn), words(expected)); };
            check('givenName', 'Vorname', input.givenName, subject.givenName || subject.commonName, subject.givenName ? sameGivenName : inCommonName);
            check('surname', 'Nachname', input.surname, subject.surname || subject.commonName, subject.surname ? sameName : inCommonName);
            if (input.country) check('country', 'Land', input.country, subject.country, sameName);
            if (input.serialNumber) check('serialNumber', 'Seriennummer', input.serialNumber, subject.serialNumber, sameId);
        }

        var ok = fields.filter(function (f) { return f.status === 'ok'; }).length;
        var failed = fields.filter(function (f) { return f.status === 'fail'; }).length;
        return {
            overall: ok === 0 ? 'no_match' : (failed === 0 ? 'match' : 'partial'),
            matchedFields: ok, failedFields: failed, totalChecked: ok + failed, fields: fields
        };
    }

    // ── Trust ───────────────────────────────────────────────

    // Anyone can issue themselves a certificate with any name in it, so matching data proves nothing
    // unless DSS confirms the signature as valid and qualified.
    function assessTrust(sig, type, modified) {
        var isOrg = type === 'org';
        var required = isOrg ? 'QESeal' : 'QESig';
        var level = getSignatureLevel(sig);
        var sub = String(sig.SubIndication || sig.subIndication || '');
        var status, message;

        if (!isPassed(sig)) {
            status = 'not_valid';
            if (/HASH_FAILURE|SIG_CRYPTO_FAILURE/.test(sub)) message = 'Das Dokument passt nicht zur Signatur. Es wurde nach dem Signieren verändert oder beschädigt.';
            else if (isFailed(sig)) message = 'Die Signaturprüfung ist fehlgeschlagen.';
            else if (/NO_CERTIFICATE_CHAIN_FOUND/.test(sub)) message = 'Das Zertifikat stammt von keiner vertrauenswürdigen Stelle. Wer es ausgestellt hat, ist nicht nachgewiesen.';
            else if (/NO_SIGNING_CERTIFICATE_FOUND/.test(sub)) message = 'Die Signatur enthält kein Zertifikat des Unterzeichners.';
            else message = 'Die Gültigkeit der Signatur konnte nicht abschließend bestätigt werden.';
            if (sub) message += ' (' + sub + ')';
        } else if (modified) {
            status = 'modified';
            message = 'Das Dokument wurde nach dem Signieren verändert. Der angezeigte Inhalt ist nicht durch ' + (isOrg ? 'das Siegel' : 'die Signatur') + ' gedeckt.';
        } else if (level === required) {
            status = 'qualified';
            message = isOrg ? 'Das qualifizierte Siegel ist gültig.' : 'Die qualifizierte Signatur ist gültig.';
        } else {
            status = 'not_qualified';
            if (isOrg && /ESig/.test(level)) message = 'Es handelt sich um die Signatur einer Person, nicht um das Siegel einer Organisation (Einstufung: ' + level + ').';
            else if (!isOrg && /ESeal/.test(level)) message = 'Es handelt sich um das Siegel einer Organisation, nicht um die Signatur einer Person (Einstufung: ' + level + ').';
            else message = 'Gültig, aber nicht als ' + (isOrg ? 'qualifiziertes Siegel' : 'qualifizierte Signatur') + ' bestätigt (Einstufung: ' + (level || 'unbekannt') + ').';
        }
        return { status: status, requiredLevel: required, signatureLevel: level, message: message };
    }

    // ── Results ─────────────────────────────────────────────

    var MESSAGES = {
        match: 'Alle Signaturen stimmen mit den Registrierungsdaten überein und sind gültig und qualifiziert.',
        some: 'Einige, aber nicht alle Signaturen stimmen mit den Registrierungsdaten überein und sind gültig und qualifiziert.',
        unconfirmed: 'Die Registrierungsdaten stimmen überein, es ist aber nicht bestätigt, dass die Signatur gültig und qualifiziert und das Dokument unverändert ist.',
        partial: 'Die Registrierungsdaten stimmen nur teilweise oder nicht bei allen Signaturen überein.',
        no_match: 'Keine Signatur stimmt mit den Registrierungsdaten überein.',
        no_signatures: 'Das Dokument enthält keine Signaturen oder Siegel zum Abgleich.'
    };

    function buildMatchResponse(dssData, input) {
        var diag = getDiagnosticData(dssData);
        var certificates = getCertificates(diag);
        var signatures = getReportItems(getSimpleReport(dssData)).filter(isSignature).map(function (sig) {
            var subject = getSignerSubject(sig, certificates);
            var match = performMatch(input, subject);
            var info = describeSignature(sig, diag);
            var trust = assessTrust(sig, input.type, info.modifiedAfterSigning);
            return Object.assign(info, {
                certificateSubject: subject.dn,
                result: match.overall === 'match' && trust.status !== 'qualified' ? 'unconfirmed' : match.overall,
                match: match,
                trust: trust
            });
        });

        function count(result) { return signatures.filter(function (s) { return s.result === result; }).length; }
        var overall, message;
        if (!signatures.length) overall = 'no_signatures';
        else if (count('match') === signatures.length) overall = 'match';
        else if (count('match')) { overall = 'partial'; message = MESSAGES.some; }
        else if (count('unconfirmed') === signatures.length) overall = 'unconfirmed';
        else if (count('unconfirmed') || count('partial')) overall = 'partial';
        else overall = 'no_match';

        return { overall: overall, message: message || MESSAGES[overall], registrationType: input.type, signatures: signatures };
    }

    function buildValidationSummary(dssData) {
        var simple = getSimpleReport(dssData);
        var diag = getDiagnosticData(dssData);
        var certificates = getCertificates(diag);
        var signatures = getReportItems(simple).filter(isSignature);
        var total = simple.SignaturesCount ?? simple.signaturesCount ?? signatures.length;
        var valid = simple.ValidSignaturesCount ?? simple.validSignaturesCount ?? signatures.filter(isPassed).length;

        var status;
        if (total === 0) status = 'no_signatures';
        else if (valid === total) status = 'valid';
        else if (valid === 0 && signatures.every(isFailed)) status = 'invalid';
        else status = 'indeterminate';

        return {
            status: status,
            signaturesCount: total,
            validSignaturesCount: valid,
            signatures: signatures.map(function (sig) {
                return Object.assign(describeSignature(sig, diag), { certificateSubject: getSignerSubject(sig, certificates).dn });
            })
        };
    }

    return { checkAdditions: checkAdditions, buildMatchResponse: buildMatchResponse, buildValidationSummary: buildValidationSummary };
});
