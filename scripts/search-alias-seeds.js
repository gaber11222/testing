'use strict';
/* Curated spelling variants / transliterations / nicknames for search.
 * Seeded into `search_alias` by scripts/search-index.js.  Only alternate
 * spellings of real names are listed here (no invented data): the engine needs
 * to find "Tchaikovsky" when the catalog stores "Чайковский", "Beyonce" for
 * "Beyoncé", "Jay Z" for "JAY-Z", Arabic script for Latin names and vice versa,
 * regional spellings ("Oum Kalthoum" / "أم كلثوم"), and common abbreviations.
 */

/* [variant, canonical 1, canonical 2 …] — all forms become interchangeable. */
const GROUPS = [
  /* Arabic / world music — Latin ↔ Arabic script */
  ['أم كلثوم', 'Oum Kalthoum', 'Umm Kulthum', 'Oum Kalsoum', 'Om Kalsoum'],
  ['فيروز', 'Fairuz', 'Fairouz', 'Feyrouz', 'Fayrouz'],
  ['عبد الحليم حافظ', 'Abdel Halim Hafez', 'Abd El Halim Hafez', 'Abdul Halim Hafez'],
  ['محمد عبد الوهاب', 'Mohamed Abdel Wahab', 'Mohammed Abdel Wahab', 'Mohamed Abdelwahab'],
  ['فريد الأطرش', 'Farid Al Atrash', 'Farid el Atrache', 'Farid al-Atrash', 'Farid El Atrache', 'Farid El Atrash', 'Farid Al Atrache'],
  ['أسمهان', 'Asmahan', 'Amal al-Atrash'],
  ['طلال مداح', 'Talal Maddah', 'Talal Madah'],
  ['محمد عبده', 'Mohammed Abdu', 'Mohamed Abdo', 'Mohammed Abdo'],
  ['كاظم الساهر', 'Kadim Al Sahir', 'Kazem Al Saher', 'Kadhem Saher'],
  ['ماجدة الرومي', 'Majida El Roumi', 'Magida El Roumi', 'Majida al Roumi', 'Majida Al Roumi'],
  ['نجاة الصغيرة', 'Nagat Al Saghira', 'Nagat El Saghira', 'Najaat', 'Najat Al Saghira', 'Najat El Saghira'],
  ['وردة', 'Warda', 'Warda Al-Jazairia', 'Warda El Jazairia', 'Warda Al Jazairia', 'Warda El Jazairia'],
  ['صباح فخري', 'Sabah Fakhri', 'Sabah Fakhry'],
  ['صباح', 'Sabah', 'Sabouha', 'Sabah Al Lebanese'],
  ['وديع الصافي', 'Wadih El Safi', 'Wadie El Safi', 'Wadih Al Safi'],
  ['زياد الرحباني', 'Ziad Rahbani', 'Ziad Al Rahbani'],
  ['رضا رجب', 'Reda Rajab', 'Reda Ragab'],
  ['ناصيف زيتون', 'Nassif Zeytoun', 'Nassif Zaitoun'],
  ['سعد المجرد', 'Saad Lamjarred', 'Saad El Majrred', 'Saad Al Majred'],
  ['عمرو دياب', 'Amr Diab', 'Amro Diab'],
  ['تامر حسني', 'Tamer Hosny', 'Tamer Hosni', 'Tamer Hussein'],
  ['محمد حماقي', 'Mohamed Hamaki', 'Mohammed Hamaki'],
  ['شيرين', 'Sherine', 'Sherine Abdel Wahab', 'Shireen'],
  ['نانسي عجرم', 'Nancy Ajram', 'Nanci Ajram'],
  ['إليسا', 'Elissa', 'Elyssa', 'Elisa Zakaria'],
  ['راشد الماجد', 'Rashed Al Majed', 'Rashid Al Majid'],
  ['حسين الجسمي', 'Hussain Al Jassmi', 'Hussein Al Jasmi'],
  ['عيسى المرزوق', 'Essa Al Marzoug'],
  ['أبو', 'Abu', 'Abu Jehad'],
  ['اليسا', 'Elissa'],
  ['مروان خوري', 'Marwan Khoury', 'Marwan Khouri'],
  ['جوليا بطرس', 'Julia Boutros', 'Juliette Boutros', 'Julia Boutros'],
  ['مارسيل خليفة', 'Marcel Khalife', 'Marcel Khalifa'],
  ['ليلى مراد', 'Layla Murad', 'Leila Mourad'],
  ['داليدا', 'Dalida'],
  ['فرقة المصريين', 'Al Massrieen', 'El Masreyyeen', 'The Egyptians'],
  ['مشروع ليلى', 'Mashrou Leila', 'Mashrou3 Leila'],
  ['كايروكي', 'Cairokee', 'Cairo Ke'],
  ['وسط البلد', 'Wust El Balad', 'Wust El Balad Band'],
  ['مسار إجباري', 'Massar Egbari'],
  ['الموجي', 'El Mowgii', 'Al Mawgii'],
  ['عمر خيرت', 'Omar Khairat', 'Omar Khayrat'],
  ['عمر سليمان', 'Omar Souleyman', 'Omar Souleiman'],
  ['إلياس رحباني', 'Elias Rahbani', 'Elias Al Rahbani'],
  ['زكي ناصيف', 'Zaki Nassif'],
  ['فهد بلان', 'Fahd Ballan', 'Fahed Balasem'],
  ['رياض السنباطي', 'Riad Al Sunbati', 'Riad El Sonbaty', 'Riad El Sounbati', 'Riad Sonbaty'],
  ['بليغ حمدي', 'Baligh Hamdi', 'Baligh Hamdy', 'Baleegh Hamdi'],
  ['ميادة الحناوي', 'Mayada El Hennawy', 'Mayada al-Hannawi'],
  ['أصالة', 'Assala', 'Assala Nasri', 'Asala'],
  ['كارول سماحة', 'Carole Samaha', 'Carol Samaha'],
  ['هيفاء وهبي', 'Haifa Wehbe', 'Haifa Wahbi'],
  ['ياسمين حمدان', 'Yasmine Hamdan'],
  ['لينا شماميان', 'Lena Chamamyan'],
  ['ديمة بشار', 'Dima Bshar'],
  ['عبدالله رشدي', 'Abdullah Rushdi'],

  /* International names that appear in non-Latin scripts or varied spellings */
  ['Чайковский', 'Tchaikovsky', 'Pyotr Ilyich Tchaikovsky', 'Chernaikovsky'],
  ['Пётр Чайковский', 'Tchaikovsky', 'Pyotr Ilyich Tchaikovsky'],
  ['Pyotr Ilyich Tchaikovsky', 'Tchaikovsky'],
  ['Прокофьев', 'Prokofiev', 'Sergei Prokofiev', 'Sergey Prokofiev'],
  ['Рахманинов', 'Rachmaninoff', 'Rachmaninov', 'Sergei Rachmaninoff'],
  ['Стравинский', 'Stravinsky', 'Igor Stravinsky'],
  ['Мусоргский', 'Mussorgsky', 'Modest Mussorgsky', 'Moussorgsky'],
  ['Шостакович', 'Shostakovich', 'Dmitri Shostakovich'],
  ['Бородин', 'Borodin', 'Alexander Borodin'],
  ['Кино', 'Kino', 'Кино (Kino)'],
  ['Виктор Цой', 'Viktor Tsoi', 'Viktor Tsoy', 'Viktor Tsoï'],
  ['Земфира', 'Zemfira', 'Земфира Рамазанова'],
  ['ДДТ', 'DDT', 'D.D.T.'],
  ['Ария', 'Aria', 'Ariya'],
  ['Мумий Тролль', 'Mumiy Troll', 'Mummy Troll'],
  ['Би-2', 'Bi-2', 'B-2'],
  ['Сплин', 'Splean', 'Splin'],
  ['Ленинград', 'Leningrad', 'Ленинград (Leningrad)'],
  ['t.A.T.u.', 'tATu', 'Tatu'],
  ['Тату', 'tATu', 'Tatu'],
  ['Бейонсе', 'Beyonce', 'Beyoncé'],
  ['Битлз', 'The Beatles', 'Beatles'],
  ['Адель', 'Adele'],
  ['Рамштайн', 'Rammstein'],
  ['Металлика', 'Metallica'],
  ['Мадонна', 'Madonna'],
  ['Эминем', 'Eminem'],

  ['Bjork', 'Björk'],
  ['Beyonce', 'Beyoncé'],
  ['Rosalia', 'Rosalía'],
  ['Sigur Ros', 'Sigur Rós'],
  ['Olafur Arnalds', 'Ólafur Arnalds'],
  ['Sinead O Connor', 'Sinéad O\'Connor', "Sinéad O'Connor"],
  ['Janelle Monae', 'Janelle Monáe'],
  ['Chopin', 'Frédéric Chopin', 'Frederic Chopin', 'Fryderyk Chopin'],
  ['Frederic Chopin', 'Frédéric Chopin', 'Fryderyk Chopin'],
  ['Debussy', 'Claude Debussy'],
  ['Beethoven', 'Ludwig van Beethoven'],
  ['Mozart', 'Wolfgang Amadeus Mozart'],
  ['Bach', 'Johann Sebastian Bach', 'J.S. Bach', 'JS Bach'],
  ['Vivaldi', 'Antonio Vivaldi'],
  ['Ravel', 'Maurice Ravel'],
  ['Satie', 'Erik Satie'],
  ['Stravinsky', 'Igor Stravinsky'],
  ['Schoenberg', 'Arnold Schoenberg', 'Schönberg'],

  ['Jay Z', 'JAY-Z', 'Jay-Z', 'Shawn Carter'],
  ['P Diddy', 'Puff Daddy', 'P. Diddy', 'Sean Combs', 'Diddy', 'Puff Daddy & The Family'],
  ['Diddy', 'Puff Daddy', 'P. Diddy', 'Sean Combs'],
  ['Kanye', 'Kanye West', 'Ye'],
  ['Ye', 'Kanye West'],
  ['The Weeknd', 'Weeknd'],
  ['Childish Gambino', "Donald Glover", 'mcDJ'],
  ['Frank Ocean', 'Frank Ocean (Christopher Breaux)'],
  ['Tyler the Creator', 'Tyler, The Creator', 'Tyler, the Creator'],
  ['A Tribe Called Quest', 'ATCQ'],
  ['Wu Tang Clan', 'Wu-Tang Clan', 'Wu Tang'],
  ['MF DOOM', 'MF Doom', 'DOOM', 'Metal Fingers'],
  ['Outkast', 'OutKast'],
  ['Lauryn Hill', 'Ms. Lauryn Hill'],
  ['The Notorious B.I.G.', 'Notorious B.I.G.', 'Biggie Smalls', 'Biggie', 'Christopher Wallace'],
  ['Tupac', '2Pac', '2 Pac', 'Makaveli'],
  ['2Pac', 'Tupac', '2 Pac', 'Makaveli'],
  ['Snoop Dogg', 'Snoop Lion', 'Snoop'],
  ['Dr. Dre', 'Dr Dre', 'Andre Young'],
  ['Nas', 'Nasir Jones'],
  ['Eminem', 'Slim Shady', 'Marshall Mathers'],
  ['D Angelo', "D'Angelo", 'D\'Angelo (Michael Archer)'],
  ['Anderson Paak', 'Anderson .Paak', 'Anderson .Paak (with the Free Nationals)'],
  ['Led Zeppelin', 'LedZep'],
  ['Pink Floyd', 'The Pink Floyd'],
  ['The Beatles', 'Beatles'],
  ['Rolling Stones', 'The Rolling Stones', 'Stones'],
  ['The Rolling Stones', 'Rolling Stones'],
  ['Queen', 'Queen (band)'],
  ['Radiohead', 'Radio Head'],
  ['Massive Attack', 'Massive Atack'],
  ['Portishead', 'Portis Head'],
  ['Aphex Twin', 'Richard D. James', 'AFX', 'Caustic Window'],
  ['Four Tet', 'Kieran Hebden', 'KH'],
  ['Burial', 'William Bevan'],
  ['Bonobo', 'Simon Green'],
  ['Floating Points', 'Sam Shepherd'],
  ['FKA twigs', 'FKA Twigs', 'Twigs'],
  ['Charli XCX', 'Charli xcx', 'Charli'],
  ['Caroline Polachek', 'Caroline Polacheck'],
  ['Rüfüs Du Sol', 'Rufus Du Sol', 'RÜFÜS'],
  ['Rufus Du Sol', 'RÜFÜS DU SOL'],
  ['Boards of Canada', 'BoC', 'BOC'],
  ['Autechre', 'Autechre (Sean Booth & Rob Brown)'],
  ['Squarepusher', 'Tom Jenkinson'],
  ['Venetian Snares', 'Aaron Funk'],
  ['µ-Ziq', 'µ-ziq', 'u-Ziq', 'mu-Ziq', 'Mike Paradinas'],
  ['Sigur Rós', 'Sigur Ros'],
  ['Röyksopp', 'Royksopp'],
  ['Hüsker Dü', 'Husker Du', 'Husker Dü'],
  ['R.E.M.', 'REM'],
  ['U2', 'U-2'],
  ['AC/DC', 'ACDC', 'AC DC'],
  ['Guns N Roses', "Guns N' Roses", 'Guns N’ Roses', 'GnR'],
  ['The Velvet Underground', 'Velvet Underground'],
  ['Blur', 'Blur (band)'],
  ['Oasis', 'Oasis (band)'],
  ['Gorillaz', 'Gorillaz (band)'],
  ['Daft Punk', 'DaftPunk'],
  ['Kraftwerk', 'Kraftwerk (band)'],
  ['Stereolab', 'Stereo Lab'],
  ['My Bloody Valentine', 'MBV'],
  ['Cocteau Twins', 'Cocteau Twins (band)'],
  ['Talking Heads', 'Talkinghead'],
  ['David Bowie', 'Bowie', 'Ziggy Stardust'],
  ['Prince', 'Prince Rogers Nelson', 'The Artist Formerly Known as Prince'],
  ['Madonna', 'Madonna Louise Ciccone'],
  ['Michael Jackson', 'MJ', 'Michael Joe Jackson'],
  ['Stevie Wonder', 'Stevland Morris'],
  ['Aretha Franklin', 'Aretha', 'Queen of Soul'],
  ['Nina Simone', 'Eunice Kathleen Waymon'],
  ['Billie Holiday', 'Lady Day'],
  ['Ella Fitzgerald', 'Ella'],
  ['Miles Davis', 'Miles Dewey Davis III'],
  ['John Coltrane', 'Coltrane', 'Trane'],
  ['Charlie Parker', 'Bird', 'Yardbird'],
  ['Thelonious Monk', 'Monk'],
  ['Herbie Hancock', 'Herbie'],
  ['Kamasi Washington', 'Kamasi'],
  ['Sun Ra', 'Herman Blount'],
  ['Alice Coltrane', 'Turiyasangitananda'],
  ['Pharoah Sanders', 'Pharaoh Sanders'],
  ['Fela Kuti', 'Fela', 'Fela Anikulapo Kuti'],
  ['Bob Marley', 'Bob Marley & The Wailers', 'Bob Marley and the Wailers'],
  ['Cesária Évora', 'Cesaria Evora', 'Cesária Evora'],
  ['Cesaria Evora', 'Cesária Évora'],
  ['Astor Piazzolla', 'Piazzolla'],
  ['João Gilberto', 'Joao Gilberto'],
  ['Antônio Carlos Jobim', 'Antonio Carlos Jobim', 'Tom Jobim', 'Jobim'],
  ['Caetano Veloso', 'Caetano'],
  ['Gilberto Gil', 'Gilberto Passos Gil Moreira'],
  ['Gal Costa', 'Gal'],
  ['Milton Nascimento', 'Milton'],
  ['Jorge Ben', 'Jorge Ben Jor'],
  ['Cartola', 'Angenor de Oliveira'],
  ['Ravi Shankar', 'Pandit Ravi Shankar'],
  ['R.D. Burman', 'RD Burman', 'Rahul Dev Burman'],
  ['A.R. Rahman', 'AR Rahman', 'A. R. Rahman', 'Allah Rakha Rahman'],
  ['Lata Mangeshkar', 'Lata'],
  ['Kishore Kumar', 'Kishore'],
  ['Mohammed Rafi', 'Mohammad Rafi', 'Rafi'],
  ['Nusrat Fateh Ali Khan', 'Nusrat', 'NFAK'],
  ['Rush', 'Rush (band)'],

  /* Album title variants people type in */
  ['OK Computer', 'OK Computer OKNOTOK'],
  ['The Dark Side of the Moon', 'Dark Side of the Moon', 'DSOTM'],
  ['The Wall', 'Pink Floyd The Wall'],
  ['Kind of Blue', 'Kind Of Blue (Legacy Edition)'],
  ['Abbey Road', 'Beatles Abbey Road'],
  ['Sgt Peppers', "Sgt. Pepper's Lonely Hearts Club Band", 'Sgt. Pepper'],
  ['Blue Monday', 'Blue Monday (Single)', 'Blue Monday 88'],
];

/* Folded-name equivalence classes: every folded form in a group maps to the
 * same class id.  Used by the importer and the duplicate repair so an artist
 * imported under an Arabic name and one under its Latin transliteration
 * (أم كلثوم / Umm Kulthum) resolve to the same row instead of duplicating.
 * Multi-word groups are only trusted when the whole folded name matches — a
 * short shared token ("Sabah" in "Sabah Fakhri") does not merge. */
let _equiv = null;
let _foldFn = null;
function equivalence() {
  if (_equiv) return _equiv;
  if (!_foldFn) _foldFn = require('../app/lib/normalize').fold;
  const fold = _foldFn;
  const nameToClass = new Map();
  const classMembers = [];
  for (const group of GROUPS) {
    const forms = group.flatMap((g) => String(g).split('|')).map((x) => x.trim()).filter(Boolean);
    const folded = [...new Set(forms.map(fold).map((f) => f.replace(/ /g, '')).filter((f) => f.length >= 4))];
    if (folded.length < 2) continue;
    let cls = null;
    for (const f of folded) if (nameToClass.has(f)) { cls = nameToClass.get(f); break; }
    if (cls == null) { cls = classMembers.length; classMembers.push(new Set()); }
    for (const f of folded) { if (!nameToClass.has(f)) nameToClass.set(f, cls); classMembers[cls].add(f); }
  }
  _equiv = { nameToClass, classMembers };
  return _equiv;
}
function equivalenceClass(foldedName) {
  const { nameToClass } = equivalence();
  const k = String(foldedName || '').replace(/ /g, '');
  return k && nameToClass.has(k) ? nameToClass.get(k) : null;
}
function equivalentNames(foldedName) {
  const cls = equivalenceClass(foldedName);
  if (cls == null) return [String(foldedName || '').replace(/ /g, '')];
  return [...equivalence().classMembers[cls]];
}

function seedAliases(search, db) {
  search.ensureSchema && search.ensureSchema();
  const ins = db.prepare('INSERT OR IGNORE INTO search_alias(term, canon, kind) VALUES (?,?,?)');
  const fold = require('../app/lib/normalize').fold;
  let n = 0;
  const tx = db.transaction(() => {
    for (const group of GROUPS) {
      const forms = group.flatMap((g) => String(g).split('|')).map((x) => x.trim()).filter(Boolean);
      const folded = [...new Set(forms.map(fold).filter((f) => f.length >= 2))];
      for (const a of folded) {
        for (const b of folded) {
          if (a === b) continue;
          const r = ins.run(a, b, 'any');
          if (r.changes) n++;
        }
      }
    }
  });
  tx();
  return n;
}

module.exports = { GROUPS, seedAliases, equivalence, equivalenceClass, equivalentNames };
