#!/usr/bin/env python3
"""Local regression test for the community-only SQLite -> D1 export."""
from __future__ import annotations

import argparse
import importlib.util
import pathlib
import sqlite3
import tempfile
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
EXPORTER = ROOT / "scripts" / "cloudflare" / "export-community.py"
SCHEMA = ROOT / "migrations" / "d1" / "0001_community_identity.sql"
DEFAULT_BACKUP = (
    pathlib.Path.home()
    / "Fielder-Migration-Backups"
    / "fielder-pre-cloudflare-20261223-023934.db"
)


def load_exporter():
    spec = importlib.util.spec_from_file_location("fielder_community_exporter", EXPORTER)
    if spec is None or spec.loader is None:
        raise RuntimeError("Could not load community exporter")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--backup",
        type=pathlib.Path,
        default=DEFAULT_BACKUP,
        help="Verified read-only SQLite backup to use as the source",
    )
    args = parser.parse_args()
    backup = args.backup.expanduser().resolve()

    if not SCHEMA.is_file():
        raise FileNotFoundError(SCHEMA)
    if not backup.is_file():
        raise FileNotFoundError(
            f"Verified local backup not found: {backup}. "
            "Pass a known backup path with --backup."
        )

    exporter = load_exporter()
    with tempfile.TemporaryDirectory(prefix="fielder-d1-community-test-") as temp_dir:
        temp = pathlib.Path(temp_dir)
        sql_file = temp / "community-private.sql"
        report_file = temp / "community-report.json"
        report = exporter.export(backup, sql_file, report_file)

        target_path = temp / "target.sqlite"
        target = sqlite3.connect(target_path)
        target.execute("PRAGMA foreign_keys = ON")
        target.executescript(SCHEMA.read_text(encoding="utf-8"))
        target.executescript(sql_file.read_text(encoding="utf-8"))

        integrity = target.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise AssertionError(f"Target integrity_check failed: {integrity}")

        fk_errors = target.execute("PRAGMA foreign_key_check").fetchall()
        if fk_errors:
            raise AssertionError(f"Foreign key check failed: {fk_errors[:10]}")

        source = sqlite3.connect(f"file:{backup}?mode=ro", uri=True)
        source.row_factory = sqlite3.Row
        for table, columns in exporter.TABLES.items():
            expected = exporter.read_rows(source, table, columns)
            query = (
                "SELECT " + ", ".join(exporter.quote_ident(c) for c in columns)
                + " FROM " + exporter.quote_ident(table)
            )
            pk = source.execute(f"PRAGMA table_info({exporter.quote_ident(table)})").fetchall()
            order = [row[1] for row in sorted((r for r in pk if r[5]), key=lambda r: r[5])]
            if order:
                query += " ORDER BY " + ", ".join(exporter.quote_ident(c) for c in order)
            actual = [tuple(row) for row in target.execute(query).fetchall()]
            if actual != expected:
                raise AssertionError(
                    f"Community data mismatch in {table}: expected {len(expected)} rows, got {len(actual)}"
                )

        disallowed = {
            "songs", "albums", "artists", "song_artists", "album_artists",
            "external_ids", "genres", "aliases", "entity_alias", "search_alias",
            "search_fts", "catalog_runs", "import_jobs",
        }
        imported_tables = {
            row[0] for row in target.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        found = imported_tables & disallowed
        if found:
            raise AssertionError(f"Catalog/metadata tables must not be imported: {sorted(found)}")

        invalid_refs = 0
        for table in ("ratings", "reviews", "diary", "watchlist", "list_items", "activity"):
            invalid_refs += target.execute(
                f"SELECT COUNT(*) FROM {exporter.quote_ident(table)} t "
                "WHERE t.item_ref IS NOT NULL AND NOT EXISTS "
                "(SELECT 1 FROM music_refs m WHERE m.ref_key=t.item_ref)"
            ).fetchone()[0]
        for column in ("favorite_artist_ref", "favorite_album_ref", "favorite_song_ref"):
            invalid_refs += target.execute(
                f"SELECT COUNT(*) FROM users u WHERE u.{exporter.quote_ident(column)} IS NOT NULL "
                f"AND NOT EXISTS (SELECT 1 FROM music_refs m WHERE m.ref_key=u.{exporter.quote_ident(column)})"
            ).fetchone()[0]
        if invalid_refs:
            raise AssertionError(f"Found {invalid_refs} dangling provider references")

        music_refs = target.execute(
            "SELECT item_type, source, COUNT(*) FROM music_refs GROUP BY item_type, source"
        ).fetchall()
        allowed_sources = {("artist", "musicbrainz"), ("album", "itunes_upc")}
        if any((kind, source_name) not in allowed_sources for kind, source_name, _ in music_refs):
            raise AssertionError(f"Unexpected metadata identities were exported: {music_refs}")
        actual_ref_counts = {
            (kind, source_name): count for kind, source_name, count in music_refs
        }
        if actual_ref_counts.get(("album", "itunes_upc"), 0) != report["music_ref_counts_by_type_source"]["album_itunes_upc"]:
            raise AssertionError("Album UPC reference count differs from the export report")
        if actual_ref_counts.get(("artist", "musicbrainz"), 0) != report["music_ref_counts_by_type_source"]["artist_musicbrainz"]:
            raise AssertionError("Artist MBID reference count differs from the export report")
        if any(kind == "song" for kind, _ in actual_ref_counts):
            raise AssertionError("Song identity references were not expected in this source snapshot")

        # Verify future external-only rows can use NULL legacy IDs and are unique by item_ref.
        target.execute("SAVEPOINT new_identity_test")
        try:
            target.execute(
                "INSERT INTO music_refs(ref_key,item_type,source,external_id) "
                "VALUES('song:itunes:test-identity','song','itunes','test-identity')"
            )
            user_id = target.execute("SELECT id FROM users ORDER BY id LIMIT 1").fetchone()[0]
            target.execute(
                "INSERT INTO ratings(user_id,item_type,item_id,item_ref,rating) "
                "VALUES(?, 'song', NULL, 'song:itunes:test-identity', 4.5)",
                (user_id,),
            )
            duplicate_rejected = False
            try:
                target.execute(
                    "INSERT INTO ratings(user_id,item_type,item_id,item_ref,rating) "
                    "VALUES(?, 'song', NULL, 'song:itunes:test-identity', 4.0)",
                    (user_id,),
                )
            except sqlite3.IntegrityError:
                duplicate_rejected = True
            if not duplicate_rejected:
                raise AssertionError("Duplicate external rating was not rejected")
        finally:
            target.execute("ROLLBACK TO new_identity_test")
            target.execute("RELEASE new_identity_test")

        print("PASS: schema + community-only export loaded into SQLite")
        print("PASS: all source community rows match exactly")
        print("PASS: foreign_key_check is clean")
        print("PASS: no local music catalog or catalog metadata tables were imported")
        print("PASS: all non-null item_ref values resolve to music_refs")
        print("PASS: only unique MusicBrainz artist IDs and unique album UPC identities were exported")
        print("PASS: future external-only ratings can omit legacy item_id and reject duplicates")
        print(f"Community source rows: {sum(report['community_table_row_counts'].values())}")
        print(f"Deterministic music_refs: {report['music_refs_inserted']}")
        print(f"SQL export bytes: {report['export_sql_bytes']}")
        source.close()
        target.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())