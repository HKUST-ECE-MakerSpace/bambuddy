"""Barcode lookup for filament boxes via the Open Filament Database.

The Open Filament Database (https://openfilamentdatabase.org, MIT) publishes a
static GTIN/EAN index at api.openfilamentdatabase.org. We cache the index on
/app/data (persisted in the Bambuddy data dir) and resolve a scanned EAN-13 /
UPC-A to a filament suggestion (brand, material, colour, weight, ...).
"""
import asyncio
import json
import re
import time
import urllib.request
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query

from backend.app.core.auth import RequirePermissionIfAuthEnabled
from backend.app.core.permissions import Permission
from backend.app.models.user import User

router = APIRouter(prefix="/inventory", tags=["inventory-barcode"])

OFDB_BASE = "https://api.openfilamentdatabase.org/api/v1"
CACHE_FILE = Path("/app/data/.ofdb-gtin-cache.json")
CACHE_TTL = 6 * 3600  # re-check disk/remote at most every 6h
DISK_MAX_AGE = 24 * 3600
USER_AGENT = "Bambuddy/1.4.1 (+https://bambuddy.ecemaker.space)"

_gtin_data = None
_gtin_loaded_at = 0.0
_gtin_lock = asyncio.Lock()
_variant_cache = {}

EFFECT_RULES = (
    ("matte", "matte"),
    ("silk", "silk"),
    ("sparkle", "sparkle"),
    ("glitter", "sparkle"),
    ("wood", "wood"),
    ("marble", "marble"),
    ("glow", "glow"),
    ("galaxy", "galaxy"),
    ("rainbow", "rainbow"),
    ("gradient", "gradient"),
    ("metal", "metal"),
    ("translucent", "translucent"),
    ("clear", "translucent"),
)


def _fetch_json(url):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=40) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _read_cache_file():
    try:
        st = CACHE_FILE.stat()
        with open(CACHE_FILE, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("codes"), dict):
            return data, st.st_mtime
    except Exception:  # noqa: BLE001
        pass
    return None, 0.0


def _write_cache_file(data):
    try:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = CACHE_FILE.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        tmp.replace(CACHE_FILE)
    except Exception:  # noqa: BLE001
        pass


async def _get_gtin_index():
    global _gtin_data, _gtin_loaded_at
    now = time.time()
    if _gtin_data is not None and now - _gtin_loaded_at < CACHE_TTL:
        return _gtin_data
    async with _gtin_lock:
        if _gtin_data is not None and now - _gtin_loaded_at < CACHE_TTL:
            return _gtin_data
        disk, mtime = await asyncio.to_thread(_read_cache_file)
        if disk is not None and now - mtime < DISK_MAX_AGE:
            _gtin_data = disk
            _gtin_loaded_at = now
            return disk
        try:
            data = await asyncio.to_thread(_fetch_json, f"{OFDB_BASE}/gtin-index.json")
            if not isinstance(data, dict) or not isinstance(data.get("codes"), dict):
                raise ValueError("unexpected Open Filament Database response")
            await asyncio.to_thread(_write_cache_file, data)
            _gtin_data = data
            _gtin_loaded_at = now
            return data
        except Exception as exc:  # noqa: BLE001
            if disk is not None:
                _gtin_data = disk
                _gtin_loaded_at = now
                return disk
            raise HTTPException(502, f"Open Filament Database unavailable: {exc}") from exc


async def _variant_detail(href):
    if not href:
        return None
    if href in _variant_cache:
        return _variant_cache[href]
    try:
        detail = await asyncio.to_thread(_fetch_json, f"{OFDB_BASE}/{href.lstrip('/')}")
    except Exception:  # noqa: BLE001
        detail = None
    _variant_cache[href] = detail
    return detail


def normalize_gtin(raw):
    code = re.sub(r"[^0-9]", "", str(raw or ""))
    if not code:
        raise HTTPException(400, "barcode is required")
    if len(code) == 12:
        code = "0" + code  # UPC-A -> EAN-13
    elif len(code) == 14 and code.startswith("0"):
        code = code[1:]
    if len(code) == 13:
        total = sum(int(ch) * (1 if i % 2 == 0 else 3) for i, ch in enumerate(code[:12]))
        if (10 - total % 10) % 10 != int(code[12]):
            raise HTTPException(400, "invalid EAN-13 check digit")
        return code, "0" + code
    if len(code) == 14:
        return code, code
    raise HTTPException(400, "expected an EAN-13 or UPC-A barcode")


def infer_effect(*texts):
    joined = " ".join(t for t in texts if t).lower()
    for needle, effect in EFFECT_RULES:
        if needle in joined:
            return effect
    return None


def build_suggestion(entry, detail):
    gtin = str(entry.get("gtin") or "")
    material = entry.get("material_slug") or ""
    filament_name = entry.get("filament_name") or ""
    variant_name = entry.get("variant_name") or ""
    subtype = filament_name
    if material and filament_name.lower().startswith(material.lower() + " "):
        subtype = filament_name[len(material) + 1 :].strip() or filament_name
    color_hex = detail.get("color_hex") if isinstance(detail, dict) else None
    if isinstance(color_hex, list):
        color_hex = color_hex[0] if color_hex else None
    hex6 = re.sub(r"[^0-9A-Fa-f]", "", str(color_hex or ""))[:6].upper()
    rgba = (hex6 if len(hex6) == 6 else "FFFFFF") + "FF"
    article_number = None
    if isinstance(detail, dict):
        for size in detail.get("sizes") or []:
            sz_gtin = str(size.get("gtin") or "")
            if sz_gtin and (sz_gtin == gtin or sz_gtin.zfill(14) == gtin.zfill(14)):
                article_number = size.get("article_number")
                if article_number:
                    break
    weight = entry.get("filament_weight") or 1000
    try:
        label_weight = int(weight)
    except (TypeError, ValueError):
        label_weight = 1000
    label = " — ".join(t for t in (filament_name, variant_name) if t)
    note = f"EAN: {gtin or '?'}"
    if label:
        note += f" | Open Filament Database: {label}"
    return {
        "gtin": gtin,
        "brand": entry.get("brand_name"),
        "material": material,
        "subtype": subtype or None,
        "color_name": variant_name or None,
        "rgba": rgba,
        "effect_type": infer_effect(filament_name, variant_name, subtype),
        "label_weight": label_weight,
        "core_weight": 250,
        "cost_per_kg": None,
        "note": note,
        "material_number": article_number or gtin or None,
        "filament_name": filament_name,
        "variant_name": variant_name,
        "diameter": entry.get("diameter"),
        "article_number": article_number,
        "ofdb_href": entry.get("href"),
        "source": "Open Filament Database (openfilamentdatabase.org)",
    }


@router.get("/barcode-lookup")
async def barcode_lookup(
    gtin: str = Query(..., description="EAN-13 or UPC-A barcode from the filament box"),
    _: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_UPDATE),
):
    """Resolve a scanned barcode to filament product details."""
    ean13, index_key = normalize_gtin(gtin)
    index = await _get_gtin_index()
    entries = index.get("codes", {}).get(index_key) or []
    if not entries and index_key != ean13:
        entries = index.get("codes", {}).get(ean13) or []
    matches = []
    for entry in entries[:5]:
        detail = await _variant_detail(entry.get("href"))
        matches.append(build_suggestion(entry, detail))
    return {
        "gtin": ean13,
        "found": bool(matches),
        "matches": matches,
        "database": "Open Filament Database",
    }
