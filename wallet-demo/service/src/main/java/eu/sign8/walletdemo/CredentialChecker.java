package eu.sign8.walletdemo;

import eu.europa.esig.dss.attestation.common.validation.DefaultAttestationDocumentValidator;
import eu.europa.esig.dss.attestation.revocation.source.OnlineAttestationRevocationSource;
import eu.europa.esig.dss.diagnostic.AttestationRevocationWrapper;
import eu.europa.esig.dss.diagnostic.AttestationWrapper;
import eu.europa.esig.dss.diagnostic.SignatureWrapper;
import eu.europa.esig.dss.diagnostic.jaxb.XmlDigestMatcher;
import eu.europa.esig.dss.diagnostic.jaxb.XmlDisclosableClaim;
import eu.europa.esig.dss.enumerations.AttestationProfile;
import eu.europa.esig.dss.enumerations.AttestationQualification;
import eu.europa.esig.dss.enumerations.AttestationStatus;
import eu.europa.esig.dss.enumerations.DigestMatcherType;
import eu.europa.esig.dss.enumerations.Indication;
import eu.europa.esig.dss.jaxb.object.Message;
import eu.europa.esig.dss.lote.job.LoTEValidationJob;
import eu.europa.esig.dss.lote.source.LoTESource;
import eu.europa.esig.dss.lote.sync.LoTEExpirationAndSignatureCheckStrategy;
import eu.europa.esig.dss.model.DSSDocument;
import eu.europa.esig.dss.model.InMemoryDocument;
import eu.europa.esig.dss.service.http.commons.FileCacheDataLoader;
import eu.europa.esig.dss.simplereport.SimpleReport;
import eu.europa.esig.dss.spi.DSSUtils;
import eu.europa.esig.dss.spi.client.http.MemoryDataLoader;
import eu.europa.esig.dss.spi.lote.TrustedEntitiesCertificateSource;
import eu.europa.esig.dss.spi.validation.CommonCertificateVerifier;
import eu.europa.esig.dss.spi.x509.CommonTrustedCertificateSource;
import eu.europa.esig.dss.validation.reports.Reports;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collection;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;

/**
 * Lässt DSS einen Personenausweis-Nachweis (PID) aus der Wallet prüfen und fasst das Ergebnis in sechs Einzelprüfungen zusammen.
 * DSS meldet Nonce und Empfänger nur, der Vergleich mit der eigenen Anfrage passiert deshalb hier.
 */
final class CredentialChecker {

    private static final Set<String> PID_TYPES = Set.of("urn:eudi:pid:de:1", "urn:eudi:pid:1", "eu.europa.ec.eudi.pid.1");
    /** Diese Felder muss der Aussteller offen in den Nachweis schreiben, sie dürfen nicht als freigebbare Angabe auftauchen (SD-JWT VC). */
    private static final Set<String> NOT_DISCLOSABLE = Set.of("iss", "nbf", "exp", "cnf", "vct", "vct#integrity", "status", "_sd", "_sd_alg", "...");
    private static final String STATUS_URL = "https://status.wallet-demo.example/pid/1";
    private static final DateTimeFormatter GERMAN = DateTimeFormatter.ofPattern("dd.MM.yyyy, HH:mm 'Uhr'").withZone(ZoneId.of("Europe/Berlin"));

    private final TrustedEntitiesCertificateSource issuers = new TrustedEntitiesCertificateSource();
    private final MemoryDataLoader statusLists;
    private final byte[] policy;

    CredentialChecker(byte[] trustList, byte[] trustListSigner, byte[] statusList) throws IOException {
        // Ausschließlich diese hinterlegte Statusliste: Adressen aus fremden Nachweisen ruft der Dienst nie auf
        statusLists = new MemoryDataLoader(Map.of(STATUS_URL, statusList));
        try (var in = CredentialChecker.class.getResourceAsStream("/policy.xml")) {
            policy = in.readAllBytes();
        }
        loadTrustList(trustList, trustListSigner);
        if (issuers.getNumberOfCertificates() == 0) {
            throw new IllegalStateException("Vertrauensliste abgelehnt (Unterschrift, Ablaufdatum oder Inhalt).");
        }
    }

    private void loadTrustList(byte[] trustList, byte[] signer) throws IOException {
        String url = "https://trustlist.wallet-demo.example/pid.jwt";
        FileCacheDataLoader loader = new FileCacheDataLoader(new MemoryDataLoader(Map.of(url, trustList)));
        loader.setFileCacheDirectory(Files.createTempDirectory("wallet-demo").toFile());
        loader.setCacheExpirationTime(0);

        CommonTrustedCertificateSource listSigners = new CommonTrustedCertificateSource();
        listSigners.addCertificate(DSSUtils.loadCertificate(signer));
        LoTESource source = new LoTESource();
        source.setUrl(url);
        source.setCertificateSource(listSigners);

        LoTEValidationJob job = new LoTEValidationJob();
        job.setLoTESources(source);
        job.setTrustedEntitiesCertificateSource(issuers);
        job.setOnlineDataLoader(loader);
        // Ohne diese Strategie übernimmt DSS auch Listen mit falscher Unterschrift
        job.setSynchronizationStrategy(new LoTEExpirationAndSignatureCheckStrategy());
        job.onlineRefresh();
    }

    Map<String, Object> check(Map<String, Object> request) {
        DSSDocument document = read(text(request, "credential"));
        Date time = time(text(request, "validationTime"));

        Reports reports;
        try {
            var validator = DefaultAttestationDocumentValidator.fromDocument(document);
            CommonCertificateVerifier verifier = new CommonCertificateVerifier();
            verifier.setAIASource(null);
            verifier.setTrustedCertSources(issuers);
            validator.setCertificateVerifier(verifier);
            validator.setAttestationRevocationSource(new OnlineAttestationRevocationSource(statusLists));
            validator.setValidationTime(time);
            reports = validator.validateDocument(new InMemoryDocument(policy));
        } catch (RuntimeException | StackOverflowError e) { // DSS steigt in verschachtelte Angaben ohne Begrenzung ab
            throw new IllegalArgumentException("Das ist kein lesbarer Wallet-Nachweis (SD-JWT VC oder mdoc).", e);
        }
        List<AttestationWrapper> attestations = reports.getDiagnosticData().getAttestations();
        if (attestations.size() != 1) {
            throw new IllegalArgumentException("Erwartet wird genau ein Nachweis, gefunden: " + attestations.size() + ".");
        }
        return summarize(attestations.get(0), reports.getSimpleReport(), time, text(request, "nonce"), text(request, "audience"));
    }

    private Map<String, Object> summarize(AttestationWrapper pid, SimpleReport report, Date time, String nonce, String audience) {
        String id = report.getFirstAttestationId();
        Check signature = signature(pid);
        boolean signed = signature.status.equals("ok");
        List<Check> checks = Stream.of(signature, issuer(pid), data(pid), validity(pid, time), status(pid, time), holder(pid, report, id, time, nonce, audience))
                .map(c -> signed || !c.status.equals("ok") ? c : new Check(c.id, "unknown", "Ohne gültige Unterschrift des Ausstellers nicht aussagekräftig."))
                .toList();

        // Einstufung „PID“ vergibt DSS nur, wenn der Aussteller auf einer PID-Liste steht
        boolean passed = report.getIndication(id) == Indication.PASSED
                && report.getAttestationQualifications(id).contains(AttestationQualification.PID);
        String result = checks.stream().anyMatch(c -> c.status.equals("failed")) || report.getIndication(id) == Indication.FAILED ? "rejected"
                : passed && checks.stream().allMatch(c -> c.status.equals("ok")) ? "confirmed" : "unconfirmed";

        List<Map<String, Object>> claims = new ArrayList<>();
        for (XmlDigestMatcher digest : disclosed(pid)) {
            XmlDisclosableClaim claim = digest.getDisclosableClaim();
            claims.add(ordered("name", claim == null || claim.getName() == null ? "?" : claim.getName(), "value", claim == null ? "" : claim.getValue(),
                    "intact", signed && digest.isDataFound() && digest.isDataIntact()));
        }
        return ordered(
                "result", result,
                "format", String.valueOf(pid.getAttestationProfile()),
                "type", String.valueOf(type(pid)),
                "validationTime", time.toInstant().toString(),
                "checks", checks.stream().map(c -> ordered("id", c.id, "status", c.status, "text", c.text)).toList(),
                "claims", claims,
                "dss", ordered("indication", String.valueOf(report.getIndication(id)), "subIndication", String.valueOf(report.getSubIndication(id)),
                        "errors", messages(report.getAdESValidationErrors(id), report.getQualificationErrors(id)),
                        "warnings", messages(report.getAdESValidationWarnings(id), report.getQualificationWarnings(id))));
    }

    private record Check(String id, String status, String text) { }

    private static Check signature(AttestationWrapper pid) {
        List<SignatureWrapper> signatures = pid.getAttestationSignatures();
        boolean ok = !signatures.isEmpty() && signatures.stream().allMatch(s -> s.isSignatureIntact() && s.isSignatureValid());
        return ok ? new Check("signature", "ok", "Die Unterschrift ist unversehrt. Wer unterschrieben hat, zeigt der nächste Punkt.")
                : new Check("signature", "failed", "Die Unterschrift ist ungültig.");
    }

    private static Check issuer(AttestationWrapper pid) {
        List<SignatureWrapper> signatures = pid.getAttestationSignatures();
        String name = signatures.isEmpty() || signatures.get(0).getSigningCertificate() == null ? "unbekannt"
                : signatures.get(0).getSigningCertificate().getCommonName();
        if (type(pid) == null || !PID_TYPES.contains(type(pid))) {
            return new Check("issuer", "unknown", "Kein Personenausweis-Nachweis (PID). Nur für diesen Typ ist eine Ausstellerliste hinterlegt.");
        }
        boolean listed = !signatures.isEmpty() && signatures.stream().allMatch(s -> s.isTrustedChain() && s.getCertificateChain().stream()
                .anyMatch(c -> c.isTrusted() && c.getTrustedEntityServices().stream().anyMatch(e -> e.getType().endsWith("/PID/Issuance"))));
        return listed ? new Check("issuer", "ok", "„" + name + "“ ist auf der Vertrauensliste der Demo als Aussteller eingetragen.")
                : new Check("issuer", "unknown", "Nicht vertrauenswürdig: Der Schlüssel gehört zu keinem Aussteller auf der Vertrauensliste der Demo. "
                        + "Der Name „" + name + "“ allein beweist nichts.");
    }

    private static Check data(AttestationWrapper pid) {
        List<XmlDigestMatcher> digests = disclosed(pid);
        if (digests.isEmpty()) {
            return new Check("data", "unknown", "Der Nachweis enthält keine freigegebenen Angaben.");
        }
        if (pid.getAttestationProfile() == AttestationProfile.SD_JWT_VC && digests.stream()
                .anyMatch(d -> d.getDisclosableClaim() != null && d.getDisclosableClaim().getName() != null && NOT_DISCLOSABLE.contains(d.getDisclosableClaim().getName()))) {
            return new Check("data", "failed", "Der Nachweis widerspricht sich: Eine Angabe überschreibt ein technisches Feld.");
        }
        return intact(digests) ? new Check("data", "ok", "Alle freigegebenen Angaben stimmen mit dem signierten Original überein.")
                : new Check("data", "failed", "Mindestens eine Angabe wurde nachträglich verändert oder hinzugefügt.");
    }

    /** Eigene Prüfung: Die Regeln erlauben ein fehlendes „nbf“ wie im Muster des Bundes, und dann prüft DSS auch das Ablaufdatum nicht. */
    private static Check validity(AttestationWrapper pid, Date time) {
        Date from = pid.getNotBefore() != null ? pid.getNotBefore() : pid.getIssuedAt();
        Date until = pid.getExpiration();
        if (until == null) {
            return new Check("validity", "unknown", "Der Nachweis nennt kein Ablaufdatum.");
        }
        if (!time.before(until)) {
            return new Check("validity", "failed", "Abgelaufen seit " + GERMAN.format(until.toInstant()) + ".");
        }
        if (from != null && time.before(from)) {
            return new Check("validity", "failed", "Erst gültig ab " + GERMAN.format(from.toInstant()) + ".");
        }
        return new Check("validity", "ok", "Gültig bis " + GERMAN.format(until.toInstant()) + ".");
    }

    private static Check status(AttestationWrapper pid, Date time) {
        List<AttestationRevocationWrapper> answers = pid.getAttestationRevocations();
        if (answers.isEmpty() || pid.getStatusIndex() != null && pid.getStatusIndex() < 0) {
            return new Check("status", "unknown", pid.getStatusUri() == null && pid.getIdentifierListUri() == null
                    ? "Der Nachweis nennt keine Statusliste, ein Widerruf ist nicht prüfbar."
                    : "Die Statusliste des Ausstellers ist in der Demo nicht verfügbar, ein Widerruf ist nicht prüfbar.");
        }
        if (!answers.stream().allMatch(a -> a.isSignatureIntact() && a.isSignatureValid() && a.isTrustedChain() && a.getSubjectMatch())) {
            return new Check("status", "unknown", "Die Statusliste ist nicht vertrauenswürdig.");
        }
        if (!answers.stream().allMatch(a -> a.getExpirationTime() != null && time.before(a.getExpirationTime()))) {
            return new Check("status", "unknown", "Die Statusliste ist abgelaufen, ein Widerruf ist nicht prüfbar.");
        }
        if (answers.stream().allMatch(a -> a.getStatus() == AttestationStatus.VALID)) {
            return new Check("status", "ok", "Laut Statusliste nicht widerrufen.");
        }
        return new Check("status", "failed", "Laut Statusliste widerrufen oder ausgesetzt.");
    }

    private static Check holder(AttestationWrapper pid, SimpleReport report, String id, Date time, String nonce, String audience) {
        SignatureWrapper proof = pid.getKeyBindingSignature();
        if (proof == null) {
            return new Check("holder", "unknown", "Kein Besitznachweis enthalten. Es ist offen, ob der Nachweis dem Absender gehört.");
        }
        if (pid.getAttestationProfile() == AttestationProfile.ISO_IEC_MDOC) { // dafür bräuchte DSS die Sitzungsdaten der Wallet-Verbindung
            return new Check("holder", "unknown", "Bei Nachweisen im Format mdoc prüft die Demo den Besitz nicht.");
        }
        var proofReport = report.getAttestationKeyBindingSignature(id);
        if (!proof.isSignatureIntact() || !proof.isSignatureValid() || !intact(proof.getDigestMatchers())
                || proofReport == null || proofReport.getIndication() != Indication.TOTAL_PASSED) {
            return new Check("holder", "failed", "Der Besitznachweis ist ungültig.");
        }
        Date issued = pid.getKeyBindingSignatureIssuanceTime();
        if (!"application/kb+jwt".equals(proof.getSignatureType()) || issued == null || issued.toInstant().minusSeconds(300).isAfter(time.toInstant())) {
            return new Check("holder", "failed", "Der Besitznachweis hat die falsche Art oder ein Datum in der Zukunft.");
        }
        if (nonce == null || audience == null) {
            return new Check("holder", "unknown", "Der Besitznachweis ist unversehrt. Ohne die ursprüngliche Anfrage ist offen, ob er dazu gehört.");
        }
        if (!nonce.equals(pid.getKeyBindingSignatureNonce()) || !audience.equals(pid.getKeyBindingSignatureAudience())) {
            return new Check("holder", "failed", "Der Besitznachweis gehört zu einer anderen Anfrage.");
        }
        return new Check("holder", "ok", "Der Besitznachweis passt genau zu dieser Anfrage.");
    }

    /** Prüfsummen ohne passende Angabe (ORPHAN) zählen nicht: Das sind Angaben, die der Inhaber bewusst nicht freigegeben hat. */
    private static List<XmlDigestMatcher> disclosed(AttestationWrapper pid) {
        return pid.getDigestMatchers().stream().filter(d -> d.getType() != DigestMatcherType.ORPHAN_SELECTIVELY_DISCLOSABLE_CLAIM).toList();
    }

    private static boolean intact(Collection<XmlDigestMatcher> digests) {
        return digests.stream().allMatch(d -> d.isDataFound() && d.isDataIntact());
    }

    private static String type(AttestationWrapper pid) {
        return pid.getVerifiableCredentialsTypeUri() != null ? pid.getVerifiableCredentialsTypeUri() : pid.getAttestationDocumentType();
    }

    private static DSSDocument read(String credential) {
        if (credential == null || credential.isBlank()) {
            throw new IllegalArgumentException("Das Feld „credential“ fehlt.");
        }
        String value = credential.replaceAll("\\s", ""); // Zeilenumbrüche vom Kopieren aus Mails oder PDFs
        if (value.startsWith("ey")) {
            return new InMemoryDocument(value.getBytes(StandardCharsets.US_ASCII), "nachweis.sd-jwt");
        }
        try {
            String plain = value.replace("=", "").replace('-', '+').replace('_', '/');
            return new InMemoryDocument(Base64.getDecoder().decode(plain), "nachweis.mdoc");
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Der Nachweis ist weder SD-JWT noch Base64.");
        }
    }

    private static Date time(String value) {
        try {
            return value == null ? new Date() : Date.from(Instant.parse(value));
        } catch (DateTimeParseException e) {
            throw new IllegalArgumentException("„validationTime“ muss so aussehen: 2026-12-20T10:00:00Z.");
        }
    }

    private static String text(Map<String, Object> request, String key) {
        Object value = request.get(key);
        if (value != null && !(value instanceof String)) {
            throw new IllegalArgumentException("„" + key + "“ muss Text sein.");
        }
        return (String) value;
    }

    @SafeVarargs
    private static List<String> messages(List<Message>... groups) {
        List<String> all = new ArrayList<>();
        for (List<Message> group : groups) {
            group.forEach(m -> all.add(m.getValue()));
        }
        return all;
    }

    private static Map<String, Object> ordered(Object... pairs) {
        Map<String, Object> map = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) {
            map.put((String) pairs[i], pairs[i + 1]);
        }
        return map;
    }
}
