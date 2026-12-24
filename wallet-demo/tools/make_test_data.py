"""Erzeugt die selbst gemachten Testfälle der Wallet-Demo und die Ausweise der simulierten Wallet.

Aufruf:  python3 make_test_data.py <Ordner mit amtlichen Mustern> <deutsche Sandbox-Liste (JWT)>
Nur der Schlüssel der simulierten Wallet bleibt erhalten (test-wallet.json), alle anderen werden verworfen.
Schreibt außerdem samples.json, die Angriffe für den Test sowie die Test-Vertrauensliste und die Test-Statusliste des Prüfdienstes.
Danach den Prüfdienst neu bauen und starten und mit "node record.js" die Ergebnisse aufzeichnen.
"""
import base64, datetime, hashlib, json, os, pathlib, sys, zlib
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.x509.oid import NameOID, ObjectIdentifier

ROOT = pathlib.Path(__file__).resolve().parent.parent
TRUST = ROOT / 'service/src/main/resources/trust'
OFFICIAL, SANDBOX_LIST = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])

UTC = datetime.timezone.utc
ts = lambda *a: int(datetime.datetime(*a, tzinfo=UTC).timestamp())
ISSUED, CHECK, EXPIRES = ts(2026, 12, 1), ts(2026, 12, 20, 10), ts(2027, 3, 1)
STATUS_URL = 'https://status.wallet-demo.example/pid/1'
NONCE, AUDIENCE = 'demo-anfrage-4711', 'x509_hash:wallet-demo'

b64 = lambda raw: base64.urlsafe_b64encode(raw).rstrip(b'=').decode()
der = lambda cert: cert.public_bytes(serialization.Encoding.DER)
new_key = lambda: ec.generate_private_key(ec.SECP256R1())
js = lambda value: json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()


def certificate(cn, key, issuer_cn, issuer_key, is_ca):
    name = lambda n: x509.Name([x509.NameAttribute(NameOID.COUNTRY_NAME, 'DE'),
                                x509.NameAttribute(NameOID.ORGANIZATION_NAME, 'Wallet-Demo (nur Testdaten)'),
                                x509.NameAttribute(NameOID.COMMON_NAME, n)])
    builder = (x509.CertificateBuilder().subject_name(name(cn)).issuer_name(name(issuer_cn)).public_key(key.public_key())
               .serial_number(x509.random_serial_number())
               .not_valid_before(datetime.datetime(2026, 11, 1)).not_valid_after(datetime.datetime(2036, 11, 1))
               .add_extension(x509.BasicConstraints(is_ca, 0 if is_ca else None), True)
               .add_extension(x509.KeyUsage(not is_ca, False, False, False, False, is_ca, is_ca, False, False), True)
               .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), False)
               .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()), False))
    if not is_ca:  # noRevAvail (RFC 9608): für diese Testzertifikate gibt es keine Sperrliste
        builder = builder.add_extension(x509.UnrecognizedExtension(ObjectIdentifier('2.5.29.56'), b'\x05\x00'), False)
    return builder.sign(issuer_key, hashes.SHA256())


def sign(key, header, payload):
    signed = b64(js(header)) + '.' + b64(payload)
    r, s = decode_dss_signature(key.sign(signed.encode(), ec.ECDSA(hashes.SHA256())))
    return signed + '.' + b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))


def issuer_with_ca(ca_cn, cn):
    ca_key, key = new_key(), new_key()
    return certificate(ca_cn, ca_key, ca_cn, ca_key, True), certificate(cn, key, ca_cn, ca_key, False), key


pid_ca, pid_cert, pid_key = issuer_with_ca('Demo PID-CA', 'Demo PID-Aussteller')
status_ca, status_cert, status_key = issuer_with_ca('Demo Status-CA', 'Demo Statusliste')
fake_ca, fake_cert, fake_key = issuer_with_ca('Demo PID-CA', 'Demo PID-Aussteller')  # gleiche Namen, andere Schlüssel
operator_key, holder_key, wallet_key = new_key(), new_key(), new_key()
operator_cert = certificate('Demo Listenbetreiber', operator_key, 'Demo Listenbetreiber', operator_key, False)

# Vertrauensliste im Format der deutschen Sandbox-Liste (ETSI TS 119 602)
part = SANDBOX_LIST.read_text().split('.')[1]
trust_list = json.loads(base64.urlsafe_b64decode(part + '=' * (-len(part) % 4)))
lote = trust_list['LoTE']
info, services = lote['ListAndSchemeInformation'], lote['TrustedEntitiesList'][0]['TrustedEntityServices']
text = lambda key, value: [{'lang': lang, key: value} for lang in ('de', 'en')]
NAME, SITE = 'Wallet-Demo (nur Testdaten)', 'https://wallet-demo.example'
# Von der Vorlage bleibt nur der technische Aufbau, alle Namen und Adressen sind frei erfunden
postal = [{'lang': lang, 'StreetAddress': 'Musterweg 1', 'Locality': 'Musterstadt', 'PostalCode': '12345', 'Country': 'DE'} for lang in ('de', 'en')]
contact = [{'lang': lang, 'uriValue': uri} for lang in ('de', 'en') for uri in ('mailto:info@wallet-demo.example', SITE)]
info.pop('PointersToOtherLoTE', None)
info.update({
    'LoTESequenceNumber': 1, 'ListIssueDateTime': '2026-12-01T00:00:00Z', 'NextUpdate': '2036-10-01T00:00:00Z',
    'SchemeName': text('value', 'DE:Wallet-Demo, keine amtliche Liste'), 'SchemeOperatorName': text('value', NAME),
    'SchemeInformationURI': text('uriValue', SITE), 'PolicyOrLegalNotice': [{'LoTEPolicy': entry} for entry in text('uriValue', SITE)],
    'SchemeOperatorAddress': {'SchemeOperatorPostalAddress': postal, 'SchemeOperatorElectronicAddress': contact}})
issuance, revocation = (next(s['ServiceInformation']['ServiceTypeIdentifier'] for s in services
                             if s['ServiceInformation']['ServiceTypeIdentifier'].endswith(kind)) for kind in ('Issuance', 'Revocation'))
lote['TrustedEntitiesList'] = [{
    'TrustedEntityInformation': {
        'TEName': text('value', NAME), 'TEAddress': {'TEPostalAddress': postal, 'TEElectronicAddress': contact},
        'TEInformationURI': [{'lang': 'en', 'uriValue': 'http://uri.etsi.org/19602/ListOfTrustedEntities/PIDProvider/DE'}] + text('uriValue', SITE)},
    'TrustedEntityServices': [{'ServiceInformation': {
        'ServiceTypeIdentifier': kind, 'ServiceName': text('value', label),
        'ServiceDigitalIdentity': {'X509Certificates': [{'val': base64.b64encode(der(ca)).decode()}]}}}
        for kind, label, ca in ((issuance, 'Demo PID', pid_ca), (revocation, 'Demo Status', status_ca))]}]

x5c = lambda cert: [base64.b64encode(der(cert)).decode()]
(TRUST / 'demo-pid-list.jwt').write_text(sign(operator_key, {
    'alg': 'ES256', 'typ': 'trustlist+jwt', 'iat': ISSUED, 'x5c': x5c(operator_cert),
    'x5t#S256': b64(hashlib.sha256(der(operator_cert)).digest())}, js(trust_list)))
(TRUST / 'demo-pid-list-signer.der').write_bytes(der(operator_cert))

# Statusliste (Token Status List): 1 Bit je Nachweis, Nr. 9 ist widerrufen
bits = bytearray(16)
bits[9 // 8] |= 1 << (9 % 8)
(TRUST / 'demo-status-list.jwt').write_text(sign(status_key, {'alg': 'ES256', 'typ': 'statuslist+jwt', 'x5c': x5c(status_cert)}, js({
    'sub': STATUS_URL, 'iat': ISSUED, 'exp': ts(2036, 10, 1), 'ttl': 43200,
    'status_list': {'bits': 1, 'lst': b64(zlib.compress(bytes(bits), 9))}})))

def jwk(key):
    numbers = key.public_key().public_numbers()
    return {'kty': 'EC', 'crv': 'P-256', 'x': b64(numbers.x.to_bytes(32, 'big')), 'y': b64(numbers.y.to_bytes(32, 'big'))}


def issue(key=pid_key, cert=pid_cert, expires=EXPIRES, index=5, change=None, signed_extra=None, holder=holder_key):
    disclosures = {name: b64(js([b64(os.urandom(16)), name, value]))
                   for name, value in [('given_name', 'ERIKA'), ('family_name', 'MUSTERMANN'), ('birthdate', '1984-01-26'), *(signed_extra or {}).items()]}
    payload = {'iss': 'https://pid.wallet-demo.example', 'vct': 'urn:eudi:pid:de:1', 'iat': ISSUED, 'exp': expires,
               'cnf': {'jwk': jwk(holder)}, 'status': {'status_list': {'idx': index, 'uri': STATUS_URL}}, '_sd_alg': 'sha-256',
               '_sd': sorted(b64(hashlib.sha256(d.encode()).digest()) for d in disclosures.values())}
    for name, value in (change or {}).items():
        payload.pop(name) if value is None else payload.update({name: value})
    return sign(key, {'alg': 'ES256', 'typ': 'dc+sd-jwt', 'x5c': x5c(cert)}, js(payload)), disclosures


def presentation(*args, forge=None, holder_proof=True, extra=None, proof_key=holder_key, proof=None, proof_type='kb+jwt', signed_extra=None, append=(), **credential):
    jwt, disclosures = issue(*args, signed_extra=signed_extra, **credential)
    shown = [disclosures['given_name'], disclosures['family_name'], *(disclosures[name] for name in signed_extra or {}), *append]  # das Geburtsdatum gibt der Inhaber nicht frei
    if forge:
        shown[1] = b64(js([b64(os.urandom(16)), 'family_name', forge]))
    if extra:
        shown.append(b64(js([b64(os.urandom(16)), *extra])))
    text = '~'.join([jwt, *shown]) + '~'
    if not holder_proof:
        return text
    # Auch ein Fälscher kann als Inhaber neu unterschreiben, deshalb passt der Besitznachweis immer zum gezeigten Inhalt
    return text + sign(proof_key, {'alg': 'ES256', 'typ': proof_type}, js({
        'iat': CHECK - 60, 'aud': AUDIENCE, 'nonce': NONCE, 'sd_hash': b64(hashlib.sha256(text.encode()).digest()), **(proof or {})}))


iso = lambda t: datetime.datetime.fromtimestamp(t, UTC).strftime('%Y-%m-%dT%H:%M:%SZ')


def own(id_, title, text, credential, nonce=NONCE):
    return {'id': id_, 'title': title, 'text': text, 'official': False, 'credential': credential,
            'nonce': nonce, 'audience': AUDIENCE, 'validationTime': iso(CHECK)}


samples = [
    own('gueltig', 'Gültiger Nachweis', 'Alles in Ordnung: So sieht ein bestätigtes Ergebnis aus.', presentation()),
    own('gefaelscht', 'Gefälschter Name', 'Der Nachname wurde nachträglich ausgetauscht.', presentation(forge='BEISPIEL')),
    own('unbekannt', 'Falscher Aussteller', 'Der Aussteller trägt den richtigen Namen, hat aber fremde Schlüssel.', presentation(fake_key, fake_cert)),
    own('widerrufen', 'Widerrufen', 'Echt ausgestellt, inzwischen aber gesperrt.', presentation(index=9)),
    own('abgelaufen', 'Abgelaufen', 'Die Gültigkeit endete vor dem Prüfzeitpunkt.', presentation(expires=ts(2026, 12, 10))),
    own('kopie', 'Abgefangene Kopie', 'Eine alte Antwort wird bei einer neuen Anfrage noch einmal vorgelegt.', presentation(), 'demo-anfrage-4712'),
    own('datei', 'Nur eine Datei', 'Echter Nachweis, aber ohne Beweis, dass er dem Absender gehört.', presentation(holder_proof=False)),
    {'id': 'muster-bmds', 'title': 'Muster des Bundes', 'text': 'Erika Mustermann aus dem Entwicklerhandbuch, Format SD-JWT.', 'official': True,
     'source': 'https://bmi.usercontent.opencode.de/eudi-wallet/developer-guide/',
     'credential': (OFFICIAL / 'bmds-pid.txt').read_text().strip(), 'nonce': 'n-0S6_WzA2Mj',
     'audience': 'x509_hash:dSZ2hVicxFNe38CE2PmrXkG-VffYZ4OBT9GzMjzANtw', 'validationTime': '2026-10-16T12:00:00Z'},
    {'id': 'muster-mdoc', 'title': 'Muster der Bundesdruckerei', 'text': 'Das zweite Wallet-Format, mdoc.', 'official': True,
     'source': 'https://demo.pid-provider.bundesdruckerei.de/docs/manual.html',
     'credential': base64.b64encode((OFFICIAL / 'bdr-pid.cbor').read_bytes()).decode(), 'validationTime': '2026-12-24T12:00:00Z'},
]
# Die simulierte Wallet unterschreibt bei jeder Anfrage neu, deshalb ist ihr Schlüssel öffentlich
cards = {name: issue(expires=ts(2036, 10, 1), index=index, holder=wallet_key) for name, index in (('gueltig', 6), ('widerrufen', 9))}
(ROOT / 'test-wallet.json').write_text(json.dumps({
    'hinweis': 'Öffentlicher Testschlüssel der simulierten Wallet, nur für die Demo. Kein echter Ausweis.',
    'key': {**jwk(wallet_key), 'd': b64(wallet_key.private_numbers().private_value.to_bytes(32, 'big'))},
    'cards': {name: {'jwt': jwt, 'disclosures': disclosures} for name, (jwt, disclosures) in cards.items()}}, ensure_ascii=False, indent=2) + '\n')
(ROOT / 'samples.json').write_text(json.dumps(samples, ensure_ascii=False, indent=2) + '\n')


def attack(id_, expect, check, credential, **request):
    return {'id': id_, 'expect': expect, 'check': check, 'credential': credential, 'nonce': NONCE, 'audience': AUDIENCE,
            'validationTime': iso(CHECK), **request}


good = presentation()
issuer_jwt, *rest = good.split('~')
head, body, signature = issuer_jwt.split('.')
claims = json.loads(base64.urlsafe_b64decode(body + '=='))
mdoc = (OFFICIAL / 'bdr-pid.cbor').read_bytes()
no_proof = good[:good.rindex('~') + 1]
self_key = new_key()
self_cert = certificate('Demo PID-Aussteller', self_key, 'Demo PID-Aussteller', self_key, False)
nationality = b64(js([b64(os.urandom(16)), 'DE']))  # einzeln freigegebenes Listenelement, es hat keinen Namen
attacks = [
    attack('gut', 'confirmed', None, good),
    attack('gut-mit-listenelement', 'confirmed', None, presentation(append=[nationality], change={'nationalities': [{'...': b64(hashlib.sha256(nationality.encode()).digest())}]})),
    attack('ablaufdatum-im-signierten-teil-geaendert', 'rejected', 'signature', '~'.join(['.'.join([head, b64(js({**claims, 'exp': EXPIRES + 9})), signature]), *rest])),
    attack('unterschrift-entfernt-alg-none', None, 'signature', '~'.join([b64(js({'alg': 'none', 'typ': 'dc+sd-jwt'})) + '.' + body + '.', *rest])),
    attack('angabe-hinzugefuegt', 'rejected', 'data', presentation(extra=['age_over_18', True])),
    attack('namensfeld-doppelt', 'rejected', 'data', presentation(extra=['family_name', 'BEISPIEL'])),
    attack('ablaufdatum-als-freigebbare-angabe', 'rejected', 'data', presentation(signed_extra={'exp': ts(2099, 1, 1)})),
    attack('selbst-ausgestellt', 'unconfirmed', 'issuer', presentation(self_key, self_cert)),
    attack('zertifikat-des-ausstellers-mit-fremdem-schluessel', 'rejected', 'signature', presentation(self_key, pid_cert)),
    attack('vom-statusdienst-statt-vom-aussteller', None, 'issuer', presentation(status_key, status_cert)),
    attack('anderer-nachweistyp', 'unconfirmed', 'issuer', presentation(change={'vct': 'urn:example:hundemarke'})),
    attack('ohne-nachweistyp', 'unconfirmed', 'issuer', presentation(change={'vct': None})),
    attack('nachweistyp-ist-zahl', None, 'issuer', presentation(change={'vct': 5})),
    attack('ohne-statusangabe', 'unconfirmed', 'status', presentation(change={'status': None})),
    attack('fremde-statusliste', 'unconfirmed', 'status', presentation(change={'status': {'status_list': {'idx': 5, 'uri': 'https://status.example.org/1'}}})),
    attack('statusliste-abgelaufen', 'rejected', 'status', good, validationTime='2036-10-02T00:00:00Z'),
    attack('index-ausserhalb-der-statusliste', None, 'status', presentation(index=9999)),
    attack('index-der-statusliste-negativ', 'unconfirmed', 'status', presentation(index=-1)),
    attack('ohne-ablaufdatum', 'unconfirmed', 'validity', presentation(change={'exp': None})),
    attack('noch-nicht-gueltig', 'rejected', 'validity', presentation(change={'nbf': CHECK + 3600})),
    attack('ausgestellt-in-der-zukunft', 'rejected', 'validity', presentation(change={'iat': CHECK + 3600})),
    attack('ablauf-auf-die-sekunde', 'rejected', 'validity', presentation(expires=CHECK)),
    attack('besitznachweis-mit-fremdem-schluessel', 'rejected', 'holder', presentation(proof_key=self_key)),
    attack('besitznachweis-fuer-anderen-inhalt', 'rejected', 'holder', presentation(proof={'sd_hash': b64(bytes(32))})),
    attack('besitznachweis-aus-anderem-nachweis', 'rejected', 'holder', no_proof + presentation().rsplit('~', 1)[1]),
    attack('angabe-nach-dem-besitznachweis-entfernt', 'rejected', 'holder', '~'.join([issuer_jwt, rest[0], rest[-1]])),
    attack('ohne-schluessel-des-inhabers', None, 'holder', presentation(change={'cnf': None})),
    attack('besitznachweis-von-falscher-art', 'rejected', 'holder', presentation(proof_type='jwt')),
    attack('besitznachweis-aus-der-zukunft', 'rejected', 'holder', presentation(proof={'iat': CHECK + 3600})),
    attack('falsche-nonce', 'rejected', 'holder', good, nonce='andere'),
    attack('falscher-empfaenger', 'rejected', 'holder', good, audience='andere'),
    attack('ohne-anfragedaten', 'unconfirmed', 'holder', good, nonce=None, audience=None),
    attack('mdoc-name-geaendert', 'rejected', 'data', base64.b64encode(mdoc.replace(b'MUSTERMANN', b'BEISPIELXX')).decode()),
    attack('mdoc-ausstellerdaten-geaendert', 'rejected', 'signature', base64.b64encode(mdoc.replace(b'2027-01-06T00:00:00Z', b'2037-01-06T00:00:00Z')).decode()),
]
(ROOT / 'test').mkdir(exist_ok=True)
(ROOT / 'test/attacks.json').write_text(json.dumps(attacks, ensure_ascii=False, indent=2) + '\n')
signed_part, _ = (TRUST / 'demo-pid-list.jwt').read_text().rsplit('.', 1)
(ROOT / 'test/wrong-signature-list.jwt').write_text(sign(self_key, json.loads(base64.urlsafe_b64decode(signed_part.split('.')[0] + '==')), js(trust_list)))
