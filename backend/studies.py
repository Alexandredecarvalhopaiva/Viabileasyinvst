import base64
import binascii
import json
import math
import re
from uuid import uuid4

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse

from .db import all_rows, execute, one
from .security import APIError, active_user, body, compact, digest, finite, now, require, token, usage

router = APIRouter(prefix="/api", tags=["Estudos e usos"])
RESULT_KEYS = ("residual", "residualPV", "vgv", "units", "computable", "ca", "height")
SHARE_TTL = 30 * 86_400_000
SAVED_AT = re.compile(r"\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{1,30}")


def clean_meta(meta):
    """Mirror of viabil_private.clean_meta: keep known keys, reject wrong types or sizes."""
    if meta is None:
        return None

    def invalid():
        raise APIError(400, "Resumo do resultado inválido.")

    if not isinstance(meta, dict) or len(compact(meta)) > 4000:
        invalid()
    cleaned = {}
    for key in ("engineVersion", "rulesVersion"):
        if meta.get(key) is not None:
            if not isinstance(meta[key], str) or not 1 <= len(meta[key]) <= 40:
                invalid()
            cleaned[key] = meta[key]
    saved_at = meta.get("savedAt")
    if saved_at is not None:
        number = finite(saved_at) and 0 <= saved_at <= 1e14
        if not (number or (isinstance(saved_at, str) and SAVED_AT.fullmatch(saved_at))):
            invalid()
        cleaned["savedAt"] = saved_at
    if meta.get("thesis") is not None:
        if not isinstance(meta["thesis"], str) or len(meta["thesis"]) > 300:
            invalid()
        cleaned["thesis"] = meta["thesis"]
    result = meta.get("result")
    if result is not None:
        if not isinstance(result, dict):
            invalid()
        cleaned["result"] = {}
        for key in RESULT_KEYS:
            if key not in result:
                continue
            value = result[key]
            if value is not None and (not finite(value) or abs(value) > 1e15):
                invalid()
            cleaned["result"][key] = value
    return cleaned


def study_id(value):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value):
        raise APIError(400, "Identificação do estudo inválida.")
    return value


def study_of(identifier, data):
    study_id(identifier)
    lot, scenario = data.get("lot"), data.get("scenario")
    if not isinstance(lot, dict) or lot.get("id") != identifier:
        raise APIError(400, "Identificação do estudo inválida.")
    if (
        not isinstance(lot.get("name"), str)
        or not lot["name"].strip()
        or len(lot["name"]) > 120
        or not finite(lot.get("area"))
        or not 0 < lot["area"] <= 1e6
    ):
        raise APIError(400, "Terreno inválido.")
    if not all(finite(lot.get(key)) and 0 < lot[key] <= 20_000 for key in ("width", "depth")):
        raise APIError(400, "Dimensões inválidas.")
    geometry = lot.get("geometry")
    if geometry is not None:
        vertices = geometry.get("vertices") if isinstance(geometry, dict) else None
        if (
            not isinstance(vertices, list)
            or not 3 <= len(vertices) <= 120
            or not all(isinstance(p, list) and len(p) == 2 and all(finite(v) for v in p) for p in vertices)
        ):
            raise APIError(400, "Geometria inválida.")
        for key in ("geographic", "metricCoordinates"):
            points = geometry.get(key)
            if points is not None and (
                not isinstance(points, list)
                or not 3 <= len(points) <= 121
                or not all(isinstance(p, list) and len(p) == 2 and all(finite(v) for v in p) for p in points)
            ):
                raise APIError(400, "Coordenadas da geometria inválidas.")
        if geometry.get("crs") is not None and not isinstance(geometry["crs"], str):
            raise APIError(400, "Referencial da geometria inválido.")
    for key in ("lat", "lng"):
        if lot.get(key) is not None and (
            not finite(lot[key]) or abs(lot[key]) > (90 if key == "lat" else 180)
        ):
            raise APIError(400, "Localização inválida.")
    if "meta" in lot:
        lot = {**lot}
        meta = clean_meta(lot.pop("meta"))
        if meta is not None:
            lot["meta"] = meta
    if not isinstance(scenario, dict):
        raise APIError(400, "Cenário inválido.")
    cleaned = {}
    for key in ("floors", "to", "efficiency", "unitArea", "price", "cost", "landPrice", "indirect", "profit"):
        value = scenario.get(key)
        if not finite(value) or not 0 <= value <= 1e12:
            raise APIError(400, "Cenário inválido.")
        cleaned[key] = value
    if (
        cleaned["floors"] % 1
        or not 1 <= cleaned["floors"] <= 80
        or cleaned["unitArea"] <= 0
        or not 0 < cleaned["efficiency"] <= 100
        or cleaned["to"] > 100
    ):
        raise APIError(400, "Cenário inválido.")
    if scenario.get("use") not in ("H1", "H3", "Comercial", "Flats", "Misto"):
        raise APIError(400, "Produto inválido.")
    cleaned["use"] = scenario["use"]
    payload = {
        "lot": lot,
        "scenario": cleaned,
        **{key: data.get(key) for key in ("polygon", "draft", "context")},
    }
    encoded = compact(payload)
    if len(encoded.encode()) > 150_000:
        raise APIError(413, "Este estudo excede o tamanho permitido.")
    return payload


def analysis_identity(lot):
    def rounded(value, precision=7):
        if not finite(value):
            return None
        number = math.floor(value * 10**precision + 0.5) / 10**precision
        return int(number) if number.is_integer() else number

    g = lot.get("geometry")
    coordinates = None
    if g is not None:
        coordinates = next(
            (g[key] for key in ("geographic", "metricCoordinates", "vertices") if g.get(key) is not None),
            None,
        )
    return compact(
        {
            "area": rounded(lot.get("area"), 2),
            "width": None if g is not None else rounded(lot.get("width"), 3),
            "depth": None if g is not None else rounded(lot.get("depth"), 3),
            "lat": rounded(lot.get("lat")),
            "lng": rounded(lot.get("lng")),
            "coordinates": [
                [rounded(v, 7 if g.get("geographic") is not None else 4) for v in p] for p in coordinates
            ]
            if coordinates is not None
            else None,
            "crs": ("EPSG:4326" if g.get("geographic") is not None else g.get("crs") or "local")
            if g is not None
            else None,
        }
    )


def serialize_study(row):
    return {
        **json.loads(row["payload"]),
        "updatedAt": row["updated_at"],
        "lastOpenedAt": row["last_opened_at"],
    }


@router.get("/usage")
def get_usage(request: Request):
    with request.app.state.db.engine.connect() as conn:
        return {"usage": usage(conn, active_user(conn, request))}


def summarize(study):
    lot = study.get("lot") or {}
    result = (lot.get("meta") or {}).get("result")
    return {
        "id": lot.get("id"),
        "name": lot.get("name", ""),
        "area": lot.get("area"),
        "updatedAt": study.get("updatedAt"),
        "lastOpenedAt": study.get("lastOpenedAt"),
        "scenario": {"use": (study.get("scenario") or {}).get("use")},
        "kpis": {key: result[key] for key in RESULT_KEYS if key in result}
        if isinstance(result, dict)
        else None,
    }


def activity(item):
    return max(item["updatedAt"] or 0, item["lastOpenedAt"] or 0)


def encode_cursor(item):
    raw = compact([activity(item), item["updatedAt"] or 0, item["id"]]).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(value):
    if not value:
        return None
    try:
        if len(value) > 300 or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
            raise ValueError
        a, u, i = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
        if not all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in (a, u)):
            raise ValueError
        study_id(i)
        return a, u, i
    except (ValueError, TypeError, binascii.Error, APIError):
        raise APIError(400, "Página inválida. Recarregue a lista de estudos.") from None


def after(item, position):
    a, u, i = position
    updated = item["updatedAt"] or 0
    return activity(item) < a or (activity(item) == a and (updated < u or (updated == u and item["id"] > i)))


@router.get("/studies")
def list_studies(request: Request, limit: str = "50", cursor: str = "", full: str = ""):
    with request.app.state.db.engine.connect() as conn:
        user = active_user(conn, request)
        rows = all_rows(
            conn,
            """SELECT payload,updated_at,last_opened_at FROM studies WHERE user_id=?
            ORDER BY CASE WHEN updated_at>COALESCE(last_opened_at,0) THEN updated_at ELSE COALESCE(last_opened_at,0) END DESC,updated_at DESC,id ASC""",
            (user["id"],),
        )
    if full == "1":
        return {"studies": [serialize_study(row) for row in rows]}
    if not re.fullmatch(r"\d{1,3}", limit):
        raise APIError(400, "Limite inválido.")
    size, position = min(max(int(limit), 1), 100), decode_cursor(cursor)
    items = [summarize(serialize_study(row)) for row in rows]
    if position:
        items = [item for item in items if after(item, position)]
    page, more = items[:size], len(items) > size
    return {
        "studies": page,
        "hasMore": more,
        "nextCursor": encode_cursor(page[-1]) if more and page else None,
        "total": len(rows),
        "format": "summary",
    }


@router.get("/studies/{identifier}")
def get_study(identifier: str, request: Request):
    study_id(identifier)
    with request.app.state.db.engine.connect() as conn:
        user = active_user(conn, request)
        row = one(conn, "SELECT * FROM studies WHERE user_id=? AND id=?", (user["id"], identifier))
        if not row:
            raise APIError(404, "Estudo não encontrado na sua conta.")
        return {"study": serialize_study(row)}


@router.post("/studies/{identifier}/open")
def open_study(identifier: str, request: Request, data: dict = Depends(body)):
    study_id(identifier)
    with request.app.state.db.transaction() as conn:
        user = active_user(conn, request, lock=True)
        row = one(
            conn,
            "UPDATE studies SET last_opened_at=? WHERE user_id=? AND id=? RETURNING updated_at,last_opened_at",
            (now(), user["id"], identifier),
        )
        if not row:
            raise APIError(404, "Estudo não encontrado na sua conta.")
        return {"updatedAt": row["updated_at"], "lastOpenedAt": row["last_opened_at"]}


@router.put("/studies/{identifier}")
def save_study(identifier: str, request: Request, data: dict = Depends(body)):
    payload = study_of(identifier, data)
    identity = analysis_identity(payload["lot"])
    key = "study:" + identifier + ":" + digest(identity)
    db = request.app.state.db
    with db.transaction() as conn:
        # Lock the owner for the full save/debit transaction, including on PostgreSQL.
        user = active_user(conn, request, lock=True)
        require(user, "study.save")
        existing = one(
            conn,
            "SELECT payload,last_opened_at FROM studies WHERE user_id=? AND id=?",
            (user["id"], identifier),
        )
        unchanged = existing and analysis_identity(json.loads(existing["payload"])["lot"]) == identity
        charged = False
        if user["role"] != "super_admin" and not unchanged:
            previous = one(
                conn,
                "SELECT id FROM credit_ledger WHERE user_id=? AND kind='use' AND operation_key=?",
                (user["id"], key),
            )
            if not previous:
                wallet = one(
                    conn,
                    "UPDATE credit_wallets SET balance=balance-1 WHERE user_id=? AND balance>0 RETURNING balance",
                    (user["id"],),
                )
                if not wallet:
                    raise APIError(
                        409,
                        "Seus usos acabaram. Solicite uma nova liberação para iniciar outra análise.",
                        "NO_CREDITS",
                    )
                execute(
                    conn,
                    """INSERT INTO credit_ledger(id,user_id,actor_id,kind,operation_key,delta,balance_after,note,created_at)
                    VALUES(?,?,?,'use',?,-1,?,?,?)""",
                    (str(uuid4()), user["id"], user["id"], key, wallet["balance"], "Orçamento gerado", now()),
                )
                charged = True
        if (
            not existing
            and one(conn, "SELECT COUNT(*) AS count FROM studies WHERE user_id=?", (user["id"],))["count"]
            >= 500
        ):
            raise APIError(409, "Sua conta atingiu o limite de 500 estudos.")
        updated = now()
        execute(
            conn,
            """INSERT INTO studies(user_id,id,payload,updated_at) VALUES(?,?,?,?)
            ON CONFLICT(user_id,id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at""",
            (user["id"], identifier, compact(payload), updated),
        )
        return {
            "study": {
                **payload,
                "updatedAt": updated,
                "lastOpenedAt": existing["last_opened_at"] if existing else None,
            },
            "usage": usage(conn, user),
            "charged": charged,
        }


@router.delete("/studies/{identifier}")
def delete_study(identifier: str, request: Request):
    study_id(identifier)
    with request.app.state.db.transaction() as conn:
        user = active_user(conn, request, lock=True)
        require(user, "study.save")
        deleted = execute(conn, "DELETE FROM studies WHERE user_id=? AND id=?", (user["id"], identifier))
        if not deleted.rowcount:
            raise APIError(404, "Estudo não encontrado na sua conta.")
        execute(
            conn,
            "DELETE FROM documents WHERE user_id=? AND scope='lot' AND lot_id=?",
            (user["id"], identifier),
        )
        execute(conn, "DELETE FROM study_shares WHERE user_id=? AND study_id=?", (user["id"], identifier))
    return {"ok": True}


def share_json(row):
    stamp = now()
    status = "revoked" if row["revoked_at"] else "expired" if row["expires_at"] <= stamp else "active"
    return {
        "id": row["id"],
        "studyId": row["study_id"],
        "createdAt": row["created_at"],
        "expiresAt": row["expires_at"],
        "revokedAt": row["revoked_at"],
        "views": row["views"],
        "lastViewedAt": row["last_viewed_at"],
        "status": status,
    }


def own_study(conn, user, identifier):
    row = one(conn, "SELECT * FROM studies WHERE user_id=? AND id=?", (user["id"], study_id(identifier)))
    if not row:
        raise APIError(404, "Estudo não encontrado na sua conta.")
    return row


@router.post("/studies/{identifier}/share", status_code=201)
def create_share(identifier: str, request: Request, data: dict = Depends(body)):
    with request.app.state.db.transaction() as conn:
        user = active_user(conn, request, lock=True)
        require(user, "study.share")
        row = own_study(conn, user, identifier)
        stamp = now()
        active = one(
            conn,
            """SELECT COUNT(*) AS count FROM study_shares
            WHERE user_id=? AND study_id=? AND revoked_at IS NULL AND expires_at>?""",
            (user["id"], identifier, stamp),
        )["count"]
        if active >= 20:
            raise APIError(409, "Este estudo já tem 20 links ativos. Revogue algum antes de criar outro.")
        payload = json.loads(row["payload"])
        # Frozen public copy: no draft, lookup context, owner id or e-mail. Only the token hash is stored.
        snapshot = {
            "lot": payload.get("lot"),
            "scenario": payload.get("scenario"),
            "polygon": payload.get("polygon"),
            "studyUpdatedAt": row["updated_at"],
        }
        secret, share_id = token(), str(uuid4())
        execute(
            conn,
            """INSERT INTO study_shares(id,user_id,study_id,token_hash,snapshot,created_at,expires_at,views)
            VALUES(?,?,?,?,?,?,?,0)""",
            (share_id, user["id"], identifier, digest(secret), compact(snapshot), stamp, stamp + SHARE_TTL),
        )
        share = one(conn, "SELECT * FROM study_shares WHERE id=?", (share_id,))
    origin = request.app.state.settings.app_url
    return {"share": share_json(share), "token": secret, "url": f"{origin}/share.html#t={secret}"}


@router.get("/studies/{identifier}/shares")
def list_shares(identifier: str, request: Request):
    with request.app.state.db.engine.connect() as conn:
        user = active_user(conn, request)
        own_study(conn, user, identifier)
        rows = all_rows(
            conn,
            "SELECT * FROM study_shares WHERE user_id=? AND study_id=? ORDER BY created_at DESC,id LIMIT 50",
            (user["id"], identifier),
        )
        return {"shares": [share_json(row) for row in rows]}


@router.delete("/studies/{identifier}/share/{share_id}")
def revoke_share(identifier: str, share_id: str, request: Request):
    share_id = share_id.lower()
    with request.app.state.db.transaction() as conn:
        user = active_user(conn, request, lock=True)
        require(user, "study.share")
        own_study(conn, user, identifier)
        revoked = execute(
            conn,
            """UPDATE study_shares SET revoked_at=?,snapshot=? WHERE id=? AND user_id=? AND study_id=?
            AND revoked_at IS NULL""",
            (now(), "{}", share_id, user["id"], identifier),
        )
        if not revoked.rowcount:
            raise APIError(404, "Link não encontrado ou já revogado.")
        return {
            "ok": True,
            "share": share_json(one(conn, "SELECT * FROM study_shares WHERE id=?", (share_id,))),
        }


@router.get("/share/{secret}")
def public_share(secret: str, request: Request):
    missing = APIError(404, "Este link expirou, foi revogado ou não existe.")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", secret):
        raise missing
    with request.app.state.db.transaction() as conn:
        stamp = now()
        row = one(
            conn,
            "SELECT * FROM study_shares WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?",
            (digest(secret), stamp),
        )
        if not row:
            raise missing
        execute(conn, "UPDATE study_shares SET views=views+1,last_viewed_at=? WHERE id=?", (stamp, row["id"]))
    return JSONResponse(
        {
            "report": json.loads(row["snapshot"]),
            "createdAt": row["created_at"],
            "expiresAt": row["expires_at"],
            "views": row["views"] + 1,
        },
        headers={"X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer"},
    )
