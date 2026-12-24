# Wallet-Demo

Zeigt, wie Personenausweis-Nachweise (PID) aus der EUDI-Wallet geprüft werden. **Nur für Testdaten:** Es ist keine echte Wallet angebunden, und vertraut wird nur einer selbst erstellten Test-Vertrauensliste.

Die Seite `wallet.html` läuft auch ohne Server. Sie zeigt dann aufgezeichnete Ergebnisse. Mit laufendem Prüfdienst wird live geprüft, auch eigene Test-Nachweise.

## Live starten

Mit Docker, im Hauptordner des Projekts:

```bash
docker compose -f wallet-demo/compose.yml up --build
```

Ohne Docker, mit Java ab 17, Maven und Node.js ab 18:

```bash
(cd wallet-demo/service && mvn package)
java -jar wallet-demo/service/target/wallet-demo.jar &
npm install && npm start
```

Danach http://localhost:3000/wallet.html öffnen. Die API ist unter http://localhost:3000/api-docs beschrieben.

## Was geprüft wird

| Prüfung | Frage |
|---|---|
| Unterschrift | Ist die Signatur des Ausstellers unversehrt? |
| Aussteller | Steht er auf der Vertrauensliste, und zwar als Aussteller von PIDs? |
| Angaben unverändert | Passen die freigegebenen Angaben zum signierten Original? |
| Gültigkeit | Ist der Nachweis zum Prüfzeitpunkt gültig? |
| Nicht widerrufen | Was sagt die signierte Statusliste? |
| Gehört dem Absender | Hat der Inhaber genau diese Anfrage beantwortet (Nonce, Empfänger)? |

Die Signaturen prüft EU DSS 6.5.2. Ein `PASSED` von DSS reicht aber nicht aus. Diese Punkte prüft `CredentialChecker.java` deshalb zusätzlich:

- **Anfragebezug:** DSS meldet Nonce, Empfänger, Art und Datum des Besitznachweises, vergleicht sie aber nicht mit der eigenen Anfrage.
- **Ablaufdatum:** Im Muster des Bundes fehlt das Feld `nbf`, deshalb lassen die Prüfregeln der Demo das zu. Fehlt es, prüft DSS 6.5.2 auch `exp` nicht.
- **Aussteller und Art des Nachweises:** Ist ein Nachweis von anderer Art oder mit dem Schlüssel des Statusdienstes unterschrieben, meldet DSS trotzdem `PASSED`. Der Fehler steht nur in der Einstufung (Qualification).
- **Statusangabe und Besitznachweis:** Fehlen sie, gibt DSS nur eine Warnung aus.
- **Vertrauensliste:** DSS übernimmt standardmäßig auch falsch unterschriebene Listen. Der Dienst startet damit nicht.

## Grenzen

- Statuslisten ruft der Dienst nicht aus dem Internet ab. Bekannt ist nur die mitgelieferte Testliste.
- Bei mdoc wird der Besitz nicht geprüft, dafür fehlt die Verbindung zu einer echten Wallet. Solche Nachweise enden immer mit „nicht bestätigt“.
- Die Vertrauensliste wird nur beim Start geladen.
- Die Prüfregeln (`policy.xml`) sind gegenüber dem DSS-Standard gelockert, weil sonst auch amtliche Muster durchfallen. Die Änderungen stehen am Anfang der Datei.

## Herkunft der Muster

- **Muster des Bundes:** [Entwicklerhandbuch zur EUDI-Wallet](https://bmi.usercontent.opencode.de/eudi-wallet/developer-guide/)
- **Muster der Bundesdruckerei:** [Handbuch des Demo-PID-Providers](https://demo.pid-provider.bundesdruckerei.de/docs/manual.html)
- **Alle anderen Fälle:** selbst erzeugt mit `tools/make_test_data.py`

## Testen

```bash
node --test wallet-demo/test/service.test.js
```

Der Test startet den gebauten Prüfdienst und spielt die Beispiele und weitere Fälschungen und Fehlerfälle durch.
