import json
from uuid import uuid4

from fastapi import APIRouter, Depends, Request
from sqlalchemy.exc import IntegrityError

from .db import all_rows, execute, one
from .security import (
    ROLES,
    TEMPORARY_PASSWORD_MS,
    APIError,
    admin_user,
    audit,
    body,
    email_of,
    field,
    hash_password,
    now,
    operation_key,
    temporary_password,
    usage,
)

router = APIRouter(prefix="/api/admin", tags=["Administração"])


@router.get("/overview")
def overview(request: Request):
    with request.app.state.db.transaction() as conn:
        admin_user(conn, request)
        totals = {
            key: one(conn, sql, params)["count"]
            for key, sql, params in (
                ("users", "SELECT COUNT(*) AS count FROM users", ()),
                ("superAdmins", "SELECT COUNT(*) AS count FROM users WHERE role='super_admin'", ()),
                ("studies", "SELECT COUNT(*) AS count FROM studies", ()),
                ("activeSessions", "SELECT COUNT(*) AS count FROM sessions WHERE expires_at>?", (now(),)),
                ("pendingUsers", "SELECT COUNT(*) AS count FROM users WHERE account_status='pending'", ()),
            )
        }
        pending = all_rows(
            conn,
            "SELECT id,email,name,role,created_at AS \"createdAt\" FROM users WHERE account_status='pending' ORDER BY created_at,id LIMIT 100",
        )
        users = all_rows(
            conn,
            """SELECT u.id,u.email,u.name,u.role,u.account_status AS "accountStatus",u.reviewed_at AS "reviewedAt",
            r.name AS "reviewerName",u.created_at AS "createdAt",
            (SELECT COUNT(*) FROM studies s WHERE s.user_id=u.id) AS "studyCount",COALESCE(w.balance,0) AS "creditBalance",
            (SELECT COUNT(*) FROM credit_ledger l WHERE l.user_id=u.id AND l.kind='use') AS "usedCredits"
            FROM users u LEFT JOIN users r ON r.id=u.reviewed_by LEFT JOIN credit_wallets w ON w.user_id=u.id
            ORDER BY u.created_at DESC,u.id LIMIT 100""",
        )
        recent = all_rows(
            conn,
            """SELECT s.id,s.payload,s.updated_at AS "updatedAt",u.name AS "ownerName",u.email AS "ownerEmail"
            FROM studies s JOIN users u ON u.id=s.user_id ORDER BY s.updated_at DESC,s.user_id,s.id LIMIT 20""",
        )
        for row in recent:
            row["name"] = json.loads(row.pop("payload"))["lot"]["name"]
        return {"totals": totals, "users": users, "pendingUsers": pending, "recentStudies": recent}


@router.post("/users/{identifier}/review")
def review(identifier: str, request: Request, data: dict = Depends(body)):
    decision = data.get("decision")
    if decision not in ("approved", "rejected"):
        raise APIError(400, "Escolha aprovar ou recusar o cadastro.")
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request)
        if identifier == admin["id"]:
            raise APIError(400, "Você não pode validar o próprio cadastro.")
        target = db.lock_user(conn, identifier)
        if not target:
            raise APIError(404, "Cadastro não encontrado.")
        if target["account_status"] != "pending":
            raise APIError(409, "Este cadastro já foi analisado. Atualize a lista.")
        execute(
            conn,
            "UPDATE users SET account_status=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=?",
            (decision, admin["id"], now(), now(), identifier),
        )
        execute(conn, "DELETE FROM sessions WHERE user_id=?", (identifier,))
        return {
            "user": one(
                conn,
                'SELECT id,name,email,role,account_status AS "accountStatus",reviewed_at AS "reviewedAt",reviewed_by AS "reviewedBy" FROM users WHERE id=?',
                (identifier,),
            )
        }


@router.post("/users/{identifier}/credits")
def grant(identifier: str, request: Request, data: dict = Depends(body)):
    amount = data.get("amount")
    key = operation_key(data.get("requestKey"))
    note = field(data.get("note", ""), 250, "identificação da liberação")
    if not isinstance(amount, int) or isinstance(amount, bool) or not 1 <= amount <= 1000:
        raise APIError(400, "Informe de 1 a 1.000 créditos.")
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request)
        user = db.lock_user(conn, identifier)
        if not user:
            raise APIError(404, "Conta não encontrada.")
        if user["account_status"] != "approved":
            raise APIError(403, "A conta precisa estar aprovada para utilizar créditos.")
        if user["role"] == "super_admin":
            raise APIError(400, "O superadministrador já possui uso sem limite.")
        previous = one(
            conn,
            "SELECT delta FROM credit_ledger WHERE user_id=? AND kind='grant' AND operation_key=?",
            (identifier, key),
        )
        if previous:
            if previous["delta"] != amount:
                raise APIError(409, "Esta operação já foi utilizada para outra quantidade de créditos.")
            return {"usage": {**usage(conn, user), "duplicate": True}}
        if usage(conn, user)["balance"] + amount > 1_000_000:
            raise APIError(409, "O saldo máximo desta conta foi atingido.")
        row = one(
            conn,
            """INSERT INTO credit_wallets(user_id,balance) VALUES(?,?)
            ON CONFLICT(user_id) DO UPDATE SET balance=credit_wallets.balance+excluded.balance RETURNING balance""",
            (identifier, amount),
        )
        execute(
            conn,
            """INSERT INTO credit_ledger(id,user_id,actor_id,kind,operation_key,delta,balance_after,note,created_at)
            VALUES(?,?,?,'grant',?,?,?,?,?)""",
            (str(uuid4()), identifier, admin["id"], key, amount, row["balance"], note, now()),
        )
        return {"usage": {**usage(conn, user), "duplicate": False}}


def assign_role(db, email, role):
    """Local operator only; never exposed as an HTTP endpoint."""
    if role not in ROLES:
        raise ValueError("Perfil inválido. Use " + ", ".join(ROLES) + ".")
    with db.transaction() as conn:
        if not db.sqlite:
            execute(conn, "SELECT pg_advisory_xact_lock(846142020)")
        user = one(conn, "SELECT * FROM users WHERE email=?", (email.strip().lower(),))
        if not user:
            raise ValueError("Conta não encontrada. Cadastre o acesso antes de atribuir um perfil.")
        execute(conn, "UPDATE users SET role=?,updated_at=? WHERE id=?", (role, now(), user["id"]))
        if role == "super_admin" and not one(
            conn, "SELECT id FROM users WHERE role='super_admin' AND account_status='approved' LIMIT 1"
        ):
            execute(
                conn,
                "UPDATE users SET account_status='approved',reviewed_at=?,reviewed_by=id WHERE id=? AND account_status='pending'",
                (now(), user["id"]),
            )
        return one(
            conn,
            'SELECT id,email,name,role,account_status AS "accountStatus" FROM users WHERE id=?',
            (user["id"],),
        )


# ---------------------------------------------------------------- user management (docs/usuarios-permissoes.md)
# Parity with the Supabase operations admin-users, admin-user-* and admin-changes. Local accounts have no
# MFA factors nor a last sign-in record, so "mfa" is always "off" and "lastSignInAt" is null here.
STATUSES = ("pending", "approved", "rejected", "removed")
CHANGE_DETAILS = {
    "user.reset_password": "Senha temporária gerada; sessões encerradas.",
    "user.remove": "Acesso removido; sessões encerradas.",
    "user.restore": "Acesso reativado.",
    "user.password_changed": "Senha alterada pela própria pessoa.",
    "admin.overview": "Consulta ao painel de administração.",
    "account.delete": "Exclusão dos próprios dados (LGPD).",
}


def admin_user_json(user, actor_id):
    return {
        "id": user["id"],
        "name": user["name"].strip(),
        "email": user["email"],
        "role": user["role"],
        "roleLabel": ROLES.get(user["role"], user["role"]),
        "accountStatus": user["account_status"],
        "createdAt": user["created_at"],
        "lastSignInAt": None,
        "mfa": "off",
        "mfaRequired": bool(user.get("mfa_required")),
        "mustChangePassword": bool(user.get("must_change_password")),
        "tempPasswordExpiresAt": user.get("temp_password_expires_at"),
        "isSelf": user["id"] == actor_id,
    }


def role_of(value):
    if value not in ROLES:
        raise APIError(400, "Escolha um perfil válido.")
    return value


def ensure_other_admin(conn, target):
    if target["role"] == "super_admin" and target["account_status"] == "approved":
        if not one(
            conn,
            "SELECT id FROM users WHERE id<>? AND role='super_admin' AND account_status='approved' LIMIT 1",
            (target["id"],),
        ):
            raise APIError(
                409, "Não é possível remover o último superadministrador ativo.", "LAST_SUPER_ADMIN"
            )


def managed_target(db, conn, admin, identifier):
    if identifier == admin["id"]:
        raise APIError(400, "Você não pode alterar a própria conta por aqui.", "SELF_ACTION")
    target = db.lock_user(conn, identifier)
    if not target:
        raise APIError(404, "Conta não encontrada.")
    return target


def snapshot(user):
    return {"name": user["name"].strip(), "email": user["email"]}


@router.get("/users")
def list_users(request: Request, q: str = "", role: str = "", status: str = ""):
    search = q.strip().lower()
    if len(search) > 100:
        raise APIError(400, "Busca muito longa.")
    if role and role not in ROLES:
        raise APIError(400, "Perfil inválido.")
    if status and status not in STATUSES:
        raise APIError(400, "Situação inválida.")
    with request.app.state.db.engine.connect() as conn:
        admin = admin_user(conn, request, permission="admin.users")
        rows = all_rows(conn, "SELECT * FROM users ORDER BY created_at DESC,id LIMIT 2000")
        users = [
            admin_user_json(row, admin["id"])
            for row in rows
            if (not search or search in row["name"].lower() or search in row["email"].lower())
            and (not role or row["role"] == role)
            and (not status or row["account_status"] == status)
        ][:500]
        return {"users": users, "roles": [{"id": key, "label": label} for key, label in ROLES.items()]}


@router.post("/users", status_code=201)
def create_user(request: Request, data: dict = Depends(body)):
    name = field(data.get("name"), 100, "nome", 2)
    email = email_of(data.get("email"))
    role = role_of(data.get("role"))
    secret = temporary_password()
    encoded = hash_password(secret)
    expires = now() + TEMPORARY_PASSWORD_MS
    identifier = str(uuid4())
    db = request.app.state.db
    try:
        with db.transaction() as conn:
            admin = admin_user(conn, request, permission="admin.users")
            if one(conn, "SELECT id FROM users WHERE email=?", (email,)):
                raise APIError(409, "Já existe uma conta com este e-mail.", "EMAIL_TAKEN")
            execute(
                conn,
                """INSERT INTO users(id,email,name,password_hash,updated_at,created_at,role,account_status,
                reviewed_at,reviewed_by,must_change_password,temp_password_expires_at)
                VALUES(?,?,?,?,?,?,?,'approved',?,?,1,?)""",
                (identifier, email, name, encoded, now(), now(), role, now(), admin["id"], expires),
            )
            audit(conn, admin["id"], "user.create", identifier, {"name": name, "email": email, "role": role})
            user = one(conn, "SELECT * FROM users WHERE id=?", (identifier,))
            return {
                "user": admin_user_json(user, admin["id"]),
                "temporaryPassword": secret,
                "expiresAt": expires,
            }
    except IntegrityError:
        raise APIError(409, "Já existe uma conta com este e-mail.", "EMAIL_TAKEN") from None


@router.patch("/users/{identifier}")
def update_user(identifier: str, request: Request, data: dict = Depends(body)):
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request, lock=True, permission="admin.users")
        target = managed_target(db, conn, admin, identifier)
        fields, changes = [], {}
        if "name" in data:
            name = field(data.get("name"), 100, "nome", 2)
            if name != target["name"].strip():
                fields.append("name")
                changes["name"] = name
        if "role" in data:
            role = role_of(data.get("role"))
            if role != target["role"]:
                if target["role"] == "super_admin":
                    ensure_other_admin(conn, target)
                changes["role"] = role
        if "mfaRequired" in data:
            if not isinstance(data["mfaRequired"], bool):
                raise APIError(400, "Confira os campos enviados.")
            if data["mfaRequired"] != bool(target.get("mfa_required")):
                fields.append("mfaRequired")
                changes["mfa_required"] = int(data["mfaRequired"])
        if changes:
            assignments = ",".join(f"{column}=?" for column in changes)
            execute(
                conn,
                f"UPDATE users SET {assignments},updated_at=? WHERE id=?",
                (*changes.values(), now(), identifier),
            )
        user = one(conn, "SELECT * FROM users WHERE id=?", (identifier,))
        if "role" in changes:
            audit(
                conn,
                admin["id"],
                "user.role",
                identifier,
                {"from": target["role"], "to": changes["role"], **snapshot(user)},
            )
        if fields:
            audit(
                conn,
                admin["id"],
                "user.update",
                identifier,
                {"fields": fields, "mfaRequired": bool(user["mfa_required"]), **snapshot(user)},
            )
        return {"user": admin_user_json(user, admin["id"])}


@router.post("/users/{identifier}/reset-password")
def reset_user_password(identifier: str, request: Request, data: dict = Depends(body)):
    secret = temporary_password()
    encoded = hash_password(secret)
    expires = now() + TEMPORARY_PASSWORD_MS
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request, lock=True, permission="admin.users")
        target = managed_target(db, conn, admin, identifier)
        if target["account_status"] == "removed":
            raise APIError(409, "Reative o acesso antes de gerar uma nova senha.", "ACCOUNT_REMOVED")
        execute(
            conn,
            """UPDATE users SET password_hash=?,must_change_password=1,temp_password_expires_at=?,updated_at=?
            WHERE id=?""",
            (encoded, expires, now(), identifier),
        )
        for name in ("sessions", "resets", "oauth"):
            execute(conn, f"DELETE FROM {name} WHERE user_id=?", (identifier,))
        audit(conn, admin["id"], "user.reset_password", identifier, snapshot(target))
        user = one(conn, "SELECT * FROM users WHERE id=?", (identifier,))
        return {"temporaryPassword": secret, "expiresAt": expires, "user": admin_user_json(user, admin["id"])}


@router.post("/users/{identifier}/remove")
def remove_user(identifier: str, request: Request, data: dict = Depends(body)):
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request, lock=True, permission="admin.users")
        target = managed_target(db, conn, admin, identifier)
        if target["account_status"] == "removed":
            raise APIError(409, "Este acesso já foi removido.")
        ensure_other_admin(conn, target)
        execute(
            conn, "UPDATE users SET account_status='removed',updated_at=? WHERE id=?", (now(), identifier)
        )
        for name in ("sessions", "resets", "oauth"):
            execute(conn, f"DELETE FROM {name} WHERE user_id=?", (identifier,))
        audit(
            conn,
            admin["id"],
            "user.remove",
            identifier,
            {"previousStatus": target["account_status"], **snapshot(target)},
        )
        return {
            "user": admin_user_json(one(conn, "SELECT * FROM users WHERE id=?", (identifier,)), admin["id"])
        }


@router.post("/users/{identifier}/restore")
def restore_user(identifier: str, request: Request, data: dict = Depends(body)):
    db = request.app.state.db
    with db.transaction() as conn:
        admin = admin_user(conn, request, lock=True, permission="admin.users")
        target = managed_target(db, conn, admin, identifier)
        if target["account_status"] != "removed":
            raise APIError(409, "Esta conta não está removida.")
        execute(
            conn,
            "UPDATE users SET account_status='approved',reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=?",
            (admin["id"], now(), now(), identifier),
        )
        audit(conn, admin["id"], "user.restore", identifier, snapshot(target))
        return {
            "user": admin_user_json(one(conn, "SELECT * FROM users WHERE id=?", (identifier,)), admin["id"])
        }


def change_detail(action, details):
    if action == "user.create":
        return f"Conta criada com o perfil {ROLES.get(details.get('role'), details.get('role'))}; senha temporária gerada."
    if action == "user.role":
        return (
            f"Perfil alterado de {ROLES.get(details.get('from'), details.get('from'))} "
            f"para {ROLES.get(details.get('to'), details.get('to'))}."
        )
    if action == "user.update":
        parts = []
        if "name" in details.get("fields", []):
            parts.append("Nome alterado.")
        if "mfaRequired" in details.get("fields", []):
            parts.append(
                "Verificação em duas etapas passou a ser obrigatória."
                if details.get("mfaRequired")
                else "Verificação em duas etapas deixou de ser obrigatória."
            )
        return " ".join(parts) or None
    return CHANGE_DETAILS.get(action)


@router.get("/changes")
def list_changes(request: Request, limit: str = "50"):
    if not limit.isdigit() or len(limit) > 3:
        raise APIError(400, "Limite inválido.")
    amount = min(max(int(limit), 1), 200)
    with request.app.state.db.engine.connect() as conn:
        admin_user(conn, request, permission="admin.users")
        rows = all_rows(
            conn,
            """SELECT a.*,actor.name AS actor_name,actor.email AS actor_email,
            person.name AS target_name,person.email AS target_email
            FROM audit_log a LEFT JOIN users actor ON actor.id=a.actor_id LEFT JOIN users person ON person.id=a.target
            ORDER BY a.created_at DESC,a.id DESC LIMIT ?""",
            (amount,),
        )
    changes = []
    for row in rows:
        details = json.loads(row["details"] or "{}")
        is_user = row["action"].startswith("user.") or row["action"] == "account.delete"
        changes.append(
            {
                "id": row["id"],
                "at": row["created_at"],
                "action": row["action"],
                "actor": {
                    "id": row["actor_id"],
                    "name": (row["actor_name"] or "").strip() or None,
                    "email": row["actor_email"],
                },
                "target": {
                    "id": row["target"],
                    "name": (row["target_name"] or "").strip() or details.get("name"),
                    "email": row["target_email"] or details.get("email"),
                }
                if is_user
                else None,
                "detail": change_detail(row["action"], details),
            }
        )
    return {"changes": changes}
