"""Migration 202611270001: user management, profile permissions and temporary passwords."""

import re
import time
from uuid import uuid4

import psycopg
import pytest
import test_database
from test_database import account, call, document, study

database = test_database.database

ADMIN_OPERATIONS = [
    ("admin-users", {}),
    ("admin-user-create", {"name": "Intrusa", "email": "intrusa@example.test", "role": "super_admin"}),
    ("admin-user-update", {"role": "super_admin"}),
    ("admin-user-reset-password", {}),
    ("admin-user-remove", {}),
    ("admin-user-restore", {}),
    ("admin-changes", {}),
]


def create(database, admin, role="corretor", email=None, name="Pessoa Nova"):
    email = email or f"{uuid4()}@example.test"
    result = call(database, admin, "admin-user-create", {"name": name, "email": email, "role": role})
    assert "user" in result, result
    return result


def change_password(database, uid, password="NovaSenha2026"):
    with psycopg.connect(database) as conn:
        conn.execute(
            "update auth.users set encrypted_password=extensions.crypt(%s, extensions.gen_salt('bf')) where id=%s",
            (password, uid),
        )


def sessions_of(database, uid):
    with psycopg.connect(database) as conn:
        return conn.execute(
            "select (select count(*) from auth.sessions where user_id=%s),"
            " (select count(*) from auth.refresh_tokens where user_id=%s)",
            (uid, str(uid)),
        ).fetchone()


def open_session(database, uid):
    with psycopg.connect(database) as conn:
        session = conn.execute(
            "insert into auth.sessions(user_id) values(%s) returning id", (uid,)
        ).fetchone()[0]
        conn.execute(
            "insert into auth.refresh_tokens(token,user_id,session_id) values('t',%s,%s)", (str(uid), session)
        )


def test_permission_matrix_and_session_payload(database):
    with psycopg.connect(database) as conn:
        matrix = {
            role: conn.execute(
                "select array(select p from unnest(array['study.save','study.share','document.add',"
                "'document.library','admin.users','admin.overview']) p where viabil_private.can(%s,p))",
                (role,),
            ).fetchone()[0]
            for role in ["super_admin", "corretor", "incorporadora", "arquiteto", "consulta", "user"]
        }
    writer = ["study.save", "study.share", "document.add"]
    assert matrix["super_admin"] == writer + ["document.library", "admin.users", "admin.overview"]
    assert matrix["corretor"] == matrix["incorporadora"] == matrix["arquiteto"] == matrix["user"] == writer
    assert matrix["consulta"] == []
    uid = account(database, approved=True, role="arquiteto")
    user = call(database, uid, "session")["user"]
    assert user["role"] == "arquiteto" and user["roleLabel"] == "Arquiteto"
    assert user["permissions"] == writer
    assert user["mustChangePassword"] is False and user["tempPasswordExpiresAt"] is None
    pending = account(database)
    assert call(database, pending, "session")["user"]["permissions"] == []


def test_admin_creates_account_with_bcrypt_temporary_password(database):
    admin = account(database, admin=True)
    email = f"Nova.{uuid4()}@Example.test"
    before = int(time.time() * 1000)
    created = create(database, admin, role="corretor", email=email, name="  Corretora Nova  ")
    secret, user = created["temporaryPassword"], created["user"]
    assert len(secret) >= 16 and re.search("[A-Z]", secret) and re.search("[a-z]", secret)
    assert re.search("[0-9]", secret)
    assert abs(created["expiresAt"] - before - 48 * 3600 * 1000) < 60000
    assert user["email"] == email.lower() and user["name"] == "Corretora Nova"
    assert user["role"] == "corretor" and user["roleLabel"] == "Corretor"
    assert user["accountStatus"] == "approved" and user["mustChangePassword"] is True
    assert user["tempPasswordExpiresAt"] == created["expiresAt"]
    assert user["mfa"] == "off" and user["isSelf"] is False and user["lastSignInAt"] is None
    uid = user["id"]
    with psycopg.connect(database) as conn:
        row = conn.execute(
            "select encrypted_password, extensions.crypt(%s, encrypted_password)=encrypted_password,"
            " aud, role, email_confirmed_at is not null, raw_app_meta_data, confirmation_token, recovery_token"
            " from auth.users where id=%s",
            (secret, uid),
        ).fetchone()
        identity = conn.execute(
            "select provider, provider_id, identity_data->>'email' from auth.identities where user_id=%s",
            (uid,),
        ).fetchall()
        stored = conn.execute(
            "select (select row_to_json(p)::text from viabil_private.profiles p where id=%s),"
            " (select string_agg(details::text||coalesce(target,''),' ') from viabil_private.audit_log)",
            (uid,),
        ).fetchone()
    assert row[0].startswith("$2") and row[0] != secret and row[1] is True
    assert row[2:5] == ("authenticated", "authenticated", True)
    assert row[5] == {"provider": "email", "providers": ["email"]}
    assert row[6:] == ("", "")
    assert identity == [("email", uid, email.lower())]
    # The temporary password is only in the response, never in the profile nor in the audit log.
    assert secret not in stored[0] and secret not in stored[1]
    # Second creation returns a different password.
    assert create(database, admin)["temporaryPassword"] != secret


def test_duplicate_email_and_invalid_fields(database):
    admin = account(database, admin=True)
    email = f"{uuid4()}@example.test"
    create(database, admin, email=email)
    for duplicate in [email, email.upper(), f"{admin}@example.test"]:
        result = call(
            database, admin, "admin-user-create", {"name": "Outra", "email": duplicate, "role": "consulta"}
        )
        assert result["status"] == 409 and result["code"] == "EMAIL_TAKEN", duplicate
    for payload in [
        {"name": "Ok", "email": "sem-arroba", "role": "corretor"},
        {"name": "Ok", "email": f"{uuid4()}@example.test", "role": "root"},
        {"name": "x", "email": f"{uuid4()}@example.test", "role": "corretor"},
        {"email": f"{uuid4()}@example.test", "role": "corretor"},
    ]:
        assert call(database, admin, "admin-user-create", payload)["status"] == 400, payload


def test_only_approved_super_admin_manages_users(database):
    admin = account(database, admin=True)
    target = create(database, admin)["user"]["id"]
    for role in ["user", "corretor", "consulta", "arquiteto", "incorporadora"]:
        ordinary = account(database, approved=True, role=role)
        for operation, payload in ADMIN_OPERATIONS:
            result = call(database, ordinary, operation, {**payload, "id": target})
            assert result["status"] == 403 and result["code"] == "ADMIN_REQUIRED", (role, operation)
    pending = account(database)
    assert call(database, pending, "admin-users")["code"] == "ACCOUNT_PENDING"
    # An unapproved super_admin cannot act either.
    with psycopg.connect(database) as conn:
        conn.execute("update viabil_private.profiles set role='super_admin' where id=%s", (pending,))
    assert call(database, pending, "admin-users")["code"] == "ACCOUNT_PENDING"
    with psycopg.connect(database) as conn:
        assert (
            conn.execute("select count(*) from auth.users where email='intrusa@example.test'").fetchone()[0]
            == 0
        )


def test_must_change_password_blocks_data_until_password_changed(database):
    admin = account(database, admin=True)
    uid = create(database, admin, role="corretor")["user"]["id"]
    session = call(database, uid, "session")["user"]
    assert session["mustChangePassword"] is True and session["tempPasswordExpiresAt"] > 0
    for operation, payload in [
        ("studies", {}),
        ("studies-summary", {}),
        ("save-study", study()),
        ("documents", {}),
        ("profile", {"name": "Outro"}),
        ("account-export", {}),
    ]:
        result = call(database, uid, operation, payload)
        assert result["status"] == 403 and result["code"] == "PASSWORD_CHANGE_REQUIRED", operation
    # Calling the RPC directly without changing the Auth password does not release the account.
    assert call(database, uid, "password-changed")["code"] == "PASSWORD_UNCHANGED"
    change_password(database, uid)
    changed = call(database, uid, "password-changed")
    assert changed["ok"] is True and changed["user"]["mustChangePassword"] is False
    assert changed["user"]["tempPasswordExpiresAt"] is None
    assert call(database, uid, "studies")["studies"] == []
    changes = call(database, admin, "admin-changes", {"limit": 200})["changes"]
    mine = [c for c in changes if c["target"] and c["target"]["id"] == uid]
    assert [c["action"] for c in mine] == ["user.password_changed", "user.create"]
    assert mine[0]["actor"]["id"] == uid and mine[1]["actor"]["id"] == str(admin)
    assert mine[1]["target"]["name"] == "Pessoa Nova" and mine[1]["detail"].startswith("Conta criada")
    assert set(mine[0]) == {"id", "at", "action", "actor", "target", "detail"}


def test_expired_temporary_password_cannot_open_a_session(database):
    admin = account(database, admin=True)
    uid = create(database, admin)["user"]["id"]
    with psycopg.connect(database) as conn:
        conn.execute("update viabil_private.profiles set temp_password_expires_at=1 where id=%s", (uid,))
    result = call(database, uid, "session")
    assert result["status"] == 403 and result["code"] == "TEMP_PASSWORD_EXPIRED"
    assert result["error"] == "Sua senha temporária venceu. Peça uma nova ao administrador."
    assert call(database, uid, "password-changed")["code"] == "TEMP_PASSWORD_EXPIRED"
    # A new temporary password from the administrator unlocks it again.
    renewed = call(database, admin, "admin-user-reset-password", {"id": uid})
    assert renewed["expiresAt"] > int(time.time() * 1000)
    assert call(database, uid, "session")["user"]["mustChangePassword"] is True


def test_reset_password_rotates_hash_and_revokes_sessions(database):
    admin = account(database, admin=True)
    created = create(database, admin)
    uid = created["user"]["id"]
    change_password(database, uid)
    call(database, uid, "password-changed")
    open_session(database, uid)
    assert sessions_of(database, uid) == (1, 1)
    reset = call(database, admin, "admin-user-reset-password", {"id": uid})
    assert set(reset) >= {"temporaryPassword", "expiresAt"}
    assert (
        reset["temporaryPassword"] != created["temporaryPassword"] and len(reset["temporaryPassword"]) >= 16
    )
    assert reset["user"]["mustChangePassword"] is True
    assert sessions_of(database, uid) == (0, 0)
    with psycopg.connect(database) as conn:
        assert conn.execute(
            "select extensions.crypt(%s, encrypted_password)=encrypted_password from auth.users where id=%s",
            (reset["temporaryPassword"], uid),
        ).fetchone()[0]
    assert call(database, uid, "studies")["code"] == "PASSWORD_CHANGE_REQUIRED"
    assert call(database, admin, "admin-user-reset-password", {"id": str(admin)})["code"] == "SELF_ACTION"
    assert call(database, admin, "admin-user-reset-password", {"id": str(uuid4())})["status"] == 404
    assert call(database, admin, "admin-user-reset-password", {"id": "x"})["status"] == 400
    # Legacy account without an e-mail identity (Google only) receives one.
    legacy = account(database, approved=True, google=True)
    call(database, admin, "admin-user-reset-password", {"id": str(legacy)})
    assert call(database, legacy, "session")["user"]["hasPassword"] is True


def test_remove_bans_revokes_and_restore_reactivates(database):
    admin = account(database, admin=True)
    uid = create(database, admin, role="incorporadora")["user"]["id"]
    change_password(database, uid)
    call(database, uid, "password-changed")
    open_session(database, uid)
    removed = call(database, admin, "admin-user-remove", {"id": uid})["user"]
    assert removed["accountStatus"] == "removed"
    assert sessions_of(database, uid) == (0, 0)
    with psycopg.connect(database) as conn:
        assert conn.execute(
            "select banned_until > now() + interval '50 years' from auth.users where id=%s", (uid,)
        ).fetchone()[0]
    for operation in ["session", "studies", "account-export", "password-changed"]:
        result = call(database, uid, operation)
        assert result["code"] == "ACCOUNT_REMOVED", operation
    assert call(database, uid, "session")["error"] == "Seu acesso foi removido. Fale com o administrador."
    assert call(database, admin, "admin-user-remove", {"id": uid})["status"] == 409
    assert call(database, admin, "admin-user-reset-password", {"id": uid})["code"] == "ACCOUNT_REMOVED"
    listed = call(database, admin, "admin-users", {"status": "removed", "q": removed["email"]})["users"]
    assert [u["id"] for u in listed] == [uid]
    restored = call(database, admin, "admin-user-restore", {"id": uid})["user"]
    assert restored["accountStatus"] == "approved"
    assert call(database, admin, "admin-user-restore", {"id": uid})["status"] == 409
    with psycopg.connect(database) as conn:
        assert conn.execute("select banned_until from auth.users where id=%s", (uid,)).fetchone()[0] is None
    assert call(database, uid, "session")["user"]["role"] == "incorporadora"
    actions = [
        c["action"]
        for c in call(database, admin, "admin-changes", {"limit": 200})["changes"]
        if c["target"] and c["target"]["id"] == uid
    ]
    assert actions[:2] == ["user.restore", "user.remove"]


def test_self_actions_and_last_super_admin_are_refused(database):
    admin = account(database, admin=True)
    other = account(database, admin=True)
    for operation, payload in [
        ("admin-user-remove", {}),
        ("admin-user-update", {"role": "consulta"}),
        ("admin-user-restore", {}),
    ]:
        assert call(database, admin, operation, {**payload, "id": str(admin)})["code"] == "SELF_ACTION"
    # Another active super administrator remains, so demoting a peer is allowed.
    demoted = call(database, admin, "admin-user-update", {"id": str(other), "role": "corretor"})["user"]
    assert demoted["role"] == "corretor"
    assert call(database, other, "admin-users")["code"] == "ADMIN_REQUIRED"
    with psycopg.connect(database) as conn:
        conn.execute(
            "update viabil_private.profiles set account_status='rejected'"
            " where role='super_admin' and account_status='approved' and id<>%s",
            (admin,),
        )
        with pytest.raises(psycopg.errors.RaiseException, match="último superadministrador"):
            conn.execute("select viabil_private.ensure_other_admin(%s)", (admin,))
        conn.rollback()
    with psycopg.connect(database) as conn:
        conn.execute("select viabil_private.ensure_other_admin(%s)", (admin,))


def test_update_name_role_and_mfa_are_audited(database):
    admin = account(database, admin=True)
    uid = create(database, admin, role="corretor", name="Nome Antigo")["user"]["id"]
    same = call(database, admin, "admin-user-update", {"id": uid, "name": "Nome Antigo", "role": "corretor"})
    assert same["user"]["name"] == "Nome Antigo"
    updated = call(
        database,
        admin,
        "admin-user-update",
        {"id": uid, "name": "Nome Novo", "role": "consulta", "mfaRequired": True},
    )["user"]
    assert updated["name"] == "Nome Novo" and updated["role"] == "consulta" and updated["mfaRequired"] is True
    assert updated["roleLabel"] == "Consulta"
    for payload in [{"role": "root"}, {"mfaRequired": "yes"}, {"name": ""}, {"email": "novo@example.test"}]:
        result = call(database, admin, "admin-user-update", {"id": uid, **payload})
        if "email" in payload:  # The e-mail never changes after creation.
            assert result["user"]["email"] != "novo@example.test"
        else:
            assert result["status"] == 400, payload
    changes = [
        c
        for c in call(database, admin, "admin-changes", {"limit": 200})["changes"]
        if c["target"] and c["target"]["id"] == uid
    ]
    assert [c["action"] for c in changes] == ["user.update", "user.role", "user.create"]
    assert changes[1]["detail"] == "Perfil alterado de Corretor para Consulta."
    assert "Nome alterado." in changes[0]["detail"] and "obrigatória" in changes[0]["detail"]
    assert changes[0]["actor"] == {"id": str(admin), "name": "Test Person", "email": f"{admin}@example.test"}


def test_listing_filters_and_auth_facts(database):
    admin = account(database, admin=True)
    uid = create(database, admin, role="arquiteto", name="Arquiteta Listada")["user"]["id"]
    with psycopg.connect(database) as conn:
        conn.execute(
            "update auth.users set last_sign_in_at='2026-11-20T10:00:00Z' where id=%s",
            (uid,),
        )
        conn.execute("insert into auth.mfa_factors(user_id,status) values(%s,'verified')", (uid,))
    listing = call(database, admin, "admin-users", {"q": "ARQUITETA LISTADA"})
    assert [u["id"] for u in listing["users"]] == [uid]
    user = listing["users"][0]
    assert user["lastSignInAt"] == 1795168800000 and user["mfa"] == "active"
    assert set(user) == {
        "id",
        "name",
        "email",
        "role",
        "roleLabel",
        "accountStatus",
        "createdAt",
        "lastSignInAt",
        "mfa",
        "mfaRequired",
        "mustChangePassword",
        "tempPasswordExpiresAt",
        "isSelf",
    }
    assert {"id": "consulta", "label": "Consulta"} in listing["roles"]
    assert all(
        u["role"] == "arquiteto" for u in call(database, admin, "admin-users", {"role": "arquiteto"})["users"]
    )
    # The search text is not a LIKE pattern.
    assert call(database, admin, "admin-users", {"q": "%"})["users"] == []
    me = call(database, admin, "admin-users", {"q": str(admin)})["users"]
    assert me[0]["isSelf"] is True
    for payload in [{"role": "root"}, {"status": "gone"}, {"q": "x" * 101}]:
        assert call(database, admin, "admin-users", payload)["status"] == 400
    assert call(database, admin, "admin-changes", {"limit": "x"})["status"] == 400
    assert len(call(database, admin, "admin-changes", {"limit": 1})["changes"]) == 1


def test_consulta_profile_reads_but_cannot_write(database):
    admin = account(database, admin=True)
    reader = account(database, approved=True, role="consulta", balance=5)
    assert call(database, reader, "session")["user"]["permissions"] == []
    for operation, payload in [
        ("save-study", study()),
        ("delete-study", {"id": "lot1"}),
        ("share-create", {"id": "lot1", "token": "a" * 43}),
        ("share-delete", {"id": "lot1", "shareId": str(uuid4())}),
        ("add-document", document()),
        ("document-reserve", {**document(), "size": 2048, "sha256": "a" * 64}),
        ("delete-document", {"id": str(uuid4())}),
    ]:
        result = call(database, reader, operation, payload)
        assert result["status"] == 403 and result["code"] == "PERMISSION_DENIED", operation
        assert "Consulta" in result["error"]
    assert call(database, reader, "usage")["usage"]["balance"] == 5
    assert call(database, reader, "studies")["studies"] == []
    assert "documents" in call(database, reader, "documents")
    # Changing the profile changes the permissions on the next request.
    call(database, admin, "admin-user-update", {"id": str(reader), "role": "corretor"})
    assert "study" in call(database, reader, "save-study", study())


def test_library_documents_require_document_library_permission(database):
    broker = account(database, approved=True, role="corretor")
    assert call(database, broker, "add-document", document("library"))["status"] == 403
