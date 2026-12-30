# Aufgaben

Kleine Web-App (auch als App installierbar) zum Pflegen von Aufgaben, die als GitHub-Issues
gespeichert sind. In diesem Repository liegt nur der Programmcode. Die Daten holt die App
direkt von GitHub, mit einem Zugangsschlüssel, den jedes Gerät selbst speichert.

## Einrichten

1. Seite öffnen: GitHub Pages dieses Repositorys (Settings → Pages → Branch `main`, Ordner `/`).
2. Fine-grained Token erstellen: nur die Aufgaben-Repositories, nur Recht **Issues: Read and write**.
3. Token in der App eingeben, Repositories auswählen.
4. Installieren: in Chrome „App installieren“ bzw. „Zum Startbildschirm hinzufügen“.

## So wird gespeichert

| In der App | In GitHub |
|---|---|
| Status | Label `offen`, `in arbeit`, `ausgearbeitet`, `prüfung`, `wartet`, `zurückgestellt` |
| Erledigt | Issue geschlossen |
| Hauptaufgabe / Unteraufgabe | Sub-Issues; Gruppen tragen das Label `gruppe` |
| Notiz | Kommentar |
| Fällig am | Label `fällig:JJJJ-MM-TT` |
| Für KI-Agent | Label `für KI` |
| Reihenfolge der Unteraufgaben | Reihenfolge der Sub-Issues |
| Reihenfolge der obersten Ebene | Label `pos:N` |

## Hinweise

- Der Token liegt im Browser-Speicher der Pages-Adresse. Andere Seiten unter derselben
  `github.io`-Adresse könnten ihn lesen, deshalb dort nur eigenen Code veröffentlichen.
- Nach Änderungen an den Dateien genügt ein Neuladen der App.
