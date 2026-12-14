'use strict';
/* Creates a throwaway database with a handful of placeholder rows so the
 * full smoke test can exercise every template/route without touching
 * production data.  Run: FIELDER_DB=/tmp/fielder-test.db node scripts/test-fixture.js
 */
process.env.FIELDER_DB = process.env.FIELDER_DB || '/tmp/fielder-test.db';
const fs = require('fs');
try { fs.unlinkSync(process.env.FIELDER_DB); } catch (e) {}
const { db } = require('../app/lib/db');

db.prepare(`INSERT INTO artists (id,name,slug,picture,area,formed,artist_type,genres,fans,bio,description,wikipedia) VALUES
 (1,'Fixture Artist','fixture-artist',NULL,'London, UK','1991','Group','["trip hop","electronic"]',100000,'Fixture Artist are a fixture band used for automated testing of the FIELDER application.','English band','https://en.wikipedia.org/wiki/Portishead'),
 (2,'Second Fixture','second-fixture',NULL,'Berlin, Germany','2004','Person','["ambient"]',50000,'Second Fixture is a solo project used for testing.','German producer',NULL)`).run();

db.prepare(`INSERT INTO albums (id,title,slug,artist_id,remote_cover,release_date,year,album_type,label,nb_tracks,duration,genres,fans,upc) VALUES
 (1,'Fixture Album','fixture-album',1,NULL,'1994-08-22',1994,'album','Fixture Records',3,900,'["trip hop"]',20000,'123'),
 (2,'Second Album','second-album',2,NULL,'2011-02-18',2011,'ep','Test Label',2,600,'["ambient"]',9000,NULL)`).run();

db.prepare(`INSERT INTO songs (id,title,slug,artist_id,album_id,track_no,disc_no,duration,genres,popularity) VALUES
 (1,'Opening Track','opening-track',1,1,1,1,300,'["trip hop"]',900000),
 (2,'Middle Track','middle-track',1,1,2,1,280,'["trip hop"]',800000),
 (3,'Closing Track','closing-track',1,1,3,1,320,'["trip hop"]',700000),
 (4,'Ambient Piece','ambient-piece',2,2,1,1,300,'["ambient"]',500000)`).run();

db.prepare('INSERT INTO genres (name,slug) VALUES (?,?)').run('Trip Hop','trip-hop');
db.prepare('INSERT INTO genres (name,slug) VALUES (?,?)').run('Ambient','ambient');
console.log('fixture ready at', process.env.FIELDER_DB);
