'use strict';

// Ausführen mit: npm test
const test = require('node:test');
const assert = require('node:assert');
const { checkAdditions, buildMatchResponse, buildValidationSummary } = require('../api/match-logic');

// Minimal DSS response in the structure returned by the SVA API
function report(signature, certificate) {
    const passed = (signature.Indication || 'TOTAL_PASSED') === 'TOTAL_PASSED';
    return {
        SimpleReport: {
            SignaturesCount: 1,
            ValidSignaturesCount: passed ? 1 : 0,
            signatureOrTimestampOrEvidenceRecord: [{
                Signature: Object.assign({
                    SignedBy: 'Muster', Indication: 'TOTAL_PASSED', SubIndication: null,
                    SignatureLevel: { value: 'QESeal' }, CertificateChain: { Certificate: [{ Id: 'C-1' }] }
                }, signature)
            }]
        },
        DiagnosticData: { Certificate: [Object.assign({ Id: 'C-1' }, certificate)] }
    };
}

const SEAL = {
    CommonName: 'Muster GmbH', OrganizationName: 'Muster GmbH', OrganizationIdentifier: 'VATDE-123456789', CountryName: 'DE',
    SubjectDistinguishedName: [
        { Format: 'CANONICAL', value: '2.5.4.97=#0c0f56415444452d313233343536373839,cn=muster gmbh,o=muster gmbh,c=de' },
        { Format: 'RFC2253', value: '2.5.4.97=#0c0f56415444452d313233343536373839,CN=Muster GmbH,O=Muster GmbH,C=DE' }
    ]
};
const PERSON = { CommonName: 'Max Müller', GivenName: 'Max Peter', Surname: 'Müller', CountryName: 'DE', SubjectSerialNumber: 'PNODE-12345678' };
const org = (name, orgId, country) => ({ type: 'org', name, orgId, country });
const person = (givenName, surname, serialNumber) => ({ type: 'person', givenName, surname, serialNumber });

test('organisation: name, country and ID match a valid qualified seal', () => {
    const res = buildMatchResponse(report({}, SEAL), org('muster gmbh', 'VATDE-123456789', 'DE'));
    assert.equal(res.overall, 'match');
    assert.equal(res.signatures[0].match.matchedFields, 3);
    assert.match(res.signatures[0].certificateSubject, /organizationIdentifier=VATDE-123456789/);
});

test('organisation ID is decoded from the DN when DSS sends no separate field', () => {
    const { SubjectDistinguishedName } = SEAL;
    assert.equal(buildMatchResponse(report({}, { SubjectDistinguishedName }), org('Muster GmbH', 'VATDE-123456789', 'DE')).overall, 'match');
});

test('organisation ID: common spellings are accepted, partial numbers are not', () => {
    const result = (certId, id) => buildMatchResponse(report({}, { OrganizationName: 'Muster GmbH', OrganizationIdentifier: certId }), org('Muster GmbH', id)).overall;
    ['VATDE-123456789', 'vatde 123456789', 'DE123456789', '123456789'].forEach((id) => assert.equal(result('VATDE-123456789', id), 'match', id));
    ['HRB 12345', 'HRB12345', 'DEK1101R.HRB12345'].forEach((id) => assert.equal(result('NTRDE-DEK1101R.HRB12345', id), 'match', id));
    assert.equal(result('123456789', 'VATDE-123456789'), 'match');
    assert.equal(result('NTRDE-DEK1101R.HRB12345', 'NTRDE-HRB12345'), 'match');
    assert.equal(result('NTRDE-DEK1101R.HRB12345', 'NTRDE-DEF1103R.HRB12345'), 'partial');
    assert.equal(result('NTRCH-CHE-123.456.789', '789'), 'partial');
    ['1', '12345678', 'VATDE', 'VATAT-123456789', '1234567890'].forEach((id) => assert.equal(result('VATDE-123456789', id), 'partial', id));
});

test('matching data without a trusted certificate is never a match', () => {
    const selfSigned = { Indication: 'INDETERMINATE', SubIndication: 'NO_CERTIFICATE_CHAIN_FOUND', SignatureLevel: { value: 'N/A' } };
    const res = buildMatchResponse(report(selfSigned, SEAL), org('Muster GmbH', 'VATDE-123456789', 'DE'));
    assert.equal(res.overall, 'unconfirmed');
    assert.equal(res.signatures[0].trust.status, 'not_valid');
});

test('only the matching qualified level counts', () => {
    const overall = (level, input, cert) => buildMatchResponse(report({ SignatureLevel: { value: level } }, cert), input).overall;
    ['AdESeal-QC', 'AdESeal', 'Unknown', 'N/A', 'Indeterminate QESeal', 'QESig'].forEach((l) => assert.equal(overall(l, org('Muster GmbH'), SEAL), 'unconfirmed', l));
    assert.equal(overall('QESig', person('Max', 'Müller'), PERSON), 'match');
    assert.equal(overall('QESeal', person('Max', 'Müller'), PERSON), 'unconfirmed');
});

test('a document changed after signing is never a match', () => {
    const withChanges = (changes) => {
        const data = report({ Id: 'S-1', SignatureScope: [{ scope: 'PARTIAL' }] }, SEAL);
        data.DiagnosticData.Signature = [{ Id: 'S-1', PDFRevision: { ModificationDetection: changes } }];
        return data;
    };
    const change = [{ value: 'x' }];
    [
        { VisualDifference: change }, { PageDifference: change },
        { ObjectModifications: { AnnotationChange: change } }, { ObjectModifications: { Undefined: change } }, null
    ].forEach((changes) => {
        const res = buildMatchResponse(withChanges(changes), org('Muster GmbH'));
        assert.equal(res.overall, 'unconfirmed', JSON.stringify(changes));
        assert.equal(res.signatures[0].trust.status, 'modified');
    });
    // Overlapping stamps are reported even if nothing was changed
    assert.equal(buildMatchResponse(withChanges({ AnnotationOverlap: change }), org('Muster GmbH')).overall, 'match');
    // Long-term extensions and further signatures are legitimate additions
    const extended = withChanges({ VisualDifference: null, ObjectModifications: { ExtensionChange: change, SignatureOrFormFill: [{ value: '/Catalog /AcroForm /Fields 33 0 R', type: 'Sig' }], AnnotationChange: [] } });
    assert.equal(buildMatchResponse(extended, org('Muster GmbH')).overall, 'match');
    assert.equal(buildValidationSummary(extended).signatures[0].modifiedAfterSigning, false);
});

test('filled-in form fields and added attachments count as a change, signing a prepared field does not', () => {
    const modified = (...changes) => buildValidationSummary({
        SimpleReport: { signatureOrTimestampOrEvidenceRecord: [{ Signature: { Id: 'S-1', Indication: 'TOTAL_PASSED' } }] },
        DiagnosticData: { Signature: [{ Id: 'S-1', PDFRevision: { ModificationDetection: { ObjectModifications: { SignatureOrFormFill: changes } } } }] }
    }).signatures[0].modifiedAfterSigning;
    const signed = { value: '/Catalog /AcroForm /Fields 11 0 R /Kids 12 0 R /V 20 0 R', type: 'Sig' };
    assert.equal(modified(signed, { value: '/Catalog /Pages 6 0 R /Kids 3 0 R /Annots 12 0 R /AP' }, { value: '/Catalog /AcroForm /DA' }), false);
    assert.equal(modified(signed, { value: '/Catalog /AcroForm /Fields 14 0 R /V' }), true);
    assert.equal(modified({ value: '/Catalog /Names' }), true);
    assert.equal(modified(signed, { value: '/Catalog /AcroForm /Fields 11 0 R /Kids 12 0 R /Rect' }), true);
});

test('signing a prepared field may replace its empty picture', () => {
    const undefinedChange = [{ value: '/Catalog /AcroForm /Fields 11 0 R /AP /N 17 0 R /BBox', action: 'MODIFICATION' }];
    const modified = (fields) => buildValidationSummary({
        SimpleReport: { signatureOrTimestampOrEvidenceRecord: [{ Signature: { Id: 'S-1', Indication: 'TOTAL_PASSED' } }] },
        DiagnosticData: { Signature: [{ Id: 'S-1', PDFRevision: { ModificationDetection: { ObjectModifications: { SignatureOrFormFill: fields, Undefined: undefinedChange } } } }] }
    }).signatures[0].modifiedAfterSigning;
    assert.equal(modified([{ value: '/Catalog /AcroForm /Fields 11 0 R /V 20 0 R', action: 'CREATION', type: 'Sig' }]), false);
    assert.equal(modified([]), true);
});

test('after the last signature only fields without area may follow in the PDF', async () => {
    const result = async (tail) => {
        const signed = '<< /Subtype /Link /Rect [60.00 88.00 150.50 76.00] >>';
        const data = report({ Id: 'S-1' }, SEAL);
        data.DiagnosticData.Signature = [{ Id: 'S-1', PDFRevision: { PDFSignatureDictionary: { SignatureByteRange: { value: [0, 10, 20, signed.length - 20] } }, ModificationDetection: {} } }];
        return buildMatchResponse(await checkAdditions(data, btoa(signed + tail)), org('Muster GmbH')).overall;
    };
    const field = (rect, box) => `9 0 obj << /Subtype /Widget /Rect ${rect} /AP << /N 8 0 R >> >> endobj 8 0 obj << /Subtype /Form ${box} >> stream`;
    assert.equal(await result(field('[0 0 0.0 0]', '/BBox [0 0 0 0]')), 'match');
    assert.equal(await result('<< /Annots [<< /Subtype /Link /Rect [60 88 150.5 76] >>] >>'), 'match');
    assert.equal(await result(field('[0 0 595 842]', '/BBox [0 0 0 0]')), 'unconfirmed');
    assert.equal(await result(field('[0 0 0 0]', '')), 'unconfirmed');
    assert.equal(await result('<< /Type /Font /Encoding << /Differences [53 /nine] >> >>'), 'unconfirmed');
});

test('a pseudonym does not count as the name of a person', () => {
    const qes = { SignatureLevel: { value: 'QESig' } };
    assert.equal(buildMatchResponse(report(qes, { CommonName: 'Max Muster' }), person('Max', 'Muster')).overall, 'match');
    assert.equal(buildMatchResponse(report(qes, { CommonName: 'Max Muster:PN' }), person('Max', 'Muster')).overall, 'no_match');
    assert.equal(buildMatchResponse(report(qes, { CommonName: 'Max Muster', Pseudonym: 'Max Muster' }), person('Max', 'Muster')).overall, 'no_match');
});

test('names: spelling variants are tolerated, parts of a name are not', () => {
    const orgResult = (name) => buildMatchResponse(report({}, SEAL), org(name)).overall;
    assert.equal(orgResult('MUSTER GmbH'), 'match');
    ['GmbH', 'Muster', 'Muster GmbH & Co. KG', 'M', '-'].forEach((n) => assert.equal(orgResult(n), 'no_match', n));

    const qes = report({ SignatureLevel: { value: 'QESig' } }, PERSON);
    assert.equal(buildMatchResponse(qes, person('Max', 'Mueller', '12345678')).overall, 'match');
    assert.equal(buildMatchResponse(qes, person('Ma', 'Mül')).overall, 'no_match');
    const polish = report({ SignatureLevel: { value: 'QESig' } }, { GivenName: 'Łukasz', Surname: 'Sørensen' });
    assert.equal(buildMatchResponse(polish, person('Lukasz', 'Sorensen')).overall, 'match');
});

test('escaped separators in the DN stay part of the value', () => {
    const cert = { SubjectDistinguishedName: [{ Format: 'RFC2253', value: 'CN=Muster\\, Inc.+1.2.840.113549.1.9.1=#160d696e666f406d75737465722e6575,O=Muster\\, C\\=AT Inc.,C=DE' }] };
    assert.equal(buildMatchResponse(report({}, cert), org('Muster, C=AT Inc.', '', 'DE')).overall, 'match');
});

test('several signatures: all must match for an overall match', () => {
    const data = report({}, SEAL);
    data.DiagnosticData.Certificate.push({ Id: 'C-2', OrganizationName: 'Andere AG' });
    data.SimpleReport.signatureOrTimestampOrEvidenceRecord.push(
        { Signature: { Indication: 'TOTAL_PASSED', SignatureLevel: { value: 'QESeal' }, CertificateChain: { Certificate: [{ Id: 'C-2' }] } } },
        { Timestamp: { Indication: 'PASSED' } });
    const res = buildMatchResponse(data, org('Muster GmbH'));
    assert.equal(res.overall, 'partial');
    assert.deepEqual(res.signatures.map((s) => s.result), ['match', 'no_match']);

    data.SimpleReport.signatureOrTimestampOrEvidenceRecord[0].Signature.SignatureLevel.value = 'AdESeal-QC';
    assert.equal(buildMatchResponse(data, org('Muster GmbH')).overall, 'partial');
});

test('signatures without a certificate are reported, not skipped', () => {
    const res = buildMatchResponse(report({ Indication: 'INDETERMINATE', SubIndication: 'NO_SIGNING_CERTIFICATE_FOUND', CertificateChain: null }, {}), org('Muster GmbH'));
    assert.equal(res.overall, 'no_match');
    assert.equal(buildMatchResponse({ SimpleReport: { SignaturesCount: 0, signatureOrTimestampOrEvidenceRecord: null } }, org('X')).overall, 'no_signatures');
});

test('summary status follows the counts and indications sent by DSS', () => {
    const status = (indication) => buildValidationSummary(report({ Indication: indication }, SEAL)).status;
    assert.equal(status('TOTAL_PASSED'), 'valid');
    assert.equal(status('INDETERMINATE'), 'indeterminate');
    assert.equal(status('TOTAL_FAILED'), 'invalid');
    assert.equal(buildValidationSummary({ SimpleReport: { SignaturesCount: 0 } }).status, 'no_signatures');
});
