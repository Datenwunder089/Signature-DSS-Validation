# Wallet-Demo

Zeigt, wie Personenausweis-Nachweise (PID) aus der EUDI-Wallet geprüft werden. **Nur für Testdaten:** Es ist keine echte Wallet angebunden, und vertraut wird nur einer selbst erstellten Test-Vertrauensliste.

Die Seite `wallet.html` hat zwei Teile:

- **Mit QR-Code ausweisen:** Die Seite zeigt einen QR-Code, eine simulierte Wallet scannt ihn, die Person gibt Vor- und Nachname frei, und das Ergebnis erscheint auf der Seite.
- **Einzelne Fälle ansehen:** gültige, gefälschte und amtliche Muster-Nachweise zum Anklicken.

Die Seite läuft auch ohne Server und zeigt dann aufgezeichnete Ergebnisse. Mit laufendem Prüfdienst wird live geprüft, auch eigene Test-Nachweise.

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

### Mit dem Handy scannen

Der Code öffnet auf dem Handy eine Test-Wallet im Browser. Dafür muss das Handy die Seite erreichen:

- **Im selben WLAN:** Mit `npm start` steht im QR-Code automatisch die Adresse des Rechners im Netzwerk. Die Firewall muss Port 3000 zulassen. Ist es die falsche Adresse, etwa wegen VPN oder virtueller Maschinen, öffnen Sie die Seite auf dem Rechner direkt unter `http://<IP-Adresse im WLAN>:3000/wallet.html`. Dann steht genau diese Adresse im Code.
- **Auf einem Server oder mit Docker:** `PUBLIC_URL` auf die Adresse setzen, unter der die Seite erreichbar ist, zum Beispiel `PUBLIC_URL=https://validator.example.com`. Docker öffnet Port 3000 nur für den eigenen Rechner, für das Handy muss davor ein Webserver laufen (siehe `deploy/nginx.conf.example`).

Ohne Handy genügt die Test-Wallet, die auf der Seite neben dem QR-Code steht.

## Ablauf mit QR-Code

`presentation.js` folgt dem Standard [OpenID4VP 1.0](https://openid.net/specs/openid-4-verifiable-presentations-1_0.html):

1. Die Seite legt eine Anfrage an (`POST /api/v1/presentation`). Der QR-Code enthält nur deren Kennung.
2. Die Wallet holt die Anfrage ab. Das geht genau einmal und höchstens fünf Minuten lang.
3. Die Wallet schickt den Nachweis oder eine Absage. Der Server prüft ihn mit dem Prüfdienst und vergleicht ihn mit der Anfrage.
4. Nur die Seite, die den QR-Code zeigt, kann das Ergebnis abfragen.

Für eine echte Wallet fehlt noch:

| Baustein | Stand in der Demo |
|---|---|
| Registrierung im EUDI-Hub mit Zugangszertifikat | fehlt, die Anfrage ist nicht signiert. Den Namen der anfragenden Stelle zeigt eine echte Wallet aus den Zertifikaten an. |
| Verschlüsselte Antwort (`direct_post.jwt`) | fehlt, die Antwort ist höchstens durch HTTPS geschützt, im WLAN mit `npm start` gar nicht |
| Aufruf der Wallet-App | der QR-Code öffnet die Test-Wallet statt der echten App |
| Wallet auf demselben Gerät | nur simuliert, echt braucht es einen sicheren Rücksprung zur Seite (`redirect_uri` mit `response_code`) |
| Amtliche Vertrauens- und Statuslisten | die Demo kennt nur ihre eigenen Testlisten |
| Mehrere Server | offene Anfragen liegen nur im Speicher eines Servers |

Der Schlüssel der simulierten Wallet steht offen in `test-wallet.json`. Jeder kann damit Nachweise für diese Demo erstellen, sie sagen also nichts über eine Person aus.

Zur Planung: Laut Prüfleitfaden des Bundes ist der QR-Code beim Vertrauensniveau „hoch“ nur vor Ort erlaubt, online nur beim Niveau „substanziell“.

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
- Beim Datum des Besitznachweises fällt nur ein Wert in der Zukunft auf. Dass er frisch ist, ergibt sich beim Ausweisen per QR-Code aus der Nonce, die einmalig ist und nur fünf Minuten gilt. Der Prüfleitfaden des Bundes verlangt zusätzlich ein enges Zeitfenster.
- Die Prüfregeln (`policy.xml`) sind gegenüber dem DSS-Standard gelockert, weil sonst auch amtliche Muster durchfallen. Die Änderungen stehen am Anfang der Datei.

## Herkunft der Muster

- **Muster des Bundes:** [Entwicklerhandbuch zur EUDI-Wallet](https://bmi.usercontent.opencode.de/eudi-wallet/developer-guide/)
- **Muster der Bundesdruckerei:** [Handbuch des Demo-PID-Providers](https://demo.pid-provider.bundesdruckerei.de/docs/manual.html)
- **Alle anderen Fälle:** selbst erzeugt mit `tools/make_test_data.py`

## Testen

```bash
node --test wallet-demo/test/*.test.js
```

`service.test.js` startet den gebauten Prüfdienst und spielt die Beispiele, weitere Fälschungen und Fehlerfälle und den Ablauf mit QR-Code durch. `presentation.test.js` prüft den Ablauf ohne Prüfdienst.
