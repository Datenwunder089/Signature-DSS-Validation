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

- **Anfragebezug:** DSS meldet Nonce und Empfänger, vergleicht sie aber nicht mit der eigenen Anfrage.
- **Ablaufdatum:** Fehlt das Feld `nbf` wie in den amtlichen Mustern, überspringt DSS 6.5.2 auch die Prüfung von `exp`.
- **Aussteller und Art des Nachweises:** DSS bestätigt auch Nachweise anderer Art und solche, die mit dem Schlüssel des Statusdienstes unterschrieben sind.
- **Statusangabe und Besitznachweis:** Fehlen sie, gibt DSS nur eine Warnung aus.
- **Vertrauensliste:** DSS übernimmt standardmäßig auch falsch unterschriebene Listen. Der Dienst startet damit nicht.

## Grenzen

- Statuslisten ruft der Dienst nicht aus dem Internet ab. Bekannt ist nur die mitgelieferte Testliste.
- Bei mdoc wird der Besitz nicht geprüft, dafür fehlt die Verbindung zu einer echten Wallet.
- Die Vertrauensliste wird nur beim Start geladen.
- Die Prüfregeln (`policy.xml`) sind gegenüber dem DSS-Standard gelockert, weil sonst auch die amtlichen Muster durchfallen. Die Änderungen stehen am Anfang der Datei.

## Herkunft der Muster

- **Muster des Bundes:** [Entwicklerhandbuch zur EUDI-Wallet](https://bmi.usercontent.opencode.de/eudi-wallet/developer-guide/)
- **Muster der Bundesdruckerei:** [Handbuch des Demo-PID-Providers](https://demo.pid-provider.bundesdruckerei.de/docs/manual.html)
- **Alle anderen Fälle:** selbst erzeugt mit `tools/make_test_data.py`

## Testen

```bash
node --test wallet-demo/test/service.test.js
```

Der Test startet den gebauten Prüfdienst und spielt die Beispiele und 25 weitere Fälschungen und Fehlerfälle durch.
