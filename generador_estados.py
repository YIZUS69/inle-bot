# -*- coding: utf-8 -*-
"""
Generador Minimalista de Estados de WhatsApp - Diagnóstico Citopatológico INLE, C.A.
- Paleta armónica con el nuevo logo oficial (Verde Lima #B4FE2E, Coral #F85E56, Grafito #18181B).
- Solo Dólar Oficial B.C.V. (USD) con Fecha Valor oficial obtenida de bcv.org.ve (sin Euro).
- Zona segura WhatsApp Status: 1080x1920 px (contenido limpio entre Y=195 y Y=1640 px).
"""

import os
import sys
import re
import ssl
import json
import urllib.request
import datetime
from PIL import Image, ImageDraw, ImageFont

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
OUTPUT_DIR = os.path.join(BASE_DIR, "estados_hoy")
os.makedirs(OUTPUT_DIR, exist_ok=True)

LOGO_PATH = os.path.join(BASE_DIR, "logo_oficial.png")
if not os.path.exists(LOGO_PATH):
    LOGO_PATH = os.path.join(BASE_DIR, "..", "PAGINA_WEB_INLE", "assets", "logo_oficial.png")

# Paleta Minimalista derivada del nuevo Logo Oficial INLE
COLOR_BG = "#FAFAFA"           # Blanco cálido limpio
COLOR_CARD = "#FFFFFF"         # Tarjeta blanca pura
COLOR_INK = "#18181B"          # Carbón intenso legible
COLOR_MUTED = "#52525B"        # Gris grafito suave
COLOR_SUBTLE = "#E4E4E7"       # Borde sutil minimalista
COLOR_LIMA = "#B4FE2E"         # Verde lima oficial del logo
COLOR_LIMA_DARK = "#365314"    # Verde oliva oscuro (texto legible sobre lima claro)
COLOR_LIMA_SOFT = "#F3FDE2"    # Tinte lima muy suave
COLOR_CORAL = "#F85E56"        # Coral oficial del logo
COLOR_CORAL_DARK = "#991B1B"   # Coral profundo legible
COLOR_CORAL_SOFT = "#FEF2F2"   # Tinte coral muy suave


def get_font(size=36, bold=True):
    """Carga fuentes regulares o negritas limpiamente en Windows y Linux."""
    win_fonts = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
    if os.path.exists(win_fonts):
        candidates = (
            ["segoeuib.ttf", "arialbd.ttf"] if bold else ["segoeui.ttf", "arial.ttf"]
        )
        for cname in candidates:
            p = os.path.join(win_fonts, cname)
            if os.path.exists(p):
                return ImageFont.truetype(p, int(size))

    linux_candidates = (
        [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
        ]
        if bold
        else [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
        ]
    )
    for lp in linux_candidates:
        if os.path.exists(lp):
            try:
                return ImageFont.truetype(lp, int(size))
            except Exception:
                pass

    return ImageFont.load_default()


def formatear_monto_ve(monto):
    parts = f"{float(monto):,.2f}".split(".")
    return f"{parts[0].replace(',', '.')},{parts[1]}"


def _normalizar_fecha_valor_bcv(raw_text, fallback_texto):
    """Convierte 'Martes, 29 Diciembre 2026' a 'Martes, 29 de Diciembre de 2026'."""
    cleaned = " ".join(re.sub(r"<[^>]+>", " ", str(raw_text or "")).split()).strip()
    if not cleaned:
        return fallback_texto
    m = re.match(r"^([A-Za-zÁÉÍÓÚáéíóúñÑ]+,?\s+\d{1,2})\s+(?:de\s+)?([A-Za-zÁÉÍÓÚáéíóú]+)\s+(?:de\s+)?(\d{4})$", cleaned, re.I)
    if m:
        dia_part, mes_part, anio_part = m.groups()
        if "," not in dia_part and " " in dia_part:
            p = dia_part.split(None, 1)
            dia_part = f"{p[0]}, {p[1]}"
        return f"{dia_part.title()} de {mes_part.capitalize()} de {anio_part}"
    return cleaned


def _fetch_text_quick(url, timeout_sec=10):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
    )
    ctx_strict = ssl.create_default_context()
    try:
        resp_ctx = urllib.request.urlopen(req, timeout=timeout_sec, context=ctx_strict)
    except urllib.error.URLError as e:
        if isinstance(getattr(e, "reason", None), ssl.SSLCertVerificationError) and "bcv.org.ve" in url:
            ctx_relaxed = ssl.create_default_context()
            ctx_relaxed.check_hostname = False
            ctx_relaxed.verify_mode = ssl.CERT_NONE
            resp_ctx = urllib.request.urlopen(req, timeout=timeout_sec, context=ctx_relaxed)
        else:
            raise
    except ssl.SSLCertVerificationError:
        if "bcv.org.ve" in url:
            ctx_relaxed = ssl.create_default_context()
            ctx_relaxed.check_hostname = False
            ctx_relaxed.verify_mode = ssl.CERT_NONE
            resp_ctx = urllib.request.urlopen(req, timeout=timeout_sec, context=ctx_relaxed)
        else:
            raise
    with resp_ctx as resp:
        chunks = []
        deadline = datetime.datetime.now().timestamp() + timeout_sec
        while datetime.datetime.now().timestamp() < deadline:
            chunk = resp.read(65536)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8", errors="ignore")


def obtener_tasa_bcv():
    tz_ve = datetime.timezone(datetime.timedelta(hours=-4))
    ahora = datetime.datetime.now(tz_ve)
    dias_semana = {0: "Lunes", 1: "Martes", 2: "Miércoles", 3: "Jueves", 4: "Viernes", 5: "Sábado", 6: "Domingo"}
    meses = {
        1: "Enero", 2: "Febrero", 3: "Marzo", 4: "Abril", 5: "Mayo", 6: "Junio",
        7: "Julio", 8: "Agosto", 9: "Septiembre", 10: "Octubre", 11: "Noviembre", 12: "Diciembre",
    }
    fecha_hoy_texto = f"{dias_semana[ahora.weekday()]}, {ahora.day:02d} de {meses[ahora.month]} de {ahora.year}"

    tasa = {
        "usd": 950.05,
        "fecha": ahora.strftime("%Y-%m-%d"),
        "fecha_texto": fecha_hoy_texto,
    }

    tasa_json_path = os.path.join(BASE_DIR, "ultima_tasa_bcv.json")
    if os.path.exists(tasa_json_path):
        try:
            with open(tasa_json_path, "r", encoding="utf-8") as f:
                saved = json.load(f)
                if saved.get("usd"):
                    tasa["usd"] = float(saved["usd"])
        except Exception:
            pass

    # Fuente 1: BCV oficial directo (USD + Fecha Valor) con límite de tiempo estricto
    bcv_ok = False
    try:
        html = _fetch_text_quick("https://www.bcv.org.ve/", timeout_sec=10)
        m_usd = re.search(r'id="dolar"[\s\S]*?<strong[^>]*>\s*([\d.,]+)\s*</strong>', html)
        if m_usd:
            val = float(m_usd.group(1).replace(".", "").replace(",", "."))
            if val > 50:
                tasa["usd"] = round(val, 2)
                bcv_ok = True
        m_fv = re.search(
            r'Fecha\s+Valor[\s\S]{0,220}?class="date-display-single"[^>]*>([\s\S]*?)</span>',
            html,
            re.I,
        )
        if m_fv:
            tasa["fecha_texto"] = _normalizar_fecha_valor_bcv(m_fv.group(1), fecha_hoy_texto)
        if bcv_ok:
            print(f"[OK] Tasa BCV directa: USD {tasa['usd']} Bs. ({tasa['fecha_texto']})")
    except Exception as e:
        print(f"[BCV Directo] No disponible ({e}), intentando respaldos...")

    # Fuente 2: exchangerate-api
    if not bcv_ok:
        try:
            xr_data = json.loads(_fetch_text_quick("https://api.exchangerate-api.com/v4/latest/USD", timeout_sec=6))
            ves_rate = xr_data.get("rates", {}).get("VES")
            if ves_rate and float(ves_rate) > 50:
                tasa["usd"] = round(float(ves_rate), 2)
                bcv_ok = True
            if bcv_ok:
                print(f"[OK] Tasa respaldo exchangerate-api: USD {tasa['usd']} Bs.")
        except Exception as e:
            print(f"[exchangerate-api] No disponible ({e})")

    # Fuente 3: dolarapi.com
    if not bcv_ok:
        try:
            da_data = json.loads(_fetch_text_quick("https://ve.dolarapi.com/v1/dolares/oficial", timeout_sec=6))
            if da_data.get("promedio"):
                tasa["usd"] = round(float(da_data["promedio"]), 2)
                bcv_ok = True
            if bcv_ok:
                print(f"[OK] Tasa respaldo DolarAPI: USD {tasa['usd']} Bs.")
        except Exception as e:
            print(f"[Aviso] DolarAPI no disponible ({e}). Usando respaldo local.")

    with open(tasa_json_path, "w", encoding="utf-8") as f:
        json.dump(tasa, f, ensure_ascii=False, indent=2)

    return tasa


def get_microscope_watermark(size=(760, 760), opacity=0.06):
    """Marca de agua ultra sutil solo con el trazo del microscopio del logo."""
    if not os.path.exists(LOGO_PATH):
        return None
    try:
        logo = Image.open(LOGO_PATH).convert("RGBA")
        _, _, _, orig_a = logo.split()
        gray = logo.convert("L")
        ink_mask = gray.point(lambda v: 255 if v < 95 else 0)
        ink_alpha = Image.composite(ink_mask, Image.new("L", logo.size, 0), orig_a)
        scaled_alpha = ink_alpha.point(lambda v: int(v * opacity))
        tinted = Image.new("RGBA", logo.size, (24, 24, 27, 255))
        tinted.putalpha(scaled_alpha)
        return tinted.resize(size, Image.Resampling.LANCZOS)
    except Exception:
        return None


def crear_lienzo_minimalista():
    """Lienzo amplio 1080x1920 minimalista con líneas finas bicolor del nuevo logo."""
    img = Image.new("RGBA", (1080, 1920), COLOR_BG)
    draw = ImageDraw.Draw(img)

    # Franjas superiores e inferiores estilizadas con colores del logo
    draw.rectangle([(0, 0), (540, 12)], fill=COLOR_LIMA)
    draw.rectangle([(540, 0), (1080, 12)], fill=COLOR_CORAL)

    draw.rectangle([(0, 1908), (540, 1920)], fill=COLOR_CORAL)
    draw.rectangle([(540, 1908), (1080, 1920)], fill=COLOR_LIMA)
    return img, draw


def dibujar_cabecera_minimalista(img, draw):
    """Logo circular limpio + tipografía minimalista dentro de la zona segura (Y=205..390)."""
    y_logo = 205
    logo_size = 118
    if os.path.exists(LOGO_PATH):
        try:
            logo = Image.open(LOGO_PATH).convert("RGBA").resize((logo_size, logo_size), Image.Resampling.LANCZOS)
            mask = Image.new("L", (logo_size, logo_size), 0)
            ImageDraw.Draw(mask).ellipse((0, 0, logo_size - 1, logo_size - 1), fill=255)
            logo_circ = Image.new("RGBA", (logo_size, logo_size), (0, 0, 0, 0))
            logo_circ.paste(logo, (0, 0), mask)
            r = logo_size // 2 + 5
            draw.ellipse([(540 - r, y_logo), (540 + r, y_logo + r * 2)], fill="#FFFFFF", outline=COLOR_INK, width=3)
            img.paste(logo_circ, (540 - logo_size // 2, y_logo + r - logo_size // 2), logo_circ)
        except Exception:
            pass

    draw.text((540, 352), "INLE, C.A.", fill=COLOR_INK, font=get_font(40, bold=True), anchor="mt")
    draw.text((540, 400), "Diagnóstico Citopatológico · Dra. Aramís Romero", fill=COLOR_MUTED, font=get_font(24, bold=False), anchor="mt")


def _dibujar_logo_whatsapp(draw, cx, cy, r=15):
    """Dibuja un icono limpio de WhatsApp (globo verde con teléfono blanco) centrado en (cx, cy)."""
    wa_green = "#25D366"
    # Globo circular + colita inferior izquierda
    draw.ellipse([(cx - r, cy - r), (cx + r, cy + r)], fill=wa_green)
    draw.polygon([
        (cx - r + 2, cy + r - 3),
        (cx - r - 3, cy + r + 3),
        (cx - 2, cy + r - 1),
    ], fill=wa_green)
    # Aro blanco interior del globo
    ri = r - 3
    draw.ellipse([(cx - ri, cy - ri), (cx + ri, cy + ri)], outline="#FFFFFF", width=2)
    # Auricular de teléfono estilizado en blanco
    draw.arc([(cx - 6, cy - 6), (cx + 6, cy + 6)], start=35, end=215, fill="#FFFFFF", width=3)
    draw.ellipse([(cx - 6, cy - 5), (cx - 2, cy - 1)], fill="#FFFFFF")
    draw.ellipse([(cx + 1, cy + 2), (cx + 5, cy + 6)], fill="#FFFFFF")


def dibujar_pie_minimalista(draw, y_top=1510):
    """Pie discreto y aireado por encima de la barra inferior de WhatsApp."""
    draw.line([(160, y_top), (920, y_top)], fill=COLOR_SUBTLE, width=2)
    draw.text(
        (540, y_top + 24),
        "Av. Bicentenario, Multicentro Profesional, Piso Mzn, Local 03",
        fill=COLOR_MUTED,
        font=get_font(23, bold=False),
        anchor="mt",
    )
    tel_txt = "(0426) 960.18.58"
    tel_font = get_font(28, bold=True)
    bbox = draw.textbbox((0, 0), tel_txt, font=tel_font)
    tw = bbox[2] - bbox[0]
    icon_r = 15
    gap = 12
    total_w = (icon_r * 2) + gap + tw
    start_x = 540 - total_w // 2
    cy = y_top + 76
    _dibujar_logo_whatsapp(draw, start_x + icon_r, cy, r=icon_r)
    draw.text(
        (start_x + (icon_r * 2) + gap, cy),
        tel_txt,
        fill=COLOR_INK,
        font=tel_font,
        anchor="lm",
    )


def dibujar_pildora_titulo(draw, y_top, texto, dot_color=COLOR_CORAL):
    font = get_font(25, bold=True)
    bbox = draw.textbbox((0, 0), texto, font=font)
    tw = bbox[2] - bbox[0]
    pw = tw + 86
    x0 = 540 - pw // 2
    x1 = 540 + pw // 2
    draw.rounded_rectangle([(x0, y_top), (x1, y_top + 52)], radius=26, fill=COLOR_INK)
    draw.ellipse([(x0 + 22, y_top + 19), (x0 + 36, y_top + 33)], fill=dot_color)
    draw.text((540 + 10, y_top + 26), texto, fill="#FFFFFF", font=font, anchor="mm")


# ==============================================================================
# ESTADO 1: TASA OFICIAL BCV (SOLO DÓLAR USD, DISEÑO MINIMALISTA)
# ==============================================================================
def generar_estado_tasa_bcv(tasa):
    img, draw = crear_lienzo_minimalista()
    dibujar_cabecera_minimalista(img, draw)

    dibujar_pildora_titulo(draw, 468, "TASA OFICIAL B.C.V.", dot_color=COLOR_LIMA)

    # Fecha valor oficial
    draw.text(
        (540, 545),
        tasa.get("fecha_texto", ""),
        fill=COLOR_MUTED,
        font=get_font(27, bold=False),
        anchor="mt",
    )

    # Tarjeta central única (espaciosa y sin ruido visual)
    card_top, card_bot = 615, 1070
    draw.rounded_rectangle(
        [(80, card_top), (1000, card_bot)],
        radius=34,
        fill=COLOR_CARD,
        outline=COLOR_SUBTLE,
        width=2,
    )
    # Acento bicolor sutil superior dentro de la tarjeta
    draw.rounded_rectangle([(120, card_top + 22), (535, card_top + 30)], radius=4, fill=COLOR_LIMA)
    draw.rounded_rectangle([(545, card_top + 22), (960, card_top + 30)], radius=4, fill=COLOR_CORAL)

    draw.text(
        (540, card_top + 82),
        "DÓLAR OFICIAL (USD)",
        fill=COLOR_MUTED,
        font=get_font(28, bold=True),
        anchor="mt",
    )

    monto_str = formatear_monto_ve(tasa["usd"])
    font_monto = get_font(126, bold=True)
    font_bs = get_font(50, bold=True)
    w_monto = font_monto.getbbox(monto_str)[2] - font_monto.getbbox(monto_str)[0]
    w_bs = font_bs.getbbox("Bs.")[2] - font_bs.getbbox("Bs.")[0]
    total_w = w_monto + 20 + w_bs
    x_start = 540 - total_w // 2

    draw.text((x_start, card_top + 158), monto_str, fill=COLOR_INK, font=font_monto)
    draw.text((x_start + w_monto + 20, card_top + 228), "Bs.", fill=COLOR_CORAL, font=font_bs)

    draw.line([(200, card_top + 345), (880, card_top + 345)], fill=COLOR_SUBTLE, width=2)
    draw.text(
        (540, card_top + 378),
        "1 USD = Tasa de cambio oficial promedio · BCV",
        fill=COLOR_MUTED,
        font=get_font(25, bold=False),
        anchor="mt",
    )

    # Bloque minimalista de métodos de pago alineado limpiamente en columna centrada
    draw.text(
        (540, 1145),
        "PAGOS A TASA OFICIAL DEL DÍA",
        fill=COLOR_INK,
        font=get_font(26, bold=True),
        anchor="mt",
    )
    metodos = [
        ("Pago Móvil y Transferencias Bancarias", COLOR_LIMA),
        ("Punto de Venta con Tarjeta de Débito", COLOR_CORAL),
        ("Efectivo en Divisas ($) o Bolívares", COLOR_LIMA),
    ]
    font_met = get_font(28, bold=False)
    max_w = max(draw.textbbox((0, 0), m[0], font=font_met)[2] for m in metodos)
    tx = 540 - max_w // 2 + 16
    y_m = 1212
    for label, dot_c in metodos:
        draw.ellipse([(tx - 34, y_m + 10), (tx - 18, y_m + 26)], fill=dot_c)
        draw.text((tx, y_m), label, fill=COLOR_INK, font=font_met)
        y_m += 54

    dibujar_pie_minimalista(draw, y_top=1490)

    out_path = os.path.join(OUTPUT_DIR, "01_TASA_BCV_HOY.png")
    img.save(out_path, "PNG", quality=95)
    print(f"[OK] Generado: {out_path}")
    return out_path


# ==============================================================================
# ESTADO 2: UBICACIÓN Y HORARIO CORRIDO (MINIMALISTA, CIERRE 5:00 PM)
# ==============================================================================
def generar_estado_sede_recepcion():
    img, draw = crear_lienzo_minimalista()
    dibujar_cabecera_minimalista(img, draw)

    dibujar_pildora_titulo(draw, 468, "SEDE Y HORARIO OFICIAL", dot_color=COLOR_CORAL)

    # Tarjeta 1: Dirección limpia
    draw.rounded_rectangle([(80, 560), (1000, 1020)], radius=32, fill=COLOR_CARD, outline=COLOR_SUBTLE, width=2)
    draw.rounded_rectangle([(120, 582), (240, 590)], radius=4, fill=COLOR_LIMA)

    draw.text((120, 618), "UBICACIÓN", fill=COLOR_MUTED, font=get_font(24, bold=True))
    draw.text((120, 658), "Av. Bicentenario · Multicentro Profesional", fill=COLOR_INK, font=get_font(33, bold=True))

    # Destacado coral limpio
    draw.rounded_rectangle([(120, 725), (960, 808)], radius=18, fill=COLOR_CORAL)
    draw.text((540, 767), "PISO MEZZANINA (MZN) · LOCAL 03", fill="#FFFFFF", font=get_font(34, bold=True), anchor="mm")

    draw.text((120, 845), "· Frente a la escalera principal de acceso", fill=COLOR_INK, font=get_font(27, bold=False))
    draw.text((120, 895), "· Cerca del Hosp. Núñez Tovar · Al lado de COBY y MRW", fill=COLOR_MUTED, font=get_font(26, bold=False))
    draw.text((120, 945), "Sector Centro · Maturín, Estado Monagas", fill=COLOR_MUTED, font=get_font(25, bold=False))

    # Tarjeta 2: Horario limpio
    draw.rounded_rectangle([(80, 1065), (1000, 1425)], radius=32, fill=COLOR_CARD, outline=COLOR_SUBTLE, width=2)
    draw.rounded_rectangle([(120, 1087), (240, 1095)], radius=4, fill=COLOR_CORAL)

    draw.text((120, 1122), "HORARIO CORRIDO", fill=COLOR_MUTED, font=get_font(24, bold=True))
    draw.text((120, 1172), "Lunes a Viernes", fill=COLOR_MUTED, font=get_font(27, bold=False))
    draw.text((120, 1210), "8:30 AM – 5:00 PM", fill=COLOR_INK, font=get_font(44, bold=True))
    draw.text((120, 1268), "Abierto al mediodía para muestras e informes", fill=COLOR_LIMA_DARK, font=get_font(25, bold=True))

    draw.line([(120, 1320), (960, 1320)], fill=COLOR_SUBTLE, width=2)
    draw.text((120, 1348), "Sábados: 9:00 AM – 1:00 PM  ·  Domingos cerrado", fill=COLOR_INK, font=get_font(27, bold=False))

    dibujar_pie_minimalista(draw, y_top=1490)

    out_path = os.path.join(OUTPUT_DIR, "02_SEDE_Y_RECEPCION_OFICIAL.png")
    img.save(out_path, "PNG", quality=95)
    print(f"[OK] Generado: {out_path}")
    return out_path


# ==============================================================================
# ESTADO 3: PROCESAMIENTOS Y SERVICIOS (MINIMALISTA Y ESPACIOSO)
# ==============================================================================
def generar_estado_servicios():
    img, draw = crear_lienzo_minimalista()
    dibujar_cabecera_minimalista(img, draw)

    dibujar_pildora_titulo(draw, 468, "SERVICIOS ESPECIALIZADOS", dot_color=COLOR_LIMA)

    draw.rounded_rectangle([(80, 560), (1000, 1315)], radius=32, fill=COLOR_CARD, outline=COLOR_SUBTLE, width=2)
    draw.rounded_rectangle([(120, 582), (535, 590)], radius=4, fill=COLOR_LIMA)
    draw.rounded_rectangle([(545, 582), (960, 590)], radius=4, fill=COLOR_CORAL)

    draw.text((125, 622), "Procesamientos de:", fill=COLOR_MUTED, font=get_font(30, bold=True))

    servicios = [
        ("Citomorfológico", COLOR_LIMA),
        ("Bloques celulares", COLOR_CORAL),
        ("Tipificación de VPH", COLOR_LIMA),
        ("Inmunohistoquímica", COLOR_CORAL),
        ("Citologías", COLOR_LIMA),
        ("Biopsias", COLOR_CORAL),
    ]

    font_item = get_font(45, bold=True)
    y_item = 695
    for idx, (nombre, dot_col) in enumerate(servicios):
        draw.ellipse([(130, y_item + 18), (150, y_item + 38)], fill=dot_col)
        draw.text((178, y_item), nombre, fill=COLOR_INK, font=font_item)
        if idx < len(servicios) - 1:
            draw.line([(130, y_item + 76), (950, y_item + 76)], fill="#F4F4F5", width=2)
        y_item += 96

    # Línea de trayectoria sin caja pesada
    draw.text(
        (540, 1365),
        "ESTAMOS A SU SERVICIO",
        fill=COLOR_INK,
        font=get_font(34, bold=True),
        anchor="mt",
    )
    draw.text(
        (540, 1416),
        "Más de 48.400 casos evaluados  ·  Criterio de especialista",
        fill=COLOR_CORAL_DARK,
        font=get_font(25, bold=True),
        anchor="mt",
    )

    dibujar_pie_minimalista(draw, y_top=1490)

    out_path = os.path.join(OUTPUT_DIR, "03_SERVICIOS_ESPECIALIZADOS.png")
    img.save(out_path, "PNG", quality=95)
    print(f"[OK] Generado: {out_path}")
    return out_path


def generar_todos_los_estados():
    print("=" * 65)
    print(" GENERANDO ESTADOS MINIMALISTAS INLE (1080 x 1920)")
    print(" Diagnóstico Citopatológico INLE, C.A.")
    print("=" * 65)

    tasa = obtener_tasa_bcv()
    rutas = [
        generar_estado_tasa_bcv(tasa),
        generar_estado_sede_recepcion(),
        generar_estado_servicios(),
    ]

    print("\n[ÉXITO] Se generaron los 3 estados oficiales:")
    for r in rutas:
        print(f" -> {r}")
    return rutas


if __name__ == "__main__":
    generar_todos_los_estados()
