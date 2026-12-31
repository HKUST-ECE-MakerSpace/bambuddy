"""Local patch: per-user private spools with exco/admin approval.

A spool marked private is owned by one user. Everyone can see it in the
inventory, but only the owner may use/assign/print it (admins/exco included).
Exco and admins may mark a spool private directly; normal members submit a
pending claim that an exco/admin must approve. Storage lives in side tables
created lazily so the stock image's models need no migration.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.auth import (
    RequirePermissionIfAuthEnabled,
    is_auth_enabled,
)
from backend.app.core.database import get_db
from backend.app.core.permissions import Permission
from backend.app.models.spool import Spool
from backend.app.models.user import User

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/inventory", tags=["inventory-privacy"])
_table_ready = False


async def ensure_privacy_table(db: AsyncSession | None = None) -> None:
    global _table_ready
    if _table_ready:
        return
    from backend.app.core.database import async_session

    async with async_session() as s:
        await s.execute(
            text(
                "CREATE TABLE IF NOT EXISTS spool_privacy_user ("
                "spool_id INTEGER PRIMARY KEY, owner_user_id INTEGER NOT NULL, "
                "created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
            )
        )
        await s.execute(
            text(
                "CREATE TABLE IF NOT EXISTS spool_privacy_request ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, spool_id INTEGER NOT NULL, "
                "requester_user_id INTEGER NOT NULL, note TEXT, "
                "status TEXT NOT NULL DEFAULT 'pending', decided_by_user_id INTEGER, "
                "decided_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
            )
        )
        await s.commit()
    _table_ready = True


def _user_id(user) -> int | None:
    uid = getattr(user, "id", None)
    return int(uid) if uid is not None else None


async def _load_user(db: AsyncSession, user_id: int | None) -> User | None:
    if user_id is None:
        return None
    result = await db.execute(
        select(User).where(User.id == user_id).options(selectinload(User.groups))
    )
    return result.scalar_one_or_none()


async def _is_admin(user) -> bool:
    if user is None:
        return False
    if getattr(user, "is_admin", False):
        return True
    return getattr(user, "role", None) == "admin"


async def _is_exco(db: AsyncSession, user) -> bool:
    uid = _user_id(user)
    if uid is None:
        return False
    loaded = await _load_user(db, uid)
    if loaded is None:
        return False
    return any((getattr(g, "name", "") or "").strip().lower() == "exco" for g in loaded.groups)


async def _is_approver(db: AsyncSession, user) -> bool:
    if not await is_auth_enabled(db):
        return True
    if await _is_admin(user):
        return True
    return await _is_exco(db, user)


async def _owner_map(db: AsyncSession, spool_ids: list[int] | None = None) -> dict[int, int]:
    rows = await db.execute(text("SELECT spool_id, owner_user_id FROM spool_privacy_user"))
    return {int(sid): int(uid) for sid, uid in rows if spool_ids is None or int(sid) in spool_ids}


async def visible_spool_clause(db: AsyncSession, user):
    """Private spools stay visible to everyone (use is blocked separately)."""
    return None


async def can_user_use_spool(db: AsyncSession, user, spool_id: int) -> bool:
    if not await is_auth_enabled(db):
        return True
    await ensure_privacy_table(db)
    owner = (await _owner_map(db, [int(spool_id)])).get(int(spool_id))
    if owner is None:
        return True
    return _user_id(user) is not None and owner == _user_id(user)


async def can_user_manage_spool(db: AsyncSession, user, spool_id: int) -> bool:
    """Owner or approver may edit/delete/archive a private spool."""
    if await can_user_use_spool(db, user, spool_id):
        return True
    if not await is_auth_enabled(db):
        return True
    return await _is_approver(db, user)


async def blocked_spool_ids_for_user(db: AsyncSession, user, spool_ids: list[int]) -> set[int]:
    # Spools and their assignments remain visible to everyone.
    return set()


async def blocked_private_tray_ids(db: AsyncSession, user_id: int | None, printer_id: int, status) -> set[int]:
    """Global tray ids on ``printer_id`` holding a private spool owned by someone else."""
    from backend.app.services.spool_assignment_notifications import _global_tray_from_assignment
    from backend.app.utils.tray_ids import TrayLayout

    try:
        if not await is_auth_enabled(db):
            return set()
        await ensure_privacy_table(db)
        if user_id is not None:
            rows = await db.execute(
                text(
                    "SELECT sa.ams_id, sa.tray_id FROM spool_assignment sa "
                    "JOIN spool_privacy_user sp ON sp.spool_id = sa.spool_id "
                    "WHERE sa.printer_id = :p AND sp.owner_user_id != :u"
                ),
                {"p": printer_id, "u": user_id},
            )
        else:
            rows = await db.execute(
                text(
                    "SELECT sa.ams_id, sa.tray_id FROM spool_assignment sa "
                    "JOIN spool_privacy_user sp ON sp.spool_id = sa.spool_id "
                    "WHERE sa.printer_id = :p"
                ),
                {"p": printer_id},
            )
        layout = TrayLayout.from_state(status)
        out: set[int] = set()
        for ams_id, tray_id in rows:
            try:
                out.add(int(_global_tray_from_assignment(int(ams_id), int(tray_id), layout)))
            except Exception:
                continue
        return out
    except Exception as exc:  # never break dispatch because of privacy lookup errors
        logger.debug("private tray lookup failed: %s", exc)
        return set()


def private_tray_hold_message(tray_ids: set[int], loaded) -> str:
    labels = []
    for tray in loaded or []:
        if tray.get("global_tray_id") in tray_ids:
            labels.append(f"{tray.get('type') or 'filament'} on tray {tray.get('global_tray_id')}")
    detail = ", ".join(sorted(set(labels))) or "a private spool"
    return f"Private filament: {detail} belongs to another member"


class PrivacyUpdate(BaseModel):
    is_private: bool = False
    owner_user_id: int | None = None
    note: str | None = None


class RequestDecision(BaseModel):
    approve: bool
    note: str | None = None


@router.get("/privacy")
async def list_privacy(
    db: AsyncSession = Depends(get_db, scope="function"),
    current_user: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_READ),
):
    await ensure_privacy_table(db)
    approver = await _is_approver(db, current_user)
    owners = await _owner_map(db)

    users = (await db.execute(select(User).where(User.is_active.is_(True)).order_by(User.username))).scalars().all()
    name_by_id = {int(u.id): u.username for u in users}
    # Include owner/requester names even if that user was deactivated.
    missing = {uid for uid in owners.values()} - set(name_by_id)
    pending_rows = (
        await db.execute(
            text(
                "SELECT id, spool_id, requester_user_id, note, created_at "
                "FROM spool_privacy_request WHERE status = 'pending' ORDER BY id"
            )
        )
    ).all()
    missing |= {int(r[2]) for r in pending_rows}
    if missing:
        extra = (await db.execute(select(User).where(User.id.in_(missing)))).scalars().all()
        for u in extra:
            name_by_id[int(u.id)] = u.username

    pending_by_spool: dict[int, tuple] = {}
    for rid, sid, requester, note, created in pending_rows:
        pending_by_spool[int(sid)] = (int(rid), int(requester), note, created)

    spools = (await db.execute(select(Spool).where(Spool.archived_at.is_(None)).order_by(Spool.id))).scalars().all()
    out_spools = []
    for s in spools:
        owner = owners.get(int(s.id))
        req = pending_by_spool.get(int(s.id))
        out_spools.append(
            {
                "id": s.id,
                "material": s.material,
                "subtype": getattr(s, "subtype", None),
                "brand": s.brand,
                "color_name": s.color_name,
                "rgba": s.rgba,
                "is_private": owner is not None,
                "owner_user_id": owner,
                "owner_username": name_by_id.get(owner) if owner is not None else None,
                "pending_request_id": req[0] if req else None,
                "pending_requester_id": req[1] if req else None,
                "pending_requester_username": name_by_id.get(req[1]) if req else None,
                "pending_created_at": req[3] if req else None,
            }
        )
    return {
        "can_approve": approver,
        "current_user_id": _user_id(current_user),
        "users": [{"id": int(u.id), "username": u.username} for u in users] if approver else [],
        "spools": out_spools,
        "requests": (
            [
                {
                    "id": int(r[0]),
                    "spool_id": int(r[1]),
                    "requester_user_id": int(r[2]),
                    "requester_username": name_by_id.get(int(r[2])),
                    "note": r[3],
                    "created_at": r[4],
                }
                for r in pending_rows
            ]
            if approver
            else []
        ),
    }


@router.get("/privacy/badges")
async def privacy_badges(db: AsyncSession = Depends(get_db, scope="function")):
    """Public privacy badges (owner/requester names only), no auth required."""
    await ensure_privacy_table(db)
    owners = await _owner_map(db)
    pending_rows = (
        await db.execute(
            text(
                "SELECT id, spool_id, requester_user_id FROM spool_privacy_request "
                "WHERE status = 'pending' ORDER BY id"
            )
        )
    ).all()
    pending_by_spool = {int(sid): (int(rid), int(req)) for rid, sid, req in pending_rows}
    ids = set(owners.values()) | {req for _, req in pending_by_spool.values()}
    name_by_id: dict[int, str] = {}
    if ids:
        for u in (await db.execute(select(User).where(User.id.in_(ids)))).scalars().all():
            name_by_id[int(u.id)] = u.username
    spools = (await db.execute(select(Spool).where(Spool.archived_at.is_(None)).order_by(Spool.id))).scalars().all()
    out = []
    for s in spools:
        sid = int(s.id)
        owner = owners.get(sid)
        req = pending_by_spool.get(sid)
        if owner is None and req is None:
            continue
        out.append(
            {
                "id": sid,
                "material": s.material,
                "subtype": getattr(s, "subtype", None),
                "brand": s.brand,
                "color_name": s.color_name,
                "rgba": s.rgba,
                "is_private": owner is not None,
                "owner_user_id": owner,
                "owner_username": name_by_id.get(owner) if owner is not None else None,
                "pending_request_id": req[0] if req else None,
                "pending_requester_id": req[1] if req else None,
                "pending_requester_username": name_by_id.get(req[1]) if req else None,
            }
        )
    return {"spools": out}


@router.post("/spools/{spool_id}/privacy")
async def update_spool_privacy(
    spool_id: int,
    payload: PrivacyUpdate,
    db: AsyncSession = Depends(get_db, scope="function"),
    current_user: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_READ),
):
    await ensure_privacy_table(db)
    spool = (await db.execute(select(Spool).where(Spool.id == spool_id))).scalar_one_or_none()
    if spool is None:
        raise HTTPException(404, "Spool not found")
    approver = await _is_approver(db, current_user)
    uid = _user_id(current_user)

    if not payload.is_private:
        owner = (await _owner_map(db, [spool_id])).get(spool_id)
        if not approver and (uid is None or owner != uid):
            raise HTTPException(403, "Only the owner or exco/admin can make this spool public")
        await db.execute(text("DELETE FROM spool_privacy_user WHERE spool_id = :s"), {"s": spool_id})
        await db.execute(
            text("DELETE FROM spool_privacy_request WHERE spool_id = :s AND status = 'pending'"),
            {"s": spool_id},
        )
        await db.commit()
        return {"spool_id": spool_id, "is_private": False, "owner_user_id": None, "status": "public"}

    if not approver:
        if uid is None:
            raise HTTPException(403, "Sign in to request a private spool")
        owner = (await _owner_map(db, [spool_id])).get(spool_id)
        if owner is not None:
            if owner == uid:
                return {"spool_id": spool_id, "is_private": True, "owner_user_id": uid, "status": "active"}
            raise HTTPException(403, "This spool is already private to another member")
        existing = (
            await db.execute(
                text(
                    "SELECT id, requester_user_id FROM spool_privacy_request "
                    "WHERE spool_id = :s AND status = 'pending'"
                ),
                {"s": spool_id},
            )
        ).first()
        if existing is not None:
            if int(existing[1]) == uid:
                return {"spool_id": spool_id, "is_private": False, "owner_user_id": None, "status": "pending"}
            raise HTTPException(409, "A pending private request already exists for this spool")
        await db.execute(
            text(
                "INSERT INTO spool_privacy_request (spool_id, requester_user_id, note) "
                "VALUES (:s, :u, :n)"
            ),
            {"s": spool_id, "u": uid, "n": (payload.note or "").strip() or None},
        )
        await db.commit()
        return {"spool_id": spool_id, "is_private": False, "owner_user_id": None, "status": "pending"}

    owner_id = payload.owner_user_id if payload.owner_user_id is not None else uid
    if owner_id is None:
        raise HTTPException(400, "owner_user_id is required")
    owner_user = (await db.execute(select(User).where(User.id == owner_id))).scalar_one_or_none()
    if owner_user is None:
        raise HTTPException(400, "Owner user not found")
    await db.execute(
        text(
            "INSERT INTO spool_privacy_user (spool_id, owner_user_id) VALUES (:s, :u) "
            "ON CONFLICT(spool_id) DO UPDATE SET owner_user_id = excluded.owner_user_id"
        ),
        {"s": spool_id, "u": int(owner_id)},
    )
    await db.execute(
        text("DELETE FROM spool_privacy_request WHERE spool_id = :s AND status = 'pending'"),
        {"s": spool_id},
    )
    await db.commit()
    return {
        "spool_id": spool_id,
        "is_private": True,
        "owner_user_id": int(owner_id),
        "owner_username": owner_user.username,
        "status": "active",
    }


@router.post("/privacy/requests/{request_id}")
async def decide_privacy_request(
    request_id: int,
    payload: RequestDecision,
    db: AsyncSession = Depends(get_db, scope="function"),
    current_user: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_READ),
):
    await ensure_privacy_table(db)
    if not await _is_approver(db, current_user):
        raise HTTPException(403, "Only exco or admin can approve private spool requests")
    req = (
        await db.execute(
            text(
                "SELECT id, spool_id, requester_user_id, status FROM spool_privacy_request WHERE id = :i"
            ),
            {"i": request_id},
        )
    ).first()
    if req is None:
        raise HTTPException(404, "Request not found")
    if req[3] != "pending":
        raise HTTPException(409, "Request already decided")
    spool_id = int(req[1])
    requester_id = int(req[2])
    if payload.approve:
        spool = (await db.execute(select(Spool).where(Spool.id == spool_id))).scalar_one_or_none()
        requester = (await db.execute(select(User).where(User.id == requester_id))).scalar_one_or_none()
        if spool is None or requester is None:
            raise HTTPException(400, "Spool or requester no longer exists")
        current_owner = (await _owner_map(db, [spool_id])).get(spool_id)
        if current_owner is not None and current_owner != requester_id:
            raise HTTPException(409, "Spool is already private to another member")
        await db.execute(
            text(
                "INSERT INTO spool_privacy_user (spool_id, owner_user_id) VALUES (:s, :u) "
                "ON CONFLICT(spool_id) DO UPDATE SET owner_user_id = excluded.owner_user_id"
            ),
            {"s": spool_id, "u": requester_id},
        )
        await db.execute(
            text(
                "UPDATE spool_privacy_request SET status = 'rejected', decided_by_user_id = :d, "
                "decided_at = CURRENT_TIMESTAMP WHERE spool_id = :s AND status = 'pending' AND id != :i"
            ),
            {"s": spool_id, "i": request_id, "d": _user_id(current_user)},
        )
        new_status = "approved"
    else:
        new_status = "rejected"
    await db.execute(
        text(
            "UPDATE spool_privacy_request SET status = :st, decided_by_user_id = :d, "
            "decided_at = CURRENT_TIMESTAMP WHERE id = :i"
        ),
        {"st": new_status, "d": _user_id(current_user), "i": request_id},
    )
    await db.commit()
    return {"id": request_id, "spool_id": spool_id, "status": new_status}
