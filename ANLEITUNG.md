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

## KI (ab Version 1.1)

Unten auf **KI** tippen und einen eigenen Anthropic-API-Schlüssel eintragen (console.anthropic.com → API Keys, Guthaben nötig). Der Schlüssel bleibt auf dem Handy. Beim Export lässt er sich per Häkchen „API-Schlüssel mit exportieren“ mitsichern (eigene Datei `.gartenkarte/api-keys.json`) und wird beim Einlesen wiederhergestellt. So ein ZIP nicht an eine KI oder andere weitergeben.

- **Pflanzen bestimmen**: im Foto auf „Pflanzen bestimmen“. Ergebnis mit Art, Sicherheit, Zustand, Pflegehinweisen. „Als Punkt auf Karte“ setzt die Pflanze anhand von Standort, Blickrichtung und geschätzter Entfernung (bitte prüfen). Aufgaben lassen sich direkt übernehmen.
- **Karte aus Fotos aktualisieren**: unter „KI“ bis zu 8 Fotos wählen und „Auswerten“. Vorschläge erscheinen lila gestrichelt auf der Karte und in der Liste und werden einzeln übernommen oder verworfen.
- **Pl@ntNet (optional)**: kostenloser Schlüssel von my.plantnet.org, dort die Adresse der App (z. B. `xyz.netlify.app`) als erlaubte Domain eintragen.

Fotos werden für die Auswertung verkleinert an Anthropic bzw. Pl@ntNet gesendet.
