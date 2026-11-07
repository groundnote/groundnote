// Hand-written German word list for compound splitting (Apache-2.0, part of Groundnote).
// Folded forms (ä → a, ß → ss), lower case, at least 3 letters. Nouns in base form and verb stems
// that appear as the first part of compounds. Whole words listed here are never split.

const WORDS = `
abend abfall abgabe ablauf abluft abnahme abrechnung absage abschluss abstand abwasser abzug achse adresse
akku akte aktion alarm alter amt anbau anfang anfrage angabe angebot anhang anlage anmeldung
annahme anruf anschluss anspruch antrag antrieb antwort anwalt anzahl anzahlung apparat arbeit architekt arm
art artikel arzt aufbau aufgabe aufmass auftrag aufwand ausbau ausbildung ausfall ausgabe ausgang auskunft
ausnahme ausschreibung aussen aussicht auto bad bahn balken balkon band bank bar basis batterie
bau bauch bauherr baum beginn behorde beitrag beleg beleuchtung bereich bericht beruf bescheid beschwerde
besitz bestand bestellung betrag betreiber betrieb bett beton bewegung bewerbung bezahlung bild birne blatt
blech blitz block boden bogen bohrung brand brett brief brunnen buch buchhaltung buro bus
dach dampf dank datei daten datum dauer decke dichtung dienst dokument doppel draht druck
dunkel dusche ecke effizienz eigen eigentum eimer einbau eingang einheit einkauf einnahme einsatz einspeisung
eintrag einzel eis eisen elektrik elektro elektronik empfang ende energie entwurf erd erde erdgas
ergebnis erhaltung ersatz erzeugung estrich etage fach fahrt fahrzeug fall farbe fassade fehler feier
feld fenster ferien fern fertig feuer feuchte filter firma flache flasche fleck fliese flur
folge folie form formular fracht frage frei freigabe frist frost fruh fuge fuhrung funk
funktion fuss gang garage garantie garten gas gast gebaude gebuhr gefahr gefalle gehalt geld
gelande gemeinde gerat gerust gesamt geschaft geschoss gesetz gesprach gewahr gewerbe gewicht gewinde giebel
glas gleich graben grad grenze gross grund gruppe gummi gut haft haken halle halter
hand handel handwerk haupt haus haut hebel heiz heizung hersteller hilfe himmel hinweis hitze
hoch hof hohe holz hulle industrie info innen inhalt inspektion installation jahr kabel kalender
kalt kamin kammer kanal karte kasse kasten katalog kauf keller kessel kette kind klasse
kleber klemme klima knopf kohle kontakt konto kontrolle kopf kopie korper kosten kraft kredit
kreis kuche kuhl kunde kunst kupfer kurs kurz lack laden lage lager land lang
last lauf laut leben leer leistung leiter leitung lese licht lieferung linie liste loch
lohn luft luftung mangel mann markt maschine mass material mauer mehr meister menge messe
messung metall miete minute mittel mitarbeiter modul monat montage motor muster nacht nachweis nahe
name natur neben netz neu norm notiz not null nummer nutzung ober ofen ordner
ordnung ort paket papier parkett pass pause person pflege pflicht photovoltaik plan platte platz
plus position post preis privat probe produkt programm projekt protokoll prozess prufung puffer pumpe
punkt putz qualitat quelle rabatt rahmen rand rate raum rechnung recht regel regen regelung
reihe reinigung reise reparatur rest richtung ring rinne rohr rolle ruck ruf ruhe saft
sanierung satz schaden schalter schall schatten scheibe schein schicht schild schimmel schlauch schloss schluss
schlussel schnee schnitt schrank schraube schreiben schutz schwarz schwer see seite sensor service sicherheit
sicherung signal sockel sole solar sommer sonder sonne spannung speicher sperre spiegel spiel sprache
stadt stahl stand standard start station staub stecker steckdose stein stelle steuer steuerung stift
stoff strasse strecke strom stuck stufe stunde sturm suche summe system tabelle tafel tag
takt tank tarif taste team technik teil telefon temperatur termin test text tief tisch
titel tor trager transport treppe trocken tur uber umbau umwelt unterlage unternehmen unterschrift urlaub
verbrauch verfahren vergabe verkauf verlust vertrag verteiler verwaltung voll vorlage vorlauf vorrat vorschrift waage
wagen wahl wand wandler wann warm warme wartung wasser wechsel weg werk werkstatt werkzeug
wert wetter wind winkel winter wirtschaft woche wohn wohnung wolle zahl zahler zahlung zaun
zeichen zeichnung zeit zelle zentrale ziegel ziel zimmer zins zone zubehor zug zugang zulage
zuleitung zuschlag zuschuss zustand zweck bestell forder lade liefer melde miet mess schalt wasch
genehmigung forderung einspeis vergutung haltung spul dicht kleb schweiss sag bohr nach vor
unter kalk sand kies schotter mortel gips dammung damm bremse sperr
halb ganz ladung saule abfluss zulauf rucklauf ventil hahn armatur becken wanne
toilette spule schiene profil leiste latte sparren lattung pfanne gaube kehle first traufe
tausch verbindung wallbox firmen installation umbau speicherung erneuerung austausch wechselrichter modul module paneel kollektor solarthermie thermostat heizkorper heizkreis kessel brenner therme boiler zisterne
`;

export const GERMAN_LEXICON: ReadonlySet<string> = new Set(
WORDS.split(/\s+/u).filter((w) => w.length >= 3),
);
