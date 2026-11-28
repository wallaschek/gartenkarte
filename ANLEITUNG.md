# Gartenkarte – Web-App für den Garten

Reine Browser-App (PWA). Läuft auf Android in Chrome, lässt sich als App auf den Startbildschirm legen und speichert alles lokal auf dem Handy.

## Warum eigenes Hosting?

Kamera, GPS und Kompass gibt der Browser nur Seiten frei, die über **HTTPS** ausgeliefert werden. Die Dateien in diesem Ordner müssen deshalb einmal auf einen kostenlosen HTTPS-Webspace:

- **GitHub Pages** (empfohlen): Repository anlegen, Ordnerinhalt hochladen, unter Settings → Pages „Deploy from branch: main / root“ wählen. Adresse: `https://<name>.github.io/<repo>/`
- **Netlify Drop**: https://app.netlify.com/drop öffnen und den Ordner hineinziehen (kostenloses Konto nötig, damit die Seite bestehen bleibt).

Danach die Adresse in Chrome auf dem Handy öffnen → Menü → „Zum Startbildschirm hinzufügen“.

## Bedienung

1. Zielkreuz: Karte springt zum Standort. Ebenen-Knopf: Luftbild NRW (10 cm), OpenStreetMap, Esri-Satellit, Flurstücksgrenzen.
2. **Zeichnen**: Fläche (Rasen, Beet …), Linie (Hecke, Zaun) oder Punkt (einzelne Pflanze). Eckpunkte antippen, verschieben, „Fertig“. Jedes Element hat Name, Art, Sorte, Notizen und Aufgaben.
3. **Foto**: Sucher mit Kompassband, Neigung und GPS-Genauigkeit. Beim Auslösen werden Position (gemittelt über die letzten Sekunden), Blickrichtung, Neigung, Roll und Zeit gespeichert. Fotos innerhalb einer Fläche werden ihr automatisch zugeordnet.
4. Im Foto lassen sich Blickrichtung (Regler) und Position (auf der Karte ziehen) korrigieren.
5. **Export**: ZIP mit `manifest.json`, `garden.geojson`, `photos.geojson`, Fotos mit EXIF-GPS und Blickrichtung, je Foto eine JSON-Datei und `README.md` mit Formatbeschreibung und Prompt-Vorschlag. Der Export lässt sich auf einem anderen Gerät wieder einlesen (Sicherung).

## Genauigkeit

- GPS im Garten ±3–5 m, unter Bäumen und an der Hauswand oft schlechter. Grundriss lieber am Luftbild zeichnen.
- Kompass ±5–15°, Metall und Stahlbeton stören. Vorher das Handy einmal in einer Acht bewegen.
- Für echte 3D-Modelle (Photogrammetrie) braucht es viele überlappende Fotos (60–80 % Überlappung) aus verschiedenen Positionen.

## Ungenaues GPS (ab Version 2.2)

Ist die GPS-Position beim Auslösen ungenauer als ±10 m (oder fehlt sie ganz), erscheint in der Kamera ein Hinweis mit **„Position von Hand setzen“**. Damit schließt sich die Kamera, das Foto erscheint als ziehbarer Punkt auf der Karte, und du schiebst ihn an die Stelle, an der du standest. Mit **„Später“** bleibt das Foto in der Liste als „Position prüfen“ markiert; im Foto selbst kannst du die Position dann setzen oder mit „Passt so“ bestätigen. Im KI-Export steht bei solchen Fotos `position.unsure: true`.

## Aufgaben nach Zeitpunkt (ab Version 2.4)

Die Aufgabenliste zeigt standardmäßig nur, was **jetzt** dran ist. Mit „Alle“ siehst du auch spätere Aufgaben, jeweils mit „ab März 2027“ o. ä. Den Zeitpunkt erkennt die App aus dem Text (Monatsnamen, „Frühjahr“, „Sommer“, „Herbst“, „Winter“, „nach dem Frost“, „Ende/Mitte März“), bei KI-Aufgaben liefert Claude ein Startdatum. Im Element kannst du das Datum („ab“) pro Aufgabe ändern oder leeren (= sofort). Die Zahl am Element in der Liste zählt nur Aufgaben, die jetzt dran sind.

## KI (ab Version 1.1)

Unten auf **KI** tippen und einen eigenen Anthropic-API-Schlüssel eintragen (console.anthropic.com → API Keys, Guthaben nötig). Der Schlüssel bleibt auf dem Handy. Beim Export lässt er sich per Häkchen „API-Schlüssel mit exportieren“ mitsichern (eigene Datei `.gartenkarte/api-keys.json`) und wird beim Einlesen wiederhergestellt. So ein ZIP nicht an eine KI oder andere weitergeben.

- **Pflanzen bestimmen**: im Foto auf „Pflanzen bestimmen“. Ergebnis mit Art, Sicherheit, Zustand, Pflegehinweisen. „Als Punkt auf Karte“ setzt die Pflanze anhand von Standort, Blickrichtung und geschätzter Entfernung (bitte prüfen). Aufgaben lassen sich direkt übernehmen.
- **Karte aus Fotos aktualisieren**: unter „KI“ bis zu 8 Fotos wählen und „Auswerten“. Vorschläge erscheinen lila gestrichelt auf der Karte und in der Liste und werden einzeln übernommen oder verworfen.
- **Pl@ntNet (optional)**: kostenloser Schlüssel von my.plantnet.org, dort die Adresse der App (z. B. `xyz.netlify.app`) als erlaubte Domain eintragen.

Fotos werden für die Auswertung verkleinert an Anthropic bzw. Pl@ntNet gesendet.

### Gleiche Pflanze mehrfach im Garten (ab Version 2.3)

Erkennt die KI eine Pflanze, zeigt die App alle eingezeichneten Elemente derselben Art mit ihrem Abstand zur geschätzten Lage (aus Fotostandort, Blickrichtung und geschätzter Entfernung; ohne Blickrichtung zum Fotostandort). Du wählst, welches Element aktualisiert wird, oder legst mit **„Als neue Pflanze anlegen“** ein neues an. Das Element, das die KI selbst für passend hält, ist hervorgehoben. Bei Kartenvorschlägen vom Typ „Ergänzen“ steht ebenfalls der Abstand dabei, und es gibt „Als neue Pflanze anlegen“; bei „Neu“-Vorschlägen weist die App auf gleiche Arten in der Nähe hin.

## Mehrere Gärten und Cloud-Sync (ab Version 2.0)

Oben links auf den Gartennamen tippen: Dort wechselst du zwischen Gärten, legst neue an und teilst sie.

### Einmalig: Supabase einrichten (etwa 10 Minuten)

1. Auf [supabase.com](https://supabase.com) kostenlos anmelden und **New project** anlegen (Region z. B. *Central EU (Frankfurt)*, Datenbank-Passwort gut aufheben).
2. Im Projekt links **SQL Editor** öffnen, den kompletten Inhalt von [`supabase/setup.sql`](supabase/setup.sql) hineinkopieren, in der Zeile mit `DEINE-EMAIL@example.com` die eigene E-Mail-Adresse (klein geschrieben) eintragen und **Run** drücken. Nur Adressen in der Tabelle `garden_creators` dürfen neue Cloud-Gärten anlegen; weitere lassen sich später im *Table Editor* ergänzen. Das legt Tabellen, Fotospeicher und Zugriffsregeln an und darf auch mehrfach ausgeführt werden.
3. **Authentication → URL Configuration**: *Site URL* auf `https://wallaschek.github.io/gartenkarte/` setzen (dorthin führen die Bestätigungslinks aus den E-Mails).
4. **Project Settings → API** (bzw. *API Keys*): *Project URL* und den *anon*/*publishable* Key kopieren.
5. In der App: Gartenname antippen → **Konto** → beide Werte eintragen → **Verbinden**. Alternativ trägt man sie in `config.js` ein, dann sind sie für alle Geräte und Mitglieder schon vorbelegt (der anon-Key ist für Web-Apps gedacht, die Daten schützen die Zugriffsregeln).

### Benutzen

- **Konto anlegen / anmelden** mit E-Mail und Passwort. Beim Anlegen kommt eine Bestätigungs-E-Mail. Supabase verschickt im Gratis-Tarif nur wenige E-Mails pro Stunde. **„Confirm email“ unbedingt eingeschaltet lassen**: Sonst könnte sich jemand mit der Adresse einer eingeladenen Person registrieren und deren Einladung übernehmen.
- **In die Cloud hochladen und teilen**: macht den geöffneten Garten zu einem Cloud-Garten, du bist Eigentümer.
- **Einladen**: E-Mail-Adresse und Rolle (*Bearbeiten* oder *Nur lesen*) eingeben. Die Person legt in der App ein Konto mit genau dieser Adresse an oder meldet sich an; der Garten erscheint dann in ihrer Gartenliste und wird mit einem Tipp geladen.
- **Abgleich**: automatisch nach jeder Änderung, beim Öffnen der App, alle 2 Minuten und live, wenn ein anderes Gerät etwas ändert. Offline Erfasstes wird nachgeholt. Status oben: „Sync ✓“, „Sync …“, „offline“, „nur lesen“.
- **Gleichzeitige Änderungen** werden pro Feld zusammengeführt: Benennt jemand ein Beet um, während ein anderer dort eine Aufgabe ergänzt, bleibt beides erhalten. Ändern zwei Personen dasselbe Feld, gewinnt die zuletzt synchronisierte Änderung.
- **Fotos** werden für die Cloud auf 2560 px verkleinert (ca. 1 MB). Der Gratis-Tarif bietet 1 GB Dateispeicher, also grob 1000 Fotos.
- **Rollen**: Eigentümer verwalten Mitglieder, *Bearbeiten* darf alles im Garten ändern, *Nur lesen* sieht alles, Änderungen bleiben lokal.
- Die KI-Schlüssel werden **nicht** synchronisiert; jede Person nutzt ihren eigenen.
- **Sicherheit**: Registrieren kann sich jeder, der die App findet. Ohne Einladung sieht und schreibt ein solches Konto aber nichts und kann keine Fotos hochladen; Gärten anlegen dürfen nur Adressen aus `garden_creators`. Wer gar keine fremden Konten möchte, schaltet unter *Authentication → Sign In / Providers* „Allow new users to sign up“ aus und legt Mitnutzer im Dashboard unter *Authentication → Users → Add user* an.
