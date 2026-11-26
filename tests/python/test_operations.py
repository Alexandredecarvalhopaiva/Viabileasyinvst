"""Parity of the 2026-11 routes in the local Python backend: summaries, meta, shares and LGPD."""

import base64

from conftest import call, grant, login, study
from fastapi.testclient import TestClient

from backend.db import one
from backend.security import digest


def test_summary_listing_pagination_and_full_format(system, accounts):
    c = system["client"]
    for n in range(3):
        data = study(f"lot-{n}")
        data["lot"]["meta"] = {
            "engineVersion": "1",
            "result": {"vgv": n * 10, "units": n, "other": 1},
            "junk": 1,
        }
        assert call(c, f"/api/studies/lot-{n}", "PUT", data).status_code == 200
    first = c.get("/api/studies?limit=2").json()
    assert first["format"] == "summary" and first["hasMore"] is True and first["total"] == 3
    assert set(first["studies"][0]) == {"id", "name", "area", "updatedAt", "lastOpenedAt", "scenario", "kpis"}
    assert first["studies"][0]["kpis"] == {
        "vgv": first["studies"][0]["kpis"]["vgv"],
        "units": first["studies"][0]["kpis"]["units"],
    }
    second = c.get("/api/studies?limit=2&cursor=" + first["nextCursor"]).json()
    ids = [s["id"] for s in first["studies"] + second["studies"]]
    assert sorted(ids) == ["lot-0", "lot-1", "lot-2"] and second["nextCursor"] is None
    full = c.get("/api/studies?full=1").json()["studies"]
    assert full[0]["scenario"]["floors"] == 6
    assert full[0]["lot"]["meta"] == {
        "engineVersion": "1",
        "result": {
            "vgv": full[0]["lot"]["meta"]["result"]["vgv"],
            "units": full[0]["lot"]["meta"]["result"]["units"],
        },
    }
    assert c.get("/api/studies?limit=x").status_code == 400
    assert c.get("/api/studies?cursor=@@").status_code == 400


def test_meta_is_validated(system, accounts):
    c = system["client"]
    for bad in [
        {"result": {"vgv": "1"}},
        {"engineVersion": 1},
        {"savedAt": "ontem"},
        [],
        {"thesis": "x" * 301},
    ]:
        data = study()
        data["lot"]["meta"] = bad
        assert call(c, "/api/studies/lot-1", "PUT", data).status_code == 400, bad


def test_share_links_are_frozen_hashed_public_and_revocable(system, accounts):
    c = system["client"]
    data = study()
    data["lot"]["premises"] = {"broker": {"name": "Costa Imóveis", "creci": "CRECI-PB 1"}}
    assert call(c, "/api/studies/lot-1", "PUT", data).status_code == 200
    created = call(c, "/api/studies/lot-1/share", "POST", {})
    assert created.status_code == 201
    body = created.json()
    secret = body["token"]
    assert len(base64.urlsafe_b64decode(secret + "=")) == 32
    assert body["url"].endswith("/share.html#t=" + secret)
    with system["app"].state.db.engine.connect() as conn:
        row = one(conn, "SELECT token_hash,snapshot FROM study_shares WHERE id=?", (body["share"]["id"],))
    assert row["token_hash"] == digest(secret) and secret not in row["snapshot"]
    data["lot"]["name"] = "Nome alterado"
    call(c, "/api/studies/lot-1", "PUT", data)
    anonymous = TestClient(system["app"], base_url=str(c.base_url))
    view = anonymous.get("/api/share/" + secret)
    assert view.status_code == 200 and view.headers["x-robots-tag"].startswith("noindex")
    report = view.json()
    assert report["report"]["lot"]["name"] == "Terreno Teste" and report["views"] == 1
    assert "draft" not in report["report"] and accounts["admin"]["email"] not in view.text
    assert anonymous.get("/api/share/" + "A" * 43).status_code == 404
    assert anonymous.get("/api/share/short").status_code == 404
    shares = c.get("/api/studies/lot-1/shares").json()["shares"]
    assert shares[0]["views"] == 1 and shares[0]["status"] == "active"
    login(system, accounts["user"]["email"])
    assert call(c, "/api/studies/lot-1/share", "POST", {}).status_code == 404
    assert call(c, f"/api/studies/lot-1/share/{body['share']['id']}", "DELETE").status_code == 404
    login(system, accounts["admin"]["email"])
    revoked = call(c, f"/api/studies/lot-1/share/{body['share']['id']}", "DELETE")
    assert revoked.json()["share"]["status"] == "revoked"
    assert anonymous.get("/api/share/" + secret).status_code == 404


def test_account_export_and_delete(system, accounts):
    c = system["client"]
    grant(system, accounts["user"])
    login(system, accounts["user"]["email"])
    assert call(c, "/api/studies/lot-1", "PUT", study()).status_code == 200
    exported = c.get("/api/account/export")
    assert exported.status_code == 200 and "attachment" in exported.headers["content-disposition"]
    data = exported.json()
    assert data["profile"]["email"] == accounts["user"]["email"] and len(data["studies"]) == 1
    assert "password" not in exported.text and "hash" not in exported.text
    assert call(c, "/api/account", "DELETE", {"confirm": "sim"}).json()["code"] == "CONFIRMATION_REQUIRED"
    assert call(c, "/api/account", "DELETE", {"confirm": "EXCLUIR"}).json()["ok"] is True
    assert c.get("/api/studies").status_code == 401
    with system["app"].state.db.engine.connect() as conn:
        assert one(conn, "SELECT id FROM users WHERE id=?", (accounts["user"]["id"],)) is None
        assert (
            one(conn, "SELECT COUNT(*) AS count FROM studies WHERE user_id=?", (accounts["user"]["id"],))[
                "count"
            ]
            == 0
        )
    login(system, accounts["admin"]["email"])
    assert call(c, "/api/account", "DELETE", {"confirm": "EXCLUIR"}).json()["code"] == "ADMIN_ACCOUNT"


def test_session_reports_has_avatar(system, accounts):
    user = system["client"].get("/api/auth/session").json()["user"]
    assert user["hasAvatar"] is False and "photo" not in user
