"""Local patch: group-scoped private spools.

A spool marked private is only visible/usable by members of its owner group
(and admins). Storage lives in the side table ``spool_privacy`` created lazily
so the stock image's models need no migration.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.auth import (
    RequireAdminIfAuthEnabled,
    RequirePermissionIfAuthEnabled,
    is_auth_enabled,
)
from backend.app.core.database import get_db
from backend.app.core.permissions import Permission
from backend.app.models.group import Group, user_groups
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
                "CREATE TABLE IF NOT EXISTS spool_privacy ("
                "spool_id INTEGER PRIMARY KEY, is_private BOOLEAN DEFAULT FALSE, owner_group_id INTEGER)"
            )
        )
        await s.commit()
    _table_ready = True


async def _group_ids(db: AsyncSession, user) -> list[int]:
    uid = getattr(user, "id", None)
    if uid is None:
        return []
    rows = await db.execute(select(user_groups.c.group_id).where(user_groups.c.user_id == uid))
    return [int(r[0]) for r in rows]


async def _is_admin(user) -> bool:
    if user is None:
        return False
    if getattr(user, "is_admin", False):
        return True
    return getattr(user, "role", None) == "admin"


async def visible_spool_clause(db: AsyncSession, user):
    """SQL clause excluding private spools the caller may not see (None = no filter)."""
    if not await is_auth_enabled(db):
        return None
    if await _is_admin(user):
        return None
    await ensure_privacy_table(db)
    gids = await _group_ids(db, user)
    gid_sql = ",".join(str(g) for g in gids) if gids else "-1"
    return text(
        "spool.id NOT IN (SELECT spool_id FROM spool_privacy WHERE is_private = 1 "
        f"AND (owner_group_id IS NULL OR owner_group_id NOT IN ({gid_sql})))"
    )


async def can_user_use_spool(db: AsyncSession, user, spool_id: int) -> bool:
    if not await is_auth_enabled(db):
        return True
    if await _is_admin(user):
        return True
    await ensure_privacy_table(db)
    row = (
        await db.execute(
            text("SELECT is_private, owner_group_id FROM spool_privacy WHERE spool_id = :s"),
            {"s": spool_id},
        )
    ).first()
    if row is None or not row[0]:
        return True
    if row[1] is None:
        return False
    return int(row[1]) in await _group_ids(db, user)


async def blocked_spool_ids_for_user(db: AsyncSession, user, spool_ids: list[int]) -> set[int]:
    if not spool_ids or not await is_auth_enabled(db) or await _is_admin(user):
        return set()
    await ensure_privacy_table(db)
    gids = await _group_ids(db, user)
    gid_sql = ",".join(str(g) for g in gids) if gids else "-1"
    id_sql = ",".join(str(int(i)) for i in spool_ids)
    rows = await db.execute(
        text(
            "SELECT spool_id FROM spool_privacy WHERE is_private = 1 "
            f"AND (owner_group_id IS NULL OR owner_group_id NOT IN ({gid_sql})) "
            f"AND spool_id IN ({id_sql})"
        )
    )
    return {int(r[0]) for r in rows}


async def blocked_private_tray_ids(db: AsyncSession, user_id: int | None, printer_id: int, status) -> set[int]:
    """Global tray ids on ``printer_id`` holding a spool the user may not use."""
    from backend.app.services.spool_assignment_notifications import _global_tray_from_assignment
    from backend.app.utils.tray_ids import TrayLayout

    try:
        if not await is_auth_enabled(db):
            return set()
        await ensure_privacy_table(db)
        gids: list[int] = []
        if user_id is not None:
            result = await db.execute(
                select(User).where(User.id == user_id).options(selectinload(User.groups))
            )
            user = result.scalar_one_or_none()
            if user is not None:
                if await _is_admin(user):
                    return set()
                gids = [int(g.id) for g in user.groups]
        gid_sql = ",".join(str(g) for g in gids) if gids else "-1"
        rows = await db.execute(
            text(
                "SELECT sa.ams_id, sa.tray_id FROM spool_assignment sa "
                "JOIN spool_privacy sp ON sp.spool_id = sa.spool_id "
                "WHERE sa.printer_id = :p AND sp.is_private = 1 "
                f"AND (sp.owner_group_id IS NULL OR sp.owner_group_id NOT IN ({gid_sql}))"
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
    return f"Private filament: {detail} belongs to another group"


class PrivacyUpdate(BaseModel):
    is_private: bool = False
    owner_group_id: int | None = None


@router.get("/privacy")
async def list_privacy(
    db: AsyncSession = Depends(get_db, scope="function"),
    _admin: User | None = RequireAdminIfAuthEnabled(),
):
    """Admin view of spool privacy settings and available groups."""
    await ensure_privacy_table(db)
    groups = [(await db.execute(select(Group).order_by(Group.name))).scalars().all()]
    spools = (await db.execute(select(Spool).where(Spool.archived_at.is_(None)).order_by(Spool.id))).scalars().all()
    prow = {}
    for spool_id, is_private, owner_group_id in (
        await db.execute(text("SELECT spool_id, is_private, owner_group_id FROM spool_privacy"))
    ):
        prow[int(spool_id)] = (bool(is_private), int(owner_group_id) if owner_group_id is not None else None)
    return {
        "groups": [{"id": g.id, "name": g.name} for g in groups],
        "spools": [
            {
                "id": s.id,
                "material": s.material,
                "brand": s.brand,
                "color_name": s.color_name,
                "rgba": s.rgba,
                "is_private": prow.get(s.id, (False, None))[0],
                "owner_group_id": prow.get(s.id, (False, None))[1],
            }
            for s in spools
        ],
    }


@router.post("/spools/{spool_id}/privacy")
async def update_spool_privacy(
    spool_id: int,
    payload: PrivacyUpdate,
    db: AsyncSession = Depends(get_db, scope="function"),
    _admin: User | None = RequireAdminIfAuthEnabled(),
):
    await ensure_privacy_table(db)
    spool = (await db.execute(select(Spool).where(Spool.id == spool_id))).scalar_one_or_none()
    if spool is None:
        raise HTTPException(404, "Spool not found")
    group_id = payload.owner_group_id if payload.is_private else None
    if payload.is_private and group_id is not None:
        group = (await db.execute(select(Group).where(Group.id == group_id))).scalar_one_or_none()
        if group is None:
            raise HTTPException(400, "Group not found")
    await db.execute(text("DELETE FROM spool_privacy WHERE spool_id = :s"), {"s": spool_id})
    if payload.is_private:
        await db.execute(
            text(
                "INSERT INTO spool_privacy (spool_id, is_private, owner_group_id) VALUES (:s, 1, :g)"
            ),
            {"s": spool_id, "g": group_id},
        )
    await db.commit()
    return {"spool_id": spool_id, "is_private": payload.is_private, "owner_group_id": group_id}
