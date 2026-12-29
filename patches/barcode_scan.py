"""Barcode lookup for filament boxes.

1. Local confirmed EAN aliases (saved when a spool is added).
2. Open Filament Database GTIN index (MIT, static JSON).
3. Web search fallback (Brave HTML / DuckDuckGo) that opens candidate product
   pages and parses JSON-LD Product data whose GTIN matches the scanned code.
"""
import asyncio
import html
import json
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Query

from backend.app.core.auth import RequirePermissionIfAuthEnabled
from backend.app.core.permissions import Permission
from backend.app.models.user import User

router = APIRouter(prefix="/inventory", tags=["inventory-barcode"])

OFDB_BASE = "https://api.openfilamentdatabase.org/api/v1"
OFDB_CACHE_FILE = Path("/app/data/.ofdb-gtin-cache.json")
ALIAS_FILE = Path("/app/data/.barcode-aliases.json")
WEB_CACHE_FILE = Path("/app/data/.barcode-web-cache.json")
CACHE_TTL = 6 * 3600
DISK_MAX_AGE = 24 * 3600
WEB_CACHE_TTL = 24 * 3600
WEB_CACHE_VERSION = 3
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
SEARCH_UA = USER_AGENT

_gtin_data = None
_gtin_loaded_at = 0.0
_gtin_lock = asyncio.Lock()
_web_lock = asyncio.Lock()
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

MATERIALS = (
    "PETG-CF", "PETG-HF", "PLA-CF", "PLA+", "PCTG", "PEEK",
    "PLA", "PETG", "ABS", "ASA", "TPU", "PC", "PA", "PVA", "HIPS", "PE",
)
COLOR_HEX = {
    "white": "FFFFFFFF", "black": "000000FF", "gray": "808080FF",
    "grey": "808080FF", "silver": "C0C0C0FF", "red": "FF0000FF",
    "blue": "0000FFFF", "green": "00AA00FF", "yellow": "FFFF00FF",
    "orange": "FFA500FF", "purple": "800080FF", "pink": "FFC0CBFF",
    "brown": "8B4513FF", "natural": "F5F5DCFF", "clear": "FFFFFFCC",
    "transparent": "FFFFFFCC",
}
COLOR_WORDS = (
    ("White", ("white", "weiss", "weiß", "blanc", "bianco", "blanco", "ホワイト", "白色", "白")),
    ("Black", ("black", "schwarz", "noir", "nero", "negro", "ブラック", "黑色", "黑")),
    ("Gray", ("gray", "grey", "grau", "gris", "grigio", "グレー", "灰色", "灰")),
    ("Silver", ("silver", "silber", "argento", "プラチナ", "シルバー", "银色", "银")),
    ("Red", ("red", "rot", "rouge", "rosso", "rojo", "レッド", "红色", "红")),
    ("Blue", ("blue", "blau", "bleu", "blu", "azzurro", "azul", "ブルー", "蓝色", "蓝")),
    ("Green", ("green", "grün", "gruen", "vert", "verde", "グリーン", "绿色", "绿")),
    ("Yellow", ("yellow", "gelb", "jaune", "giallo", "amarillo", "イエロー", "黄色", "黄")),
    ("Orange", ("orange", "arancio", "arancione", "naranja", "オレンジ", "橙色", "橙")),
    ("Purple", ("purple", "lila", "violett", "violet", "viola", "morado", "パープル", "紫色", "紫")),
    ("Pink", ("pink", "rosa", "rose", "rosado", "ピンク", "粉色", "粉")),
    ("Brown", ("brown", "braun", "marrone", "marrón", "ブラウン", "棕色", "棕")),
    ("Clear", ("clear", "transparent", "transparente", "translucent", "クリア", "透明")),
    ("Natural", ("natural", "natur", "ナチュラル", "本色")),
)
SKIP_DOMAINS = (
    "search.brave.com", "brave.com", "duckduckgo.com", "youtube.com",
    "youtu.be", "reddit.com", "facebook.com", "twitter.com", "x.com",
    "instagram.com", "pinterest.com", "linkedin.com", "wikipedia.org",
    "google.com", "bing.com",
)


def _fetch_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": SEARCH_UA, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=40) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _fetch_text(url, timeout=20, max_bytes=2_500_000):
    req = urllib.request.Request(url, headers={"User-Agent": SEARCH_UA, "Accept": "text/html,application/xhtml+xml"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read(max_bytes).decode("utf-8", errors="replace")


def _read_json_file(path, default):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, type(default)) else default
    except Exception:  # noqa: BLE001
        return default


def _write_json_file(path, data):
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        tmp.replace(path)
    except Exception:  # noqa: BLE001
        pass


def _read_cache_file():
    try:
        st = OFDB_CACHE_FILE.stat()
        data = _read_json_file(OFDB_CACHE_FILE, {})
        if isinstance(data, dict) and isinstance(data.get("codes"), dict):
            return data, st.st_mtime
    except Exception:  # noqa: BLE001
        pass
    return None, 0.0


def _write_cache_file(data):
    _write_json_file(OFDB_CACHE_FILE, data)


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
        total = sum(int(ch) * (3 if i % 2 == 0 else 1) for i, ch in enumerate(code[:11]))
        if (10 - total % 10) % 10 != int(code[11]):
            raise HTTPException(400, "invalid UPC-A check digit")
        code13 = "0" + code
        return code13, "0" + code13
    if len(code) == 14 and code.startswith("0"):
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


# ── Local aliases ────────────────────────────────────────────────────────────

ALIAS_FIELDS = (
    "brand", "material", "subtype", "color_name", "rgba", "effect_type",
    "label_weight", "core_weight", "cost_per_kg", "note", "category",
    "storage_location", "material_number",
)


def _load_aliases():
    data = _read_json_file(ALIAS_FILE, {})
    return data if isinstance(data, dict) else {}


def _clean_alias_product(data):
    product = {}
    for key in ALIAS_FIELDS:
        value = data.get(key)
        if key in ("label_weight", "core_weight"):
            try:
                value = int(value) if value not in (None, "") else (1000 if key == "label_weight" else 250)
            except (TypeError, ValueError):
                value = 1000 if key == "label_weight" else 250
        elif key == "cost_per_kg":
            try:
                value = float(value) if value not in (None, "") else None
            except (TypeError, ValueError):
                value = None
        elif isinstance(value, str):
            value = value.strip() or None
        product[key] = value
    if not product.get("material"):
        raise HTTPException(400, "material is required")
    rgba = re.sub(r"[^0-9A-Fa-f]", "", str(product.get("rgba") or "")).upper()
    if len(rgba) == 6:
        rgba += "FF"
    if not re.fullmatch(r"[0-9A-F]{8}", rgba):
        rgba = "FFFFFFFF"
    product["rgba"] = rgba
    return product


# ── Web search fallback ──────────────────────────────────────────────────────

def _extract_links(page):
    links = []
    seen = set()
    for raw in re.findall(r'href=["\']([^"\']+)["\']', page):
        href = html.unescape(raw)
        if href.startswith("//"):
            href = "https:" + href
        if "duckduckgo.com/l/?uddg=" in href:
            try:
                qs = urllib.parse.parse_qs(urllib.parse.urlparse(href).query)
                href = qs.get("uddg", [""])[0]
            except Exception:  # noqa: BLE001
                continue
        if not href.startswith("http"):
            continue
        low = href.lower()
        if any(dom in low for dom in SKIP_DOMAINS):
            continue
        if low.endswith((".css", ".js", ".png", ".jpg", ".svg", ".ico")):
            continue
        if href in seen:
            continue
        seen.add(href)
        links.append(href)
    return links


def _walk_json(obj):
    if isinstance(obj, dict):
        yield obj
        for value in obj.values():
            yield from _walk_json(value)
    elif isinstance(obj, list):
        for item in obj:
            yield from _walk_json(item)


def _find_jsonld_products(page):
    products = []
    for match in re.finditer(
        r'<script[^>]*type=["\']application/ld\+json["\'][^>]*>(.*?)</script>',
        page, re.S | re.I,
    ):
        raw = match.group(1).strip()
        raw = re.sub(r"^\s*<!--|-->\s*$", "", raw)
        data = None
        try:
            data = json.loads(raw)
        except Exception:  # noqa: BLE001
            try:
                data = json.loads(html.unescape(raw))
            except Exception:  # noqa: BLE001
                data = None
        if data is None:
            continue
        for node in _walk_json(data):
            if not isinstance(node, dict):
                continue
            types = node.get("@type")
            types = types if isinstance(types, list) else [types]
            type_names = {str(t).lower() for t in types if t}
            if "product" in type_names or any(k in node for k in ("gtin", "gtin13", "gtin12", "gtin14")):
                products.append(node)
    return products


def _meta_title(page):
    for pattern in (
        r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']',
        r'<title[^>]*>(.*?)</title>',
    ):
        match = re.search(pattern, page, re.S | re.I)
        if match:
            return html.unescape(re.sub(r"\s+", " ", match.group(1))).strip()
    return ""


def _strip_tags(text):
    return html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text)))


def _parse_material(*texts):
    joined = " ".join(t for t in texts if t)
    for material in MATERIALS:
        if re.search(r"\b" + re.escape(material) + r"\b", joined, re.I):
            return material
    return ""


def _parse_weight(title):
    match = re.search(r"(\d+(?:\.\d+)?)\s*kg\b", title, re.I)
    if match:
        try:
            return int(round(float(match.group(1)) * 1000))
        except ValueError:
            pass
    match = re.search(r"(\d+(?:\.\d+)?)\s*g\b", title, re.I)
    if match:
        try:
            return int(round(float(match.group(1))))
        except ValueError:
            pass
    return 1000


def _color_hit(text):
    low = (text or "").lower()
    if not low:
        return None
    for canonical, terms in COLOR_WORDS:
        for term in terms:
            if any(ord(ch) > 0x2E80 for ch in term):
                if term in low:
                    return canonical
            elif re.search(r"\b" + re.escape(term) + r"\b", low):
                return canonical
    return None


def _detect_color(title, page):
    color = _color_hit(title)
    if color:
        return color
    meta = _meta_title(page)
    if meta and meta != title:
        color = _color_hit(meta)
        if color:
            return color
    # Page attributes (e.g. Plentymarkets "backendName":"Grey") or common
    # colour words appear in product details; pick the most frequent match.
    low = (page or "").lower()
    best = None
    best_hits = 0
    for canonical, terms in COLOR_WORDS:
        hits = 0
        for term in terms:
            if any(ord(ch) > 0x2E80 for ch in term):
                hits += low.count(term)
            else:
                hits += len(re.findall(r"\b" + re.escape(term) + r"\b", low))
        if hits > best_hits:
            best_hits = hits
            best = canonical
    return best if best_hits else None


def _parse_brand(title, node):
    brand = node.get("brand") if isinstance(node, dict) else None
    if isinstance(brand, dict):
        brand = brand.get("name")
    elif isinstance(brand, list) and brand:
        first = brand[0]
        brand = first.get("name") if isinstance(first, dict) else first
    brand = str(brand).strip() if brand else None
    if brand and brand.lower() == "polymaker":
        brand = "Polymaker"
    if not brand and title:
        for known in ("Polymaker", "Bambu Lab", "eSun", "Sunlu", "Creality", "Prusa", "Anycubic", "Elegoo", "Overture", "Hatchbox", "3D Fuel"):
            if known.lower() in title.lower():
                brand = known
                break
    return brand


def _parse_mpn(node, page):
    if isinstance(node, dict):
        value = node.get("mpn")
        if isinstance(value, str) and value.strip():
            return value.strip()
    plain = _strip_tags(page[:400000])
    for pattern in (
        r"(?:Hersteller\s*Nr\.?|MPN|Mfr\.?\s*Part\s*(?:Number|No\.?)|Manufacturer\s*(?:Part\s*)?(?:Number|No\.?))\s*[:#]?\s*([A-Z0-9][A-Z0-9._/-]{2,})",
        r"(?:Artikelnr\.?|Item\s*No\.?|Part\s*No\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9._/-]{2,})",
    ):
        match = re.search(pattern, plain, re.I)
        if match:
            return match.group(1)
    if isinstance(node, dict):
        for key in ("sku", "productID", "identifier"):
            value = node.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _suggestion_from_page(ean, url, page):
    products = _find_jsonld_products(page)
    match_node = None
    for node in products:
        for key in ("gtin", "gtin13", "gtin12", "gtin14", "gtin8"):
            value = str(node.get(key) or "").strip()
            if value and (value == ean or value.zfill(13) == ean.zfill(13) or value.zfill(14) == ean.zfill(14)):
                match_node = node
                break
        if match_node:
            break
    node = match_node or (products[0] if products and ean in page else None)
    if node is None and ean not in page:
        return None
    raw_title = str(node.get("name") or "").strip() if isinstance(node, dict) else ""
    if not raw_title:
        raw_title = _meta_title(page)
    if not raw_title:
        return None
    brand = _parse_brand(raw_title, node)
    material = _parse_material(raw_title, _meta_title(page))
    if isinstance(node, dict) and node.get("material"):
        material = _parse_material(str(node.get("material")), raw_title) or material
    if not material:
        material = "PLA"
    color = _detect_color(raw_title, page)
    if not color and isinstance(node, dict):
        node_color = node.get("color")
        if isinstance(node_color, dict):
            node_color = node_color.get("name")
        if isinstance(node_color, str) and node_color.strip():
            node_color = node_color.strip()
            color = _color_hit(node_color) or (node_color if all(ord(ch) < 128 for ch in node_color) else None)
    weight = _parse_weight(raw_title) or 1000
    mpn = _parse_mpn(node, page)
    rgba = "FFFFFFFF"
    if color:
        for word in re.findall(r"[A-Za-z]+", color.lower()):
            if word in COLOR_HEX:
                rgba = COLOR_HEX[word]
                break
    host = urllib.parse.urlparse(url).hostname or "web"
    subtype = None
    low = raw_title.lower()
    for needle, label in (
        ("high speed", "High Speed"), ("highspeed", "High Speed"),
        ("matte", "Matte"), ("silk", "Silk"), ("basic", "Basic"),
        ("tough", "Tough"), ("support", "Support"),
    ):
        if needle in low:
            subtype = label
            break
    # Emit the same English product pattern as the Open Filament Database:
    # filament_name = "<MATERIAL> [Subtype]", variant_name = colour.
    canonical_name = " ".join(x for x in (material, subtype) if x).strip() or material
    label_parts = [brand, canonical_name]
    label = " ".join(x for x in label_parts if x)
    if color:
        label = (label + " — " + color).strip()
    note = f"EAN: {ean} | Web lookup: {label}"[:480]
    return {
        "gtin": ean,
        "brand": brand,
        "material": material,
        "subtype": subtype,
        "color_name": color,
        "rgba": rgba,
        "effect_type": infer_effect(raw_title, subtype),
        "label_weight": weight,
        "core_weight": 250,
        "cost_per_kg": None,
        "note": note,
        "material_number": mpn,
        "filament_name": canonical_name,
        "variant_name": color,
        "diameter": 1.75 if "1.75" in raw_title else None,
        "article_number": mpn,
        "ofdb_href": None,
        "candidate_url": url,
        "title": canonical_name,
        "source": f"Web search ({host})",
        "needs_review": True,
    }


def _web_lookup_sync(ean):
    queries = [f'"{ean}" filament', f'"{ean}"']
    links = []
    for query in queries:
        encoded = urllib.parse.quote_plus(query)
        for engine in (
            f"https://search.brave.com/search?q={encoded}",
            f"https://html.duckduckgo.com/html/?q={encoded}",
        ):
            try:
                page = _fetch_text(engine)
            except Exception:  # noqa: BLE001
                continue
            found = _extract_links(page)
            if found:
                links = found
                break
        if links:
            break
    if not links:
        return []
    seen_hosts = set()
    checked = 0
    results = []
    for url in links:
        if checked >= 5:
            break
        host = urllib.parse.urlparse(url).hostname or ""
        if not host:
            continue
        checked += 1
        try:
            page = _fetch_text(url, timeout=15)
        except Exception:  # noqa: BLE001
            continue
        suggestion = _suggestion_from_page(ean, url, page)
        if suggestion:
            if host not in seen_hosts or len(results) < 2:
                results.append(suggestion)
                seen_hosts.add(host)
            if len(results) >= 3:
                break

    def score(item):
        value = 0
        if item.get("color_name"):
            value += 3
        if item.get("material_number"):
            value += 2
        if item.get("brand"):
            value += 1
        if item.get("title") and all(ord(ch) < 128 for ch in item["title"]):
            value += 1
        return value

    results.sort(key=score, reverse=True)
    return results


async def _web_lookup(ean):
    cache = await asyncio.to_thread(_read_json_file, WEB_CACHE_FILE, {})
    if not isinstance(cache, dict):
        cache = {}
    entry = cache.get(ean)
    now = time.time()
    if (isinstance(entry, dict) and entry.get("v") == WEB_CACHE_VERSION
            and now - float(entry.get("ts") or 0) < WEB_CACHE_TTL):
        return entry.get("matches") or []
    async with _web_lock:
        entry = cache.get(ean)
        if (isinstance(entry, dict) and entry.get("v") == WEB_CACHE_VERSION
                and time.time() - float(entry.get("ts") or 0) < WEB_CACHE_TTL):
            return entry.get("matches") or []
        try:
            matches = await asyncio.to_thread(_web_lookup_sync, ean)
        except Exception:  # noqa: BLE001
            matches = []
        if matches:
            cache = await asyncio.to_thread(_read_json_file, WEB_CACHE_FILE, {})
            if not isinstance(cache, dict):
                cache = {}
            cache[ean] = {"v": WEB_CACHE_VERSION, "ts": time.time(), "matches": matches}
            await asyncio.to_thread(_write_json_file, WEB_CACHE_FILE, cache)
        return matches


@router.get("/barcode-lookup")
async def barcode_lookup(
    gtin: str = Query(..., description="EAN-13 or UPC-A barcode from the filament box"),
    _: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_UPDATE),
):
    """Resolve a scanned barcode to filament product details."""
    ean13, index_key = normalize_gtin(gtin)

    # 1. Confirmed local alias (fastest, user-verified)
    aliases = await asyncio.to_thread(_load_aliases)
    alias = aliases.get(ean13)
    if isinstance(alias, dict) and isinstance(alias.get("product"), dict):
        product = dict(alias["product"])
        product.setdefault("gtin", ean13)
        product["source"] = "Saved local barcode alias"
        product.setdefault("note", f"EAN: {ean13}")
        return {"gtin": ean13, "found": True, "matches": [product], "database": "Local barcode alias"}

    # 2. Open Filament Database
    index = await _get_gtin_index()
    entries = index.get("codes", {}).get(index_key) or []
    if not entries and index_key != ean13:
        entries = index.get("codes", {}).get(ean13) or []
    matches = []
    for entry in entries[:5]:
        detail = await _variant_detail(entry.get("href"))
        matches.append(build_suggestion(entry, detail))
    if matches:
        return {"gtin": ean13, "found": True, "matches": matches, "database": "Open Filament Database"}

    # 3. Web search fallback (candidate pages must contain the scanned GTIN)
    web_matches = await _web_lookup(ean13)
    if web_matches:
        return {"gtin": ean13, "found": True, "matches": web_matches, "database": "Web search fallback"}
    return {"gtin": ean13, "found": False, "matches": [], "database": "Open Filament Database + web search"}


@router.post("/barcode-alias")
async def save_barcode_alias(
    payload: dict = Body(...),
    _: User | None = RequirePermissionIfAuthEnabled(Permission.INVENTORY_UPDATE),
):
    """Remember a user-confirmed EAN -> product mapping for future scans."""
    ean13, _key = normalize_gtin(payload.get("ean"))
    raw_product = payload.get("product")
    if not isinstance(raw_product, dict):
        raise HTTPException(400, "product is required")
    product = _clean_alias_product(raw_product)
    product["note"] = product.get("note") or f"EAN: {ean13}"
    source = str(payload.get("source") or "Saved local barcode alias")[:200]
    aliases = await asyncio.to_thread(_load_aliases)
    aliases[ean13] = {"product": product, "source": source, "saved_at": time.time()}
    await asyncio.to_thread(_write_json_file, ALIAS_FILE, aliases)
    return {"ean": ean13, "saved": True}
