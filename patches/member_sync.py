"""Local patch: admin-triggered member sync from MakerSpace signups.

Reads the signups user JSON files (mounted read-only at SIGNUPS_USERS_DIR),
finds everyone with cardAccess=true, and creates any missing Bambuddy accounts
in the ``Members`` group (P1S printers only) with the default password and a
random 8-char slicer access code. Existing usernames/emails are left untouched.
"""

from __future__ import annotations

import glob
import json
import os
import secrets
import string

from fastapi import APIRouter, Depends
from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.auth import RequirePermissionIfAuthEnabled, get_password_hash
from backend.app.core.database import get_db
from backend.app.core.permissions import Permission
from backend.app.models.group import Group, group_printers
from backend.app.models.printer import Printer
from backend.app.models.user import User
from backend.app.services.finance_defaults import ensure_user_finance_defaults

router = APIRouter(prefix="/users", tags=["users-member-sync"])

SIGNUPS_DIR = os.environ.get("SIGNUPS_USERS_DIR", "/signups/users")
DEFAULT_PASSWORD = os.environ.get("MEMBER_SYNC_PASSWORD", "ecemakerspace")
MEMBER_GROUP = os.environ.get("MEMBER_SYNC_GROUP", "Members")
P1S_MODELS = ("C12", "C11")


def _card_users() -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for path in glob.glob(os.path.join(SIGNUPS_DIR, "*.json")):
        try:
            with open(path, encoding="utf-8") as fh:
                u = json.load(fh)
        except Exception:
            continue
        if not u.get("cardAccess"):
            continue
        email = (u.get("email") or "").strip().lower()
        if not email.endswith("@connect.ust.hk"):
            continue
        itsc = email.split("@")[0]
        if not itsc or itsc in seen:
            continue
        seen.add(itsc)
        out.append({"itsc": itsc, "email": email, "name": u.get("name") or ""})
    return sorted(out, key=lambda x: x["itsc"])


async def _member_group(db: AsyncSession) -> tuple[Group, list[int]]:
    group = (await db.execute(select(Group).where(Group.name == MEMBER_GROUP))).scalar_one_or_none()
    p1s_ids = list((await db.execute(select(Printer.id).where(Printer.model.in_(P1S_MODELS)))).scalars().all())
    if group is not None:
        return group, p1s_ids
    ops = (await db.execute(select(Group).where(Group.name == "Operators"))).scalar_one_or_none()
    group = Group(
        name=MEMBER_GROUP,
        description="Normal MakerSpace members (card access done). P1S printers only.",
        permissions=list(ops.permissions) if ops and ops.permissions else [],
        is_system=False,
        restrict_printers=True,
        restrict_filaments=False,
        filament_rule_mode="block",
    )
    db.add(group)
    await db.flush()
    for pid in p1s_ids:
        await db.execute(insert(group_printers).values(group_id=group.id, printer_id=pid))
    return group, p1s_ids


@router.post("/sync-members")
async def sync_members(
    _: User | None = RequirePermissionIfAuthEnabled(Permission.USERS_CREATE),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    members = _card_users()
    group, p1s_ids = await _member_group(db)

    users = (await db.execute(select(User))).scalars().all()
    existing_names = {u.username.lower() for u in users if u.username}
    existing_emails = {(u.email or "").lower() for u in users if u.email}
    used_codes = {u.slicer_access_code for u in users if u.slicer_access_code}

    pw_hash = get_password_hash(DEFAULT_PASSWORD)
    alphabet = string.ascii_uppercase + string.digits
    created: list[str] = []
    skipped: list[str] = []

    for m in members:
        itsc = m["itsc"].strip().lower()
        email = m["email"].strip().lower()
        if not itsc or itsc in existing_names or email in existing_emails:
            skipped.append(itsc)
            continue
        code = ""
        while not code or code in used_codes:
            code = "".join(secrets.choice(alphabet) for _ in range(8))
        used_codes.add(code)
        user = User(
            username=itsc,
            email=email,
            password_hash=pw_hash,
            role="user",
            auth_source="local",
            is_active=True,
            slicer_access_code=code,
        )
        user.groups = [group]
        user.sync_role_to_groups()
        db.add(user)
        try:
            await db.flush()
        except Exception:
            await db.rollback()
            skipped.append(itsc)
            group, p1s_ids = await _member_group(db)
            users = (await db.execute(select(User))).scalars().all()
            existing_names = {u.username.lower() for u in users if u.username}
            existing_emails = {(u.email or "").lower() for u in users if u.email}
            continue
        await ensure_user_finance_defaults(db, user)
        existing_names.add(itsc)
        existing_emails.add(email)
        created.append(itsc)

    await db.commit()
    return {
        "created": created,
        "skipped": skipped,
        "total_card_users": len(members),
        "group": MEMBER_GROUP,
        "group_printers": p1s_ids,
    }
