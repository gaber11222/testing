#!/usr/bin/env python3
"""Export only FIELDER community data into a Cloudflare D1-compatible SQL file.

The source SQLite database is opened read-only. Music catalog tables and their
metadata are deliberately excluded. The SQL output contains sensitive account
and community content; keep it outside Git and handle it as private data.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import sqlite3
import sys
from collections import Counter
from datetime import datetime, timezone
from typing import Any

TABLES: dict[str, list[str]] = {
    "users": [
        "id", "username", "email", "password_hash", "display_name", "bio",
        "pronoun", "location", "website", "avatar", "favorite_artist_id",
        "favorite_album_id", "favorite_song_id", "is_admin", "is_private",
        "theme", "created_at", "last_seen",
    ],
    "follows": ["follower_id", "following_id", "created_at"],
    "sessions": ["token", "user_id", "created_at", "expires_at"],
    "lists": [
        "id", "user_id", "title", "slug", "description", "is_private",
        "is_ranked", "tags", "created_at", "updated_at",
    ],
    "ratings": [
        "id", "user_id", "item_type", "item_id", "rating",
        "created_at", "updated_at",
    ],
    "reviews": [
        "id", "user_id", "item_type", "item_id", "rating", "body",
        "contains_spoilers", "is_private", "created_at", "updated_at",
    ],
    "comments": ["id", "user_id", "review_id", "body", "created_at"],
    "likes": ["user_id", "target_type", "target_id", "created_at"],
    "diary": [
        "id", "user_id", "item_type", "item_id", "listened_on", "rating",
        "relisten", "review_id", "note", "is_private", "tags", "created_at",
    ],
    "watchlist": ["user_id", "item_type", "item_id", "created_at"],
    "list_items": ["list_id", "item_type", "item_id", "position", "note"],
    "activity": [
        "id", "user_id", "verb", "item_type", "item_id", "ref_id", "created_at",
    ],
}
ITEM_TABLES = ("ratings", "reviews", "diary", "watchlist", "list_items", "activity")
INSERT_ORDER = (
    "music_refs", "users", "follows", "sessions", "lists", "ratings",
    "reviews", "comments", "likes", "diary", "watchlist", "list_items", "activity",
)


def sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise ValueError("Non-finite numeric value in source data")
        return repr(value)
    if isinstance(value, bytes):
        return "X'" + value.hex() + "'"
    return "'" + str(value).replace("'", "''") + "'"


def quote_ident(value: str) -> str:
    if not value.replace("_", "").isalnum():
        raise ValueError(f"Unsafe SQL identifier: {value!r}")
    return '"' + value + '"'


def digest_rows(rows: list[tuple[Any, ...]]) -> str:
    digest = hashlib.sha256()
    for row in rows:
        digest.update(json.dumps(row, ensure_ascii=False, default=str, separators=(",", ":")).encode("utf-8"))
        digest.update(b"\n")
    return digest.hexdigest()


def read_rows(source: sqlite3.Connection, table: str, columns: list[str]) -> list[tuple[Any, ...]]:
    sql = f"SELECT {', '.join(quote_ident(c) for c in columns)} FROM {quote_ident(table)}"
    pk = source.execute(f"PRAGMA table_info({quote_ident(table)})").fetchall()
    order = [row[1] for row in sorted((r for r in pk if r[5]), key=lambda r: r[5])]
    if order:
        sql += " ORDER BY " + ", ".join(quote_ident(c) for c in order)
    return [tuple(row) for row in source.execute(sql).fetchall()]


def load_unique_artist_refs(source: sqlite3.Connection) -> tuple[dict[int, tuple[str, str]], list[dict[str, Any]]]:
    """Return only unambiguous one-entity/one-MBID artist mappings."""
    rows = source.execute(
        """
        SELECT e.entity_id, e.external_id, MIN(e.created_at) AS created_at,
               COUNT(DISTINCT e.external_id) AS ids_per_entity
        FROM external_ids e
        JOIN artists a ON a.id = e.entity_id
        WHERE e.entity_type = 'artist' AND e.source = 'musicbrainz'
        GROUP BY e.entity_id
        """
    ).fetchall()

    id_counts = Counter(
        row[0] for row in source.execute(
            """
            SELECT external_id, COUNT(DISTINCT entity_id)
            FROM external_ids
            WHERE entity_type = 'artist' AND source = 'musicbrainz'
            GROUP BY external_id
            """
        ).fetchall()
    )

    refs: dict[int, tuple[str, str]] = {}
    ambiguous: list[dict[str, Any]] = []
    for entity_id, external_id, created_at, ids_per_entity in rows:
        if ids_per_entity != 1 or id_counts[external_id] != 1:
            ambiguous.append({"legacy_artist_id": entity_id, "reason": "non_unique_external_mapping"})
            continue
        ref_key = f"artist:musicbrainz:{external_id}"
        refs[int(entity_id)] = (ref_key, str(created_at or datetime.now(timezone.utc).isoformat()))
    return refs, ambiguous


def make_insert(table: str, columns: list[str], rows: list[tuple[Any, ...]], chunk_size: int = 20) -> list[str]:
    if not rows:
        return []
    column_sql = ", ".join(quote_ident(c) for c in columns)
    prefix = f"INSERT INTO {quote_ident(table)} ({column_sql}) VALUES\n"
    statements: list[str] = []
    for start in range(0, len(rows), chunk_size):
        group = rows[start:start + chunk_size]
        values = ",\n".join(
            "(" + ", ".join(sql_literal(v) for v in row) + ")"
            for row in group
        )
        statements.append(prefix + values + ";")
    return statements


def export(source_path: pathlib.Path, output_path: pathlib.Path, report_path: pathlib.Path) -> dict[str, Any]:
    if not source_path.is_file():
        raise FileNotFoundError(f"Source SQLite database not found: {source_path}")

    uri = source_path.resolve().as_uri() + "?mode=ro"
    source = sqlite3.connect(uri, uri=True)
    source.row_factory = sqlite3.Row
    try:
        integrity = source.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise RuntimeError(f"Source database integrity_check failed: {integrity}")

        source_tables = {
            row[0] for row in source.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        missing = set(TABLES) | {"external_ids", "artists"}
        missing -= source_tables
        if missing:
            raise RuntimeError("Source database is missing required tables: " + ", ".join(sorted(missing)))

        artist_refs, ambiguous = load_unique_artist_refs(source)
        music_ref_rows = [
            (ref_key, "artist", "musicbrainz", next(
                row[1] for row in source.execute(
                    "SELECT entity_id, external_id FROM external_ids "
                    "WHERE entity_type='artist' AND source='musicbrainz' AND entity_id=?",
                    (legacy_id,),
                )
            ), created_at)
            for legacy_id, (ref_key, created_at) in sorted(artist_refs.items())
        ]

        extracted: dict[str, list[tuple[Any, ...]]] = {}
        source_hashes: dict[str, str] = {}
        for table, columns in TABLES.items():
            rows = read_rows(source, table, columns)
            extracted[table] = rows
            source_hashes[table] = digest_rows(rows)

        extra_columns: dict[str, list[str]] = {
            "users": ["favorite_artist_ref", "favorite_album_ref", "favorite_song_ref"],
            "ratings": ["item_ref"],
            "reviews": ["item_ref"],
            "diary": ["item_ref"],
            "watchlist": ["item_ref"],
            "list_items": ["item_ref"],
            "activity": ["item_ref"],
        }

        transformed: dict[str, tuple[list[str], list[tuple[Any, ...]]]] = {
            "music_refs": (
                ["ref_key", "item_type", "source", "external_id", "created_at"],
                music_ref_rows,
            )
        }
        for table, rows in extracted.items():
            columns = list(TABLES[table])
            output_columns = columns + extra_columns.get(table, [])
            new_rows: list[tuple[Any, ...]] = []
            for row in rows:
                item = dict(zip(columns, row))
                if table == "users":
                    refs = [
                        artist_refs.get(int(item["favorite_artist_id"]))[0]
                        if item["favorite_artist_id"] is not None and int(item["favorite_artist_id"]) in artist_refs else None,
                        None,
                        None,
                    ]
                    new_rows.append(tuple(row) + tuple(refs))
                elif table in ITEM_TABLES:
                    item_type, item_id = item.get("item_type"), item.get("item_id")
                    ref = None
                    if item_type == "artist" and item_id is not None:
                        match = artist_refs.get(int(item_id))
                        ref = match[0] if match else None
                    new_rows.append(tuple(row) + (ref,))
                else:
                    new_rows.append(tuple(row))
            transformed[table] = (output_columns, new_rows)

        statements: list[str] = [
            "-- PRIVATE FIELDER COMMUNITY DATA. DO NOT COMMIT THIS FILE.",
            "-- No music catalog metadata is present in this export.",
        ]
        for table in INSERT_ORDER:
            columns, rows = transformed[table]
            statements.extend(make_insert(table, columns, rows))
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text("\n\n".join(statements) + "\n", encoding="utf-8")

        unresolved: dict[str, int] = {}
        distinct_items: dict[str, set[int]] = {}
        for table in ITEM_TABLES:
            columns = TABLES[table]
            type_index, id_index = columns.index("item_type"), columns.index("item_id")
            for row in extracted[table]:
                item_type, item_id = row[type_index], row[id_index]
                if item_type in ("song", "album", "artist") and item_id is not None:
                    if item_type == "artist" and int(item_id) in artist_refs:
                        continue
                    distinct_items.setdefault(str(item_type), set()).add(int(item_id))
        favorite_columns = {
            "artist": "favorite_artist_id",
            "album": "favorite_album_id",
            "song": "favorite_song_id",
        }
        favorite_totals: dict[str, int] = {}
        favorite_unresolved: dict[str, int] = {}
        for kind, column in favorite_columns.items():
            values = [row[TABLES["users"].index(column)] for row in extracted["users"]]
            present = [int(value) for value in values if value is not None]
            favorite_totals[kind] = len(present)
            unresolved_values = {
                value for value in present
                if not (kind == "artist" and value in artist_refs)
            }
            favorite_unresolved[kind] = len(unresolved_values)
            distinct_items.setdefault(kind, set()).update(unresolved_values)
        unresolved = {kind: len(ids) for kind, ids in sorted(distinct_items.items())}

        table_counts = {name: len(rows) for name, rows in extracted.items()}
        total_community_rows = sum(table_counts.values()) + len(music_ref_rows)
        report: dict[str, Any] = {
            "created_at": datetime.now(timezone.utc).isoformat(),
            "source_database": source_path.name,
            "source_bytes": source_path.stat().st_size,
            "source_integrity_check": integrity,
            "community_table_row_counts": table_counts,
            "music_refs_inserted": len(music_ref_rows),
            "music_ref_source_policy": "Only uniquely mapped MusicBrainz artist IDs; no title matching.",
            "ambiguous_artist_mappings_excluded": len(ambiguous),
            "user_favorite_reference_counts": {
                "present": favorite_totals,
                "unresolved": favorite_unresolved,
            },
            "unresolved_distinct_legacy_items_by_type": unresolved,
            "source_table_sha256": source_hashes,
            "export_sql_bytes": output_path.stat().st_size,
            "export_sql_sha256": hashlib.sha256(output_path.read_bytes()).hexdigest(),
            "exported_rows_including_music_refs": total_community_rows,
            "excluded_tables": [
                "songs", "albums", "artists", "song_artists", "album_artists",
                "external_ids", "genres", "aliases", "entity_alias", "search_alias",
                "search_fts", "catalog_runs", "import_jobs",
            ],
            "sensitive_export": True,
        }
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return report
    finally:
        source.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, type=pathlib.Path, help="Source SQLite database (opened read-only)")
    parser.add_argument("--out", required=True, type=pathlib.Path, help="Private SQL export path; keep outside Git")
    parser.add_argument("--report", required=True, type=pathlib.Path, help="Non-sensitive JSON migration report")
    args = parser.parse_args()
    try:
        report = export(args.db, args.out, args.report)
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({
        "export_sql": str(args.out),
        "report": str(args.report),
        "export_sql_bytes": report["export_sql_bytes"],
        "export_sql_sha256": report["export_sql_sha256"],
        "community_table_row_counts": report["community_table_row_counts"],
        "music_refs_inserted": report["music_refs_inserted"],
        "unresolved_distinct_legacy_items_by_type": report["unresolved_distinct_legacy_items_by_type"],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())