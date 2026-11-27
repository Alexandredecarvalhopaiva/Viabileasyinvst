"""Migration 202611260001: summaries, snapshots, share links, LGPD, audit, avatar and storage reservations."""

import base64
import hashlib
import secrets

import psycopg
import pytest
import test_database
from test_database import account, call, document, study

database = test_database.database


def token():
    return secrets.token_urlsafe(32)


def saved(database, uid, identifier="lot1", meta=None, **changes):
    data = study(identifier)
    data["lot"].update(changes)
    if meta is not None:
        data["lot"]["meta"] = meta
    result = call(database, uid, "save-study", data)
    assert "study" in result, result
    return result["study"]


def test_ready_reads_a_table_and_share_function_is_anonymous(database):
    with psycopg.connect(database) as conn:
        conn.execute("set local role anon")
        assert conn.execute("select public.viabil_ready()").fetchone()[0] == {
            "status": "ready",
            "schema": "202611270001",
        }
        assert conn.execute("select public.viabil_share(%s)", ("x",)).fetchone()[0]["status"] == 400
        for sql in [
            "select * from viabil_private.study_shares",
            "select * from viabil_private.audit_log",
            "select public.viabil_storage_can_read('x')",
        ]:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(sql)
            conn.rollback()
            conn.execute("set local role anon")


def test_meta_snapshot_is_cleaned_validated_and_does_not_charge(database):
    uid = account(database, approved=True, balance=1)
    meta = {
        "engineVersion": "2026.11",
        "rulesVersion": "jp-2023",
        "savedAt": "2026-11-26T12:00:00Z",
        "thesis": "Comporta 12 apartamentos",
        "unknown": "drop",
        "result": {"residual": -10.5, "vgv": 3000000, "units": 12, "ca": None, "other": 1},
    }
    first = saved(database, uid, meta=meta)
    assert first["lot"]["meta"] == {
        "engineVersion": "2026.11",
        "rulesVersion": "jp-2023",
        "savedAt": "2026-11-26T12:00:00Z",
        "thesis": "Comporta 12 apartamentos",
        "result": {"residual": -10.5, "vgv": 3000000, "units": 12, "ca": None},
    }
    # The snapshot is not part of the analysis identity: no new credit is spent.
    again = call(
        database, uid, "save-study", {**study(), "lot": {**study()["lot"], "meta": {"result": {"vgv": 1}}}}
    )
    assert again["charged"] is False
    for bad in [
        {"result": {"vgv": "1000"}},
        {"engineVersion": 7},
        {"savedAt": "yesterday"},
        [],
        {"thesis": "x" * 301},
        {"result": {"units": 1e16}},
        {"engineVersion": "x" * 41},
    ]:
        data = study()
        data["lot"]["meta"] = bad
        assert call(database, uid, "save-study", data)["status"] == 400, bad
    plain = call(database, uid, "save-study", study())["study"]
    assert "meta" not in plain["lot"]


def test_summary_listing_is_paginated_and_lightweight(database):
    uid = account(database, admin=True)
    for n in range(5):
        saved(
            database, uid, f"lot{n}", meta={"result": {"vgv": n * 1000, "units": n}} if n % 2 == 0 else None
        )
    with psycopg.connect(database) as conn:
        conn.execute(
            "update viabil_private.studies set updated_at=1000+substr(id,4)::int, last_opened_at=null where user_id=%s",
            (uid,),
        )
        conn.execute(
            "update viabil_private.studies set last_opened_at=5000 where user_id=%s and id='lot1'", (uid,)
        )
    first = call(database, uid, "studies-summary", {"limit": 2})
    assert [item["id"] for item in first["studies"]] == ["lot1", "lot4"]
    assert first["hasMore"] is True and first["total"] == 5
    assert first["studies"][1]["kpis"] == {"vgv": 4000, "units": 4}
    assert first["studies"][0]["kpis"] is None
    assert set(first["studies"][0]) == {"id", "name", "area", "updatedAt", "lastOpenedAt", "scenario", "kpis"}
    last = first["studies"][-1]
    cursor = {"a": max(last["updatedAt"], last["lastOpenedAt"] or 0), "u": last["updatedAt"], "i": last["id"]}
    second = call(database, uid, "studies-summary", {"limit": 2, "cursor": cursor})
    assert [item["id"] for item in second["studies"]] == ["lot3", "lot2"]
    last = second["studies"][-1]
    cursor = {"a": last["updatedAt"], "u": last["updatedAt"], "i": last["id"]}
    third = call(database, uid, "studies-summary", {"limit": 2, "cursor": cursor})
    assert [item["id"] for item in third["studies"]] == ["lot0"] and third["hasMore"] is False
    assert call(database, uid, "studies-summary", {"limit": "x"})["status"] == 400
    assert call(database, uid, "studies-summary", {"cursor": {"a": "x"}})["status"] == 400
    stranger = account(database, approved=True)
    assert call(database, stranger, "studies-summary")["studies"] == []


def test_share_links_freeze_snapshot_hash_token_and_count_views(database):
    owner = account(database, admin=True)
    stranger = account(database, approved=True)
    saved(database, owner, name="Lote compartilhado", premises={"broker": {"name": "Costa", "creci": "1"}})
    secret = token()
    created = call(database, owner, "share-create", {"id": "lot1", "token": secret})
    share = created["share"]
    assert share["status"] == "active" and share["views"] == 0
    assert share["expiresAt"] - share["createdAt"] == 30 * 86400000
    with psycopg.connect(database) as conn:
        stored = conn.execute(
            "select token_hash, snapshot from viabil_private.study_shares where id=%s", (share["id"],)
        ).fetchone()
    assert stored[0] == hashlib.sha256(secret.encode()).hexdigest()
    assert secret not in str(stored)
    assert "draft" not in stored[1] and "context" not in stored[1]
    # Later edits do not change the frozen copy.
    saved(database, owner, name="Nome alterado")
    with psycopg.connect(database) as conn:
        conn.execute("set local role anon")
        view = conn.execute("select public.viabil_share(%s)", (secret,)).fetchone()[0]
        again = conn.execute("select public.viabil_share(%s)", (secret,)).fetchone()[0]
        assert conn.execute("select public.viabil_share(%s)", (token(),)).fetchone()[0]["status"] == 404
    assert view["report"]["lot"]["name"] == "Lote compartilhado"
    assert view["report"]["lot"]["premises"]["broker"]["name"] == "Costa"
    assert str(owner) not in str(view)
    assert again["views"] == 2
    assert call(database, owner, "shares", {"id": "lot1"})["shares"][0]["views"] == 2
    assert call(database, stranger, "shares", {"id": "lot1"})["status"] == 404
    assert call(database, stranger, "share-create", {"id": "lot1", "token": token()})["status"] == 404
    assert call(database, stranger, "share-delete", {"id": "lot1", "shareId": share["id"]})["status"] == 404
    assert call(database, owner, "share-create", {"id": "lot1", "token": "weak"})["status"] == 400
    revoked = call(database, owner, "share-delete", {"id": "lot1", "shareId": share["id"]})
    assert revoked["share"]["status"] == "revoked"
    assert call(database, owner, "share-delete", {"id": "lot1", "shareId": share["id"]})["status"] == 404
    with psycopg.connect(database) as conn:
        conn.execute("set local role anon")
        assert conn.execute("select public.viabil_share(%s)", (secret,)).fetchone()[0]["status"] == 404


def test_share_expiry_limit_and_cascade_on_study_delete(database):
    owner = account(database, admin=True)
    saved(database, owner)
    secret = token()
    share = call(database, owner, "share-create", {"id": "lot1", "token": secret})["share"]
    with psycopg.connect(database) as conn:
        conn.execute("update viabil_private.study_shares set expires_at=1 where id=%s", (share["id"],))
        conn.execute("set local role anon")
        assert conn.execute("select public.viabil_share(%s)", (secret,)).fetchone()[0]["status"] == 404
    assert call(database, owner, "shares", {"id": "lot1"})["shares"][0]["status"] == "expired"
    for _ in range(20):
        assert "share" in call(database, owner, "share-create", {"id": "lot1", "token": token()})
    assert call(database, owner, "share-create", {"id": "lot1", "token": token()})["status"] == 409
    assert call(database, owner, "delete-study", {"id": "lot1"})["ok"] is True
    with psycopg.connect(database) as conn:
        remaining = conn.execute(
            "select count(*) from viabil_private.study_shares where user_id=%s", (owner,)
        ).fetchone()[0]
    assert remaining == 0


def test_account_export_and_deletion(database):
    uid = account(database, approved=True, balance=2)
    saved(database, uid)
    assert "document" in call(database, uid, "add-document", document())
    call(database, uid, "share-create", {"id": "lot1", "token": token()})
    exported = call(database, uid, "account-export")
    assert exported["profile"]["id"] == str(uid)
    assert len(exported["studies"]) == 1 and len(exported["documents"]) == 1 and len(exported["shares"]) == 1
    assert exported["creditLedger"][0]["kind"] == "use"
    text = str(exported)
    assert (
        "pdf" not in exported["documents"][0] and "token_hash" not in text and "password" not in text.lower()
    )
    assert call(database, uid, "account-delete", {"confirm": "excluir"})["code"] == "CONFIRMATION_REQUIRED"
    deleted = call(database, uid, "account-delete", {"confirm": "EXCLUIR"})
    assert deleted["ok"] is True and deleted["authUserRemains"] is True
    with psycopg.connect(database) as conn:
        for table in ["profiles", "studies", "documents", "study_shares", "ledger"]:
            column = "id" if table == "profiles" else "user_id"
            count = conn.execute(
                f"select count(*) from viabil_private.{table} where {column}=%s", (uid,)
            ).fetchone()
            assert count[0] == 0, table
        audit = conn.execute(
            "select action from viabil_private.audit_log where actor_id=%s", (uid,)
        ).fetchall()
    assert audit == [("account.delete",)]
    # A later login only recreates an empty pending profile.
    assert call(database, uid, "session")["user"]["accountStatus"] == "pending"
    admin = account(database, admin=True)
    assert call(database, admin, "account-delete", {"confirm": "EXCLUIR"})["code"] == "ADMIN_ACCOUNT"


def test_pending_accounts_can_export_and_delete_but_not_use_tools(database):
    uid = account(database)
    assert call(database, uid, "account-export")["profile"]["accountStatus"] == "pending"
    assert call(database, uid, "share-create", {"id": "lot1", "token": token()})["code"] == "ACCOUNT_PENDING"
    assert call(database, uid, "account-delete", {"confirm": "EXCLUIR"})["ok"] is True


def test_audit_log_is_append_only_and_records_admin_reads(database):
    admin = account(database, admin=True)
    user = account(database, approved=True, balance=1)
    saved(database, user)
    doc = call(database, user, "add-document", document())["document"]
    call(database, admin, "overview")
    assert "pdf" in call(database, admin, "file", {"id": doc["id"]})
    assert "pdf" in call(database, user, "file", {"id": doc["id"]})
    entries = call(database, admin, "audit")["entries"]
    mine = [e for e in entries if e["actorId"] == str(admin)]
    assert {e["action"] for e in mine} == {"admin.overview", "document.download"}
    assert not [e for e in entries if e["actorId"] == str(user)]
    assert call(database, user, "audit")["status"] == 403
    with psycopg.connect(database) as conn:
        for sql in [
            "update viabil_private.audit_log set action='admin.overview'",
            "delete from viabil_private.audit_log",
        ]:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(sql)
            conn.rollback()
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("truncate viabil_private.audit_log")


def test_avatar_leaves_the_session_payload(database):
    uid = account(database, approved=True)
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
    image = "data:image/png;base64," + base64.b64encode(png).decode()
    user = call(database, uid, "photo", {"image": image})["user"]
    assert user["hasAvatar"] is True and user["avatar"].startswith("/api/profile/photo?v=")
    session = call(database, uid, "session")["user"]
    assert "base64" not in str(session)
    assert call(database, uid, "photo-get")["image"] == image
    call(database, uid, "photo", {"image": None})
    assert call(database, uid, "photo-get")["status"] == 404
    assert call(database, uid, "session")["user"]["hasAvatar"] is False


def test_storage_reservations_policies_and_legacy_bytea(database):
    owner = account(database, approved=True, balance=1)
    stranger = account(database, approved=True)
    saved(database, owner)
    legacy = call(database, owner, "add-document", document())["document"]
    assert legacy["storage"] == "database"
    payload = {**document(), "pdf": None, "size": 2048, "sha256": "a" * 64}
    payload.pop("pdf")
    reserved = call(database, owner, "document-reserve", payload)
    doc, path = reserved["document"], reserved["path"]
    assert path == f"{owner}/{doc['id']}.pdf" and doc["status"] == "uploading"
    # Not listed nor downloadable until the Worker confirms the object.
    assert all(d["id"] != doc["id"] for d in call(database, owner, "documents")["documents"])
    assert call(database, owner, "file", {"id": doc["id"]})["status"] == 404

    def policy(uid, function, name):
        with psycopg.connect(database) as conn:
            conn.execute("set local role authenticated")
            conn.execute("select set_config('request.jwt.claim.sub',%s,true)", (str(uid),))
            return conn.execute(f"select public.{function}(%s)", (name,)).fetchone()[0]

    assert policy(owner, "viabil_storage_reserved", path) is True
    assert policy(stranger, "viabil_storage_reserved", path) is False
    assert policy(owner, "viabil_storage_can_read", path) is True
    assert policy(stranger, "viabil_storage_can_read", path) is False
    assert (
        call(database, owner, "document-complete", {"id": doc["id"], "sha256": "b" * 64, "size": "2048"})[
            "status"
        ]
        == 409
    )
    done = call(database, owner, "document-complete", {"id": doc["id"], "sha256": "a" * 64, "size": "2048"})
    assert done["document"]["status"] == "registered" and done["document"]["storage"] == "storage"
    assert policy(owner, "viabil_storage_reserved", path) is False
    assert call(database, owner, "file", {"id": doc["id"]}) == {"storagePath": path, "filename": "test.pdf"}
    assert "pdf" in call(database, owner, "file", {"id": legacy["id"]})
    assert call(database, owner, "document-reserve", {**payload, "size": 1.5})["status"] == 400
    assert call(database, owner, "document-reserve", {**payload, "sha256": "zz"})["status"] == 400
    deleted = call(database, owner, "delete-study", {"id": "lot1"})
    assert deleted["storagePaths"] == [path]
