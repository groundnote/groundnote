/**
 * Common German and international first names for the measurement's probe (docs/search/stages-b-c.md §18.5): a first
 * name followed by a capitalised word is a person the table does not know yet, a third party, and gets a pseudonym
 * (seam review, decision of the lead after variant D: „irrelevante Personendaten bleiben ausgeschlossen“).
 * A general list, no person of any scope. Left out on purpose: names that are also German nouns or common words at the
 * start of a sentence (Ernst, Mark, Rose, Will, May, Hope, Art, Bill, Grace, Gloria, Fortuna, Kai), so „Ernst Lage“ is
 * no person; such a name still meets the title rule („Herr Ernst Krause“).
 */
export const FIRST_NAMES: ReadonlySet<string> = new Set(
  `
Aaron Adam Adrian Agnes Ahmed Alain Albert Alberto Aleksandra Alessandro Alex Alexa Alexander Alexandra Alexej Alfred
Ali Alice Alina Aline Amelie Amir Ana Anastasia Andre Andrea Andreas Andrej Angela Angelika Anja Anke Anna Annabell
Anne Annette Annika Anton Antonia Antje Arne Arthur Astrid Ayse Barbara Bastian Beate Ben Benedikt Benjamin Bernd
Bernhard Bettina Bianca Birgit Björn Brigitte Bruno Carina Carl Carla Carlos Carmen Carolin Caroline Charlotte Chiara
Christa Christian Christiane Christina Christine Christoph Clara Claudia Claus Cornelia Daniel Daniela Dariusz David
Denis Dennis Detlef Diana Dieter Dietmar Dirk Dominik Doris Dorothea Edith Elena Elias Elif Elisabeth Elke Ella
Emil Emilia Emily Emma Erik Erika Esther Eva Fabian Felix Finn Florian Franz Franziska Frauke Frederik Friedrich
Frieda Gabriele Georg Gerd Gerhard Gisela Giulia Gregor Gudrun Guido Günter Günther Hanna Hannah Hannes Hans Harald
Hasan Heike Heiko Heinrich Heinz Helena Helene Helga Helmut Hendrik Henning Henrik Herbert Hermann Hildegard Holger
Horst Hubert Hugo Ibrahim Ida Ilse Ina Ines Inga Inge Ingo Ingrid Irina Iris Isabel Isabella Ivan Jakob Jan Jana
Janina Jannik Jasmin Jens Jessica Joachim Johann Johanna Johannes Jonas Jonathan Jörg Josef Josephine Judith Julia
Julian Juliane Julius Jürgen Justus Karin Karl Karla Karolina Katarina Katharina Kathrin Katja Kerstin Kevin Klaus
Konrad Konstantin Kristina Lara Lars Laura Lea Lena Leni Leo Leon Leonie Lina Linda Lisa Lotte Louis Luca Lucas
Ludwig Luise Lukas Maik Malte Manfred Manuel Manuela Marc Marcel Marco Marcus Margarete Maria Marie Marina Mario
Marion Marius Markus Marlene Martha Martin Martina Mathias Matthias Max Maximilian Maya Mehmet Melanie Mia Michael
Michaela Michelle Mila Milan Mohammed Monika Moritz Nadine Natalie Nicole Niklas Nico Nils Nina Noah Nora Norbert
Ole Olga Oliver Oskar Otto Patricia Patrick Paul Paula Peter Petra Philipp Pia Ralf Ralph Rainer Rebecca Regina
Reinhard Renate Rene Richard Robert Robin Roland Rolf Ronja Rudolf Ruth Sabine Sabrina Sandra Sarah Sascha Sebastian
Selina Silke Silvia Simon Simone Sofia Sonja Sophie Stefan Stefanie Steffen Stephan Susanne Svenja Sven Sylvia Tanja
Thomas Thorsten Tim Timo Tobias Tom Torsten Ulrich Ulrike Uta Ute Uwe Valentina Vanessa Vera Verena Viktor Viktoria
Volker Walter Werner Wilhelm Wolfgang Yasemin Yusuf Zoe
`
    .split(/\s+/)
    .filter((name) => name !== ""),
);
