#!/usr/bin/env python3
"""Export FIELDER community records and deterministic identity-only music refs.

The source SQLite database is opened read-only. No music titles, artwork,
biographies, tracklists, lyrics, audio or bulk music catalog records are exported.
The resulting SQL includes sensitive account/community fields and must stay private.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib
import re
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
FAVOURITES = {
    "artist": "favorite_artist_id",
    "album": "favorite_album_id",
    "song": "favorite_song_id",
}
INSERT_ORDER = (
    "music_refs", "users", "follows", "sessions", "lists", "ratings",
    "reviews", "comments", "likes", "diary", "watchlist", "list_items", "activity",
)
UPC_RE = re.compile(r"^\d{12,14}$")
MBID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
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


def _community_item_ids(
    source: sqlite3.Connection,
    extracted: dict[str, list[tuple[Any, ...]]],
) -> dict[str, set[int]]:
    """Collect only IDs already referenced by community data or user favourites."""
    needed = {"song": set(), "album": set(), "artist": set()}
    for table in ITEM_TABLES:
        columns = TABLES[table]
        type_index, id_index = columns.index("item_type"), columns.index("item_id")
        for row in extracted[table]:
            item_type, item_id = row[type_index], row[id_index]
            if item_type in needed and item_id is not None:
                needed[item_type].add(int(item_id))

    user_columns = TABLES["users"]
    for kind, column in FAVOURITES.items():
        index = user_columns.index(column)
        for row in extracted["users"]:
            if row[index] is not None:
                needed[kind].add(int(row[index]))
    return needed


def load_community_refs(
    source: sqlite3.Connection,
    needed: dict[str, set[int]],
) -> tuple[dict[str, dict[int, tuple[str, str, str]]], dict[str, int]]:
    """Map community-linked legacy items only, using strong unique identifiers.

    Albums use unique UPCs resolved through the Apple/iTunes lookup endpoint.
    Artists use valid, unique MusicBrainz MBIDs.
    Existing data has no confirmed external song IDs for community-linked songs.
    """
    maps: dict[str, dict[int, tuple[str, str, str]]] = {
        "song": {}, "album": {}, "artist": {},
    }

    # UPCs are accepted only when their format is plausible and the value is
    # unique across the complete legacy album table, not merely the community subset.
    album_rows = source.execute(
        "SELECT id, upc FROM albums WHERE upc IS NOT NULL AND trim(upc) <> ''"
    ).fetchall()
    upc_counts = Counter(str(row[1]) for row in album_rows)
    album_created = {
        int(row[0]): str(row[1] or "")
        for row in source.execute("SELECT id, created_at FROM albums").fetchall()
    }
    for legacy_id, raw_upc in album_rows:
        album_id, upc = int(legacy_id), str(raw_upc).strip()
        if album_id not in needed["album"]:
            continue
        if not UPC_RE.fullmatch(upc) or upc_counts[upc] != 1:
            continue
        ref_key = f"album:itunes_upc:{upc}"
        maps["album"][album_id] = (ref_key, "itunes_upc", upc, album_created.get(album_id, ""))

    # Accept MBIDs from the artist catalog only if UUID-valid and unique across
    # the full artists table. This rejects collisions without trusting title text.
    artist_rows = source.execute(
        "SELECT id, mbid, created_at FROM artists WHERE mbid IS NOT NULL AND trim(mbid) <> ''"
    ).fetchall()
    mbid_counts = Counter(str(row[1]).lower() for row in artist_rows)
    for legacy_id, raw_mbid, created_at in artist_rows:
        artist_id, mbid = int(legacy_id), str(raw_mbid).strip().lower()
        if artist_id not in needed["artist"]:
            continue
        if not MBID_RE.fullmatch(mbid) or mbid_counts[mbid] != 1:
            continue
        ref_key = f"artist:musicbrainz:{mbid}"
        maps["artist"][artist_id] = (
            ref_key, "musicbrainz", mbid, str(created_at or ""),
        )

    # Deliberately do not map songs by title or the currently available Deezer
    # identifiers: none of those IDs overlap the community-linked legacy songs.
    return maps, {
        "community_song_ids": len(needed["song"]),
        "community_album_ids": len(needed["album"]),
        "community_artist_ids": len(needed["artist"]),
    }


def make_insert(
    table: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
    chunk_size: int = 20,
) -> list[str]:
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


def export(
    source_path: pathlib.Path,
    output_path: pathlib.Path,
    report_path: pathlib.Path,
) -> dict[str, Any]:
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
        missing = set(TABLES) | {"albums", "artists"}
        missing -= source_tables
        if missing:
            raise RuntimeError("Source database is missing required tables: " + ", ".join(sorted(missing)))

        extracted: dict[str, list[tuple[Any, ...]]] = {}
        source_hashes: dict[str, str] = {}
        for table, columns in TABLES.items():
            rows = read_rows(source, table, columns)
            extracted[table] = rows
            source_hashes[table] = digest_rows(rows)

        needed = _community_item_ids(source, extracted)
        refs_by_kind, community_id_totals = load_community_refs(source, needed)

        music_ref_rows: list[tuple[Any, ...]] = []
        for kind in ("artist", "album"):
            for legacy_id, (ref_key, provider, external_id, created_at) in sorted(refs_by_kind[kind].items()):
                music_ref_rows.append((
                    ref_key, kind, provider, external_id,
                    created_at or datetime.now(timezone.utc).isoformat(),
                ))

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
                    refs = []
                    for kind, column in FAVOURITES.items():
                        legacy_id = item[column]
                        match = refs_by_kind[kind].get(int(legacy_id)) if legacy_id is not None else None
                        refs.append(match[0] if match else None)
                    new_rows.append(tuple(row) + tuple(refs))
                elif table in ITEM_TABLES:
                    item_type, item_id = item.get("item_type"), item.get("item_id")
                    match = (
                        refs_by_kind.get(str(item_type), {}).get(int(item_id))
                        if item_type in refs_by_kind and item_id is not None
                        else None
                    )
                    new_rows.append(tuple(row) + ((match[0] if match else None),))
                else:
                    new_rows.append(tuple(row))
            transformed[table] = (output_columns, new_rows)

        statements: list[str] = [
            "-- PRIVATE FIELDER COMMUNITY DATA. DO NOT COMMIT THIS FILE.",
            "-- Contains community records plus identifier-only references (artist MBIDs and album UPCs).",
            "-- No music catalog metadata, artwork, lyrics, tracklists or audio is present.",
        ]
        for table in INSERT_ORDER:
            columns, rows = transformed[table]
            statements.extend(make_insert(table, columns, rows))
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text("\n\n".join(statements) + "\n", encoding="utf-8")

        table_counts = {name: len(rows) for name, rows in extracted.items()}
        favourite_totals: dict[str, int] = {}
        favourite_unresolved: dict[str, int] = {}
        unresolved: dict[str, int] = {}
        for kind, column in FAVOURITES.items():
            index = TABLES["users"].index(column)
            favourite_ids = {
                int(row[index]) for row in extracted["users"] if row[index] is not None
            }
            favourite_totals[kind] = sum(row[index] is not None for row in extracted["users"])
            favourite_unresolved[kind] = len(favourite_ids - set(refs_by_kind[kind]))

        for kind in ("song", "album", "artist"):
            unresolved_ids = needed[kind] - set(refs_by_kind[kind])
            unresolved[kind] = len(unresolved_ids)

        ref_counts = {
            "artist_musicbrainz": len(refs_by_kind["artist"]),
            "album_itunes_upc": len(refs_by_kind["album"]),
            "song": len(refs_by_kind["song"]),
        }
        report: dict[str, Any] = {
            "created_at": datetime.now(timezone.utc).isoformat(),
            "source_database": source_path.name,
            "source_bytes": source_path.stat().st_size,
            "source_integrity_check": integrity,
            "community_table_row_counts": table_counts,
            "community_item_id_totals": community_id_totals,
            "music_refs_inserted": len(music_ref_rows),
            "music_ref_counts_by_type_source": ref_counts,
            "music_ref_source_policy": (
                "Only community-linked artist IDs with unique valid MusicBrainz MBIDs "
                "and album IDs with unique 12-14 digit UPCs. No title or fuzzy matching."
            ),
            "user_favorite_reference_counts": {
                "present": favourite_totals,
                "unresolved": favourite_unresolved,
            },
            "unresolved_distinct_legacy_items_by_type": unresolved,
            "source_table_sha256": source_hashes,
            "export_sql_bytes": output_path.stat().st_size,
            "export_sql_sha256": hashlib.sha256(output_path.read_bytes()).hexdigest(),
            "exported_rows_including_music_refs": sum(table_counts.values()) + len(music_ref_rows),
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
        "music_ref_counts_by_type_source": report["music_ref_counts_by_type_source"],
        "unresolved_distinct_legacy_items_by_type": report["unresolved_distinct_legacy_items_by_type"],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())