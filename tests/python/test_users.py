"""User management parity with supabase/migrations/202611270001_usuarios.sql (FastAPI backend)."""

import json
import re
import sqlite3

from conftest import ORIGIN, PASSWORD, call, login, study
from fastapi.testclient import TestClient

from backend.config import Settings
from backend.db import all_rows, execute, one
from backend.main import create_app
from backend.security import now


def create(system, role="corretor", email="nova@example.test", name="Pessoa Nova"):
    response = call(
        system["client"], "/api/admin/users", "POST", {"name": name, "email": email, "role": role}
    )
    assert response.status_code == 201, response.text
    return response.json()


def fresh(system):
    return TestClient(system["app"], base_url=ORIGIN)


def test_create_login_and_mandatory_password_change(system, accounts):
    created = create(system)
    secret, user = created["temporaryPassword"], created["user"]
    assert len(secret) >= 16 and re.search("[A-Z]", secret) and re.search("[a-z]", secret)
    assert re.search("[0-9]", secret)
    assert (
        user["role"] == "corretor" and user["roleLabel"] == "Corretor" and user["mustChangePassword"] is True
    )
    assert user["accountStatus"] == "approved" and user["isSelf"] is False and user["mfa"] == "off"
    assert abs(created["expiresAt"] - now() - 48 * 3600 * 1000) < 60000
    with system["app"].state.db.engine.connect() as conn:
        stored = one(conn, "SELECT password_hash FROM users WHERE id=?", (user["id"],))["password_hash"]
        audit = " ".join(row["details"] for row in all_rows(conn, "SELECT details FROM audit_log"))
    assert secret not in stored and secret not in audit
    person = fresh(system)
    session = login(system, "nova@example.test", secret, person)
    assert session.status_code == 200 and session.json()["user"]["mustChangePassword"] is True
    for path in ["/api/studies", "/api/documents", "/api/usage"]:
        blocked = call(person, path)
        assert blocked.status_code == 403 and blocked.json()["code"] == "PASSWORD_CHANGE_REQUIRED", path
    assert call(person, "/api/auth/session").json()["user"]["mustChangePassword"] is True
    for weak in ["curta1", "semnumerosaqui", "1234567890123"]:
        response = call(person, "/api/auth/password", "POST", {"password": weak})
        assert response.json()["code"] == "WEAK_PASSWORD"
    assert call(person, "/api/auth/password", "POST", {"password": secret}).json()["code"] == "SAME_PASSWORD"
    changed = call(person, "/api/auth/password", "POST", {"password": "NovaSenha2026"})
    assert changed.status_code == 200 and changed.json()["user"]["mustChangePassword"] is False
    assert call(person, "/api/studies").status_code == 200
    assert login(system, "nova@example.test", "NovaSenha2026", fresh(system)).status_code == 200
    changes = call(system["client"], "/api/admin/changes?limit=10").json()["changes"]
    actions = [c["action"] for c in changes if c["target"] and c["target"]["id"] == user["id"]]
    assert set(actions) == {"user.create", "user.password_changed"}
    assert set(changes[0]) == {"id", "at", "action", "actor", "target", "detail"}


def test_duplicate_email_and_invalid_role(system, accounts):
    create(system, email="vence@example.test")
    duplicate = call(
        system["client"],
        "/api/admin/users",
        "POST",
        {"name": "Outra", "email": "VENCE@example.test", "role": "consulta"},
    )
    assert duplicate.status_code == 409 and duplicate.json()["code"] == "EMAIL_TAKEN"
    invalid = call(
        system["client"],
        "/api/admin/users",
        "POST",
        {"name": "Ok", "email": "x@example.test", "role": "root"},
    )
    assert invalid.status_code == 400


def test_reset_remove_restore_and_self_rules(system, accounts):
    user = accounts["user"]
    person = fresh(system)
    assert login(system, user["email"], PASSWORD, person).status_code == 200
    reset = call(system["client"], f"/api/admin/users/{user['id']}/reset-password", "POST", {})
    assert reset.status_code == 200 and len(reset.json()["temporaryPassword"]) >= 16
    assert call(person, "/api/studies").status_code == 401  # Sessions were revoked.
    assert login(system, user["email"], PASSWORD, fresh(system)).status_code == 401
    temporary = fresh(system)
    assert login(system, user["email"], reset.json()["temporaryPassword"], temporary).status_code == 200
    with system["app"].state.db.transaction() as conn:
        execute(conn, "UPDATE users SET temp_password_expires_at=1 WHERE id=?", (user["id"],))
    expired = login(system, user["email"], reset.json()["temporaryPassword"], fresh(system))
    assert expired.status_code == 403 and expired.json()["code"] == "TEMP_PASSWORD_EXPIRED"
    session = call(temporary, "/api/auth/session").json()
    assert session["user"] is None and session["authError"]["code"] == "TEMP_PASSWORD_EXPIRED"
    removed = call(system["client"], f"/api/admin/users/{user['id']}/remove", "POST", {})
    assert removed.json()["user"]["accountStatus"] == "removed"
    assert call(system["client"], f"/api/admin/users/{user['id']}/remove", "POST", {}).status_code == 409
    reset_removed = call(system["client"], f"/api/admin/users/{user['id']}/reset-password", "POST", {})
    assert reset_removed.json()["code"] == "ACCOUNT_REMOVED"
    restored = call(system["client"], f"/api/admin/users/{user['id']}/restore", "POST", {})
    assert restored.json()["user"]["accountStatus"] == "approved"
    admin = accounts["admin"]
    for path in ["remove", "reset-password", "restore"]:
        own = call(system["client"], f"/api/admin/users/{admin['id']}/{path}", "POST", {})
        assert own.json()["code"] == "SELF_ACTION", path
    listing = call(system["client"], "/api/admin/users?q=admin").json()
    assert [u["isSelf"] for u in listing["users"]] == [True]
    assert {"id": "consulta", "label": "Consulta"} in listing["roles"]
    assert call(system["client"], "/api/admin/users?status=gone").status_code == 400


def test_removed_account_cannot_log_in(system, accounts):
    other = accounts["other"]
    call(system["client"], f"/api/admin/users/{other['id']}/remove", "POST", {})
    response = login(system, other["email"], PASSWORD, fresh(system))
    assert response.status_code == 403 and response.json()["code"] == "ACCOUNT_REMOVED"
    assert response.json()["error"] == "Seu acesso foi removido. Fale com o administrador."


def test_profiles_permissions_and_admin_only(system, accounts):
    user = accounts["user"]
    person = fresh(system)
    login(system, user["email"], PASSWORD, person)
    for method, path, data in [
        ("GET", "/api/admin/users", None),
        ("POST", "/api/admin/users", {"name": "X Y", "email": "x@example.test", "role": "super_admin"}),
        ("PATCH", f"/api/admin/users/{accounts['other']['id']}", {"role": "super_admin"}),
        ("POST", f"/api/admin/users/{accounts['other']['id']}/remove", {}),
        ("GET", "/api/admin/changes", None),
    ]:
        response = call(person, path, method, data)
        assert response.status_code == 403, path
    updated = call(
        system["client"], f"/api/admin/users/{user['id']}", "PATCH", {"role": "consulta", "mfaRequired": True}
    ).json()["user"]
    assert updated["role"] == "consulta" and updated["mfaRequired"] is True
    session = call(person, "/api/auth/session").json()["user"]
    assert session["permissions"] == [] and session["roleLabel"] == "Consulta"
    denied = call(person, "/api/studies/lot-1", "PUT", study())
    assert denied.status_code == 403 and denied.json()["code"] == "PERMISSION_DENIED"
    assert call(person, "/api/studies").status_code == 200
    details = [c["detail"] for c in call(system["client"], "/api/admin/changes").json()["changes"]]
    assert "Perfil alterado de Usuário para Consulta." in details


def test_legacy_sqlite_checks_are_widened_without_losing_data(tmp_path):
    with sqlite3.connect(tmp_path / "accounts.sqlite") as db:
        db.executescript("""CREATE TABLE users (id VARCHAR NOT NULL, email VARCHAR NOT NULL, name TEXT NOT NULL,
            password_hash TEXT, google_sub VARCHAR, photo BLOB, photo_type TEXT, google_photo TEXT,
            updated_at BIGINT NOT NULL, created_at BIGINT NOT NULL, role VARCHAR DEFAULT 'user' NOT NULL,
            account_status VARCHAR DEFAULT 'pending' NOT NULL, reviewed_at BIGINT, reviewed_by VARCHAR,
            PRIMARY KEY (id), UNIQUE (email), UNIQUE (google_sub),
            FOREIGN KEY(reviewed_by) REFERENCES users (id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
            CHECK (role IN ('user','super_admin')), CHECK (account_status IN ('pending','approved','rejected')));
            CREATE TABLE studies (user_id VARCHAR NOT NULL, id VARCHAR NOT NULL, payload TEXT NOT NULL,
            updated_at BIGINT NOT NULL, last_opened_at BIGINT, PRIMARY KEY (user_id, id),
            FOREIGN KEY(user_id) REFERENCES users (id) ON DELETE CASCADE);""")
        db.execute(
            "INSERT INTO users(id,email,name,updated_at,created_at,role,account_status) VALUES(?,?,?,?,?,?,?)",
            ("legacy", "legacy@example.test", "Pessoa", now(), now(), "user", "approved"),
        )
        db.execute(
            "INSERT INTO studies VALUES(?,?,?,?,?)", ("legacy", "lot-1", json.dumps(study()), now(), None)
        )
    app = create_app(Settings(app_url=ORIGIN, data_dir=tmp_path))
    with TestClient(app, base_url=ORIGIN):
        with app.state.db.transaction() as conn:
            conn.exec_driver_sql(
                "UPDATE users SET role='arquiteto',account_status='removed' WHERE id='legacy'"
            )
            assert conn.exec_driver_sql("SELECT COUNT(*) FROM studies WHERE user_id='legacy'").scalar() == 1
    app.state.db.engine.dispose()
