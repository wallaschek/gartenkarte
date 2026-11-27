# Gartenkarte

Web-App (PWA) für den eigenen Garten: Grundriss auf dem Luftbild einzeichnen, Fotos mit GPS-Position und Blickrichtung aufnehmen, Aufgaben pflegen und alles als KI-taugliches Paket exportieren. Optional mit Claude-Anbindung zur Pflanzenbestimmung und zum Fortschreiben der Karte.

Alle Gartendaten, Fotos und API-Schlüssel bleiben lokal im Browser (IndexedDB). Das Repository enthält nur den App-Code.

Bedienung und Hinweise: siehe [ANLEITUNG.md](ANLEITUNG.md).

Bibliotheken (lokal in `lib/`): Leaflet 1.9.4, JSZip 3.10.1, piexifjs 1.0.6, Anthropic TypeScript SDK 1.14.0 (gebündelt).
Kartendaten: © OpenStreetMap-Mitwirkende, © Geobasis NRW (dl-de/zero-2-0), Esri World Imagery.
