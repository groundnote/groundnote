// Hand-written function-word lists (Apache-2.0, part of Groundnote). Folded forms (ä → a, ß → ss).

const DE = `aber alle allem allen aller alles als also am an ander andere anderem anderen anderer anderes
auch auf aus bei beim bin bis bist bitte bzw da dabei dadurch dafur dagegen daher dahin damit dann
daran darauf daraus darf darfst darin daruber darum darunter das dass dasselbe dein deine deinem deinen
deiner dem demselben den denn denselben der derer derselbe derselben des desselben dessen dich die dies
diese dieselbe dieselben diesem diesen dieser dieses dir doch dort du durch ein eine einem einen einer
eines einig einige einigem einigen einiger einiges einmal er es etwas euch euer eure eurem euren eurer
fur gegen gewesen hab habe haben hast hat hatte hatten hattest hier hin hinter ich ihm ihn ihnen ihr
ihre ihrem ihren ihrer ihres im in indem ins ist ja jede jedem jeden jeder jedes jene jenem jenen jener
jenes jetzt kann kannst kein keine keinem keinen keiner keines konnen konnt konnte konnten man manche
manchem manchen mancher manches mein meine meinem meinen meiner meines mich mir mit muss musste nach
nicht nichts noch nun nur ob oder ohne sehr sein seine seinem seinen seiner seines selbst sich sie sind
so solche solchem solchen solcher solches soll sollte sondern sonst uber um und uns unser unsere unserem
unseren unserer unter viel vom von vor wahrend war waren warst was weg weil weiter welche welchem welchen
welcher welches wenn werde werden wie wieder will wir wird wirst wo wollen wollte wurde wurden zu zum
zur zwar zwischen eigentlich gerne gern mal schon ganz immer wieso warum weshalb wann wer wem wen
konnten mochte mochten hatten waren ware gibt geht gehen machen macht bekommen kommt etwa uhr pro finde finden
eins zwei drei vier funf sechs sieben acht neun zehn elf zwolf mehr weniger steht stehen leute gerade`;

const EN = `a about above after again against all am an and any are as at be because been before being
below between both but by can could did do does doing down during each few for from further had has
have having he her here hers herself him himself his how i if in into is it its itself just me more
most my myself no nor not now of off on once only or other our ours ourselves out over own same she
should so some such than that the their theirs them themselves then there these they this those through
to too under until up very was we were what when where which while who whom why will with would you
your yours yourself yourselves please also get got let us may might must shall find per
one two three four five six seven eight nine ten anything something`;

/** Words of a mail frame: greeting, small talk, sign-off. Dropped only from long texts. */
const MAIL = `hallo guten tag morgen abend sehr geehrte geehrter geehrten liebe lieber lieben grusse gruss
freundlichen freundliche besten beste viele vielen dank danke herzliche herzlichen mfg vg lg
anbei angehangt ruckmeldung kurz kurze schreiben schreibe
herr herren frau damen familie grussen gruss hoffe hoffentlich wochenende gestern heute morgen ubermorgen vorab schonen schone tag
hello hi dear regards kind best thanks thank cheers sincerely hope hopefully week weekend today yesterday
tomorrow quick question questions message write writing reach`;

function set(list: string): ReadonlySet<string> {
  return new Set(list.split(/\s+/u).filter((w) => w.length > 0));
}

export const STOPWORDS: Readonly<Record<"de" | "en", ReadonlySet<string>>> = { de: set(DE), en: set(EN) };
export const MAIL_WORDS: ReadonlySet<string> = set(MAIL);

export function isStopword(folded: string, languages: readonly ("de" | "en")[]): boolean {
  return languages.some((l) => STOPWORDS[l].has(folded));
}
