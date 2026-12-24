// A device has no name, only a key. The key picks the name of a real star, so that every screen in the
// room calls the same device the same thing. Only when two keys pick the same star, the later one gets
// a number.
const stars = (
  "Vega Rigel Mira Altair Deneb Sirius Spica Castor Pollux Regulus Antares Capella Procyon Adhara " +
  "Bellatrix Alnilam Mimosa Alnitak Dubhe Mirfak Wezen Sargas Kaus Avior Alkaid Menkar Atria Alhena " +
  "Mirzam Alphard Hamal Diphda Nunki Saiph Kochab Mirach Algol Tiaki Muhlifain Aspidiske " +
  "Suhail Alphecca Mintaka Sadr Eltanin Schedar Naos Almach Caph Izar Dschubba Larawag Merak Ankaa " +
  "Girtab Enif Scheat Sabik Phecda Aludra Markeb Navi Markab Aljanah Acrab Zosma Arneb Algieba " +
  "Sheratan Phact Kraz Ruchbah Mizar Muscida Hassaleh Lesath Tarazed Athebyne Porrima Hadar Cebalrai " +
  "Cursa Rastaban Nihal Algenib Alcyone Tejat Acamar Gienah Albireo Sadalsuud " +
  "Sulafat Megrez Chara Alya Talitha Tania Alula Nashira Skat Zaurak Azha Rana Beid Keid Meissa Nashi " +
  "Maia Electra Merope Atlas Pleione Celaeno Taygeta Ain Prima Hoedus Propus Mebsuta Wasat Alzirr " +
  "Gomeisa Luyten Talita Alkes Labrum Minkar Algorab Syrma Zavijava Heze Kang Khambalia Seginus Nekkar " +
  "Xuange Edasich Thuban Grumium Alsafi Tyl Altais Aldhibah Sheliak Chechia " +
  "Okab Alshain Libertas Rotanev Sualocin Aldulfin Kitalpha Biham Homam Matar Salm Sadalbari Ancha " +
  "Situla Kullat Torcular Alrescha Revati Fumal Achird Marsic Cih Segin Miram Misam Atik Menkib"
).split(" ");

const given = new Map<string, string>();
const taken = new Set<string>();

/** The name of a device's star: "Vega", or "Vega 2" for a second one. */
export function starName(id: string): string {
  let name = given.get(id);
  if (!name) {
    const star = stars[parseInt(id.slice(0, 8), 16) % stars.length] ?? stars[0];
    name = star;
    for (let n = 2; taken.has(name); n++) name = `${star} ${n}`;
    given.set(id, name);
    taken.add(name);
  }
  return name;
}
