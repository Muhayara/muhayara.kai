"""Local-only privacy checks. Return counts and rectangles, never OCR text or QR payloads."""
import json
import math
import os
import re
import resource
import subprocess
import sys
import zlib
from contextlib import closing

MB = 1024 * 1024
os.umask(0o077)
for key, limit in ((resource.RLIMIT_AS, 560 * MB), (resource.RLIMIT_CPU, 40),
                   (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 30 * MB)):
    soft, hard = resource.getrlimit(key)
    resource.setrlimit(key, (limit if soft < 0 else min(soft, limit), hard))

try:
    import cv2 as cv
    import numpy as np
    import pikepdf as pdf
    import pypdfium2 as renderer
    from PIL import Image, ImageOps, ImageDraw
except (ImportError, OSError):
    print('{"error":"dependency"}')
    sys.exit(0)

cv.setNumThreads(1)
cv.ocl.setUseOpenCL(False)
Image.MAX_IMAGE_PIXELS = 12_000_000
face = cv.CascadeClassifier(cv.data.haarcascades + "haarcascade_frontalface_default.xml")
patterns = {
    "email": re.compile(r"[\w.+-]+@[\w.-]+\.[a-z]{2,}", re.I),
    "identity": re.compile(r"(?<!\d)(?:\d[ -]?){15}\d(?!\d)|\b(?:NIK|NPWP|PASPOR|KTP|SIM)\s*[:#-]?\s*[A-Z]?\d[\d.-]{4,}", re.I),
}


class Reject(Exception):
    pass


def ensure(ok, code="invalid"):
    if not ok:
        raise Reject(code)


def blank():
    return dict(pages=1, signed=False, metadata=0, gps=0, comments=0, attachments=0,
                textPages=0, email=0, identity=0, qr=0, face=0, ocrSkipped=0, areas=[])


def add_area(report, kind, page, rect, size):
    if len(report["areas"]) >= 24:
        return
    w, h = size
    x, y, right, bottom = rect
    # Round outwards. Leave a margin around imprecise detection boxes.
    coords = [max(0, math.floor(x*100/w)-1), max(0, math.floor(y*100/h)-1),
              min(100, math.ceil(right*100/w)+1), min(100, math.ceil(bottom*100/h)+1)]
    if coords[0] < coords[2] and coords[1] < coords[3]:
        report["areas"].append([kind, page, *coords])


def ocr_lines(gray):
    # Use pipes only. No searchable text or images in worker files or arguments.
    image = cv.imencode(".png", gray)[1].tobytes()
    result = subprocess.run(["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "6", "tsv"],
                            input=image, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=6, check=True)
    lines = {}
    for row in result.stdout.decode("utf-8", "replace").splitlines()[1:]:
        parts = row.split("\t", 11)
        if len(parts) == 12 and parts[0] == "5" and parts[11].strip():
            x, y, w, h = map(int, parts[6:10])
            lines.setdefault(tuple(parts[1:5]), []).append((parts[11], (x, y, x+w, y+h)))
    return lines.values()


def scan(image, report, page, native=""):
    view = image.convert("L")
    view.thumbnail((1700, 2000))
    gray = np.asarray(view)
    try:
        lines = ocr_lines(gray)
    except (OSError, subprocess.SubprocessError, ValueError):
        lines = []
        report["ocrSkipped"] += 1
    for kind, pattern in patterns.items():
        seen = 0
        for words in lines:
            line = " ".join(word for word, _ in words)
            for match in pattern.finditer(line):
                pos, boxes = 0, []
                for word, box in words:
                    if pos < match.end() and pos+len(word) > match.start():
                        boxes.append(box)
                    pos += len(word)+1
                if boxes:
                    seen += 1
                    coords = list(zip(*boxes))
                    add_area(report, kind, page, (min(coords[0]), min(coords[1]),
                             max(coords[2]), max(coords[3])), view.size)
        # OCR and the text layer may represent the same entries. Never double-count both.
        report[kind] += max(seen, len(pattern.findall(native)))
    detector = cv.QRCodeDetector()
    ok, points = detector.detectMulti(gray)
    if not ok:
        ok, points = detector.detect(gray)
    if ok:
        for quad in points:
            x, y, w, h = cv.boundingRect(quad)
            report["qr"] += 1
            add_area(report, "qr", page, (x, y, x+w, y+h), view.size)
    ensure(not face.empty(), "dependency")
    view.thumbnail((800, 800))
    faces = face.detectMultiScale(cv.equalizeHist(np.asarray(view)), 1.12, 5, minSize=(32, 32))
    report["face"] += len(faces)
    for x, y, w, h in faces:
        add_area(report, "face", page, (x-w*.12, y-h*.22, x+w*1.12, y+h*1.15), view.size)


def regions(areas, page, size):
    w, h = size
    for p, x, y, right, bottom in areas:
        if p == page:
            yield (x*w//100, y*h//100, (right*w+99)//100, (bottom*h+99)//100)


def paint(image, areas, page):
    draw = ImageDraw.Draw(image)
    for x, y, right, bottom in regions(areas, page, image.size):
        draw.rectangle((x, y, right-1, bottom-1), fill="black")


def verify_pixels(image, areas, page):
    for rect in regions(areas, page, image.size):
        ensure(image.crop(rect).getbbox() is None, "verify")


def on_white(image):
    if "A" in image.getbands() or "transparency" in image.info:
        rgba = image.convert("RGBA")
        rgb = Image.new("RGB", image.size, "white")
        rgb.paste(rgba, mask=rgba.getchannel("A"))
        return rgb
    return image.convert("RGB")


def photo(mode, source, dest, areas):
    info = blank()
    with Image.open(source, formats=["JPEG", "PNG"]) as raw:
        ensure(getattr(raw, "n_frames", 1) == 1)
        ensure(raw.width * raw.height <= 12_000_000
               and max(raw.size) <= 16000, "size")
        ensure(all(a[0] == 1 for a in areas), "page")
        raw.load()
        exif = raw.getexif()
        info["metadata"] = len(exif) + len(getattr(raw, "text", {})) + int("icc_profile" in raw.info)
        info["gps"] = int(34853 in exif or any("gps" in k.lower() or
            ("xmp" in k.lower() and "gps" in str(v).lower()) for k, v in raw.info.items()))
        ImageOps.exif_transpose(raw, in_place=True)
        if mode == "check":
            scan(on_white(raw), info, 1)
            return info
        if mode == "metadata" and ("A" in raw.getbands() or "transparency" in raw.info):
            image = raw.convert("RGBA")
        else:
            image = on_white(raw)
    image.info.clear()
    paint(image, areas, 1)
    image.save(dest, format="PNG")
    size = image.size
    image.close()
    info = blank()
    with Image.open(dest, formats=["PNG"]) as check:
        check.load()
        ensure(check.size == size and not check.info and not check.getexif(), "verify")
        verify_pixels(check, areas, 1)
        scan(on_white(check), info, 1)
    return info


def inspect_pdf(doc, report, strip=False):
    ensure(not doc.is_encrypted, "encrypted")
    ensure(1 <= len(doc.pages) <= 6, "pages")
    report["pages"] = len(doc.pages)
    report["comments"] = sum(len(p.obj.get("/Annots", [])) for p in doc.pages)
    report["attachments"] = len(doc.attachments)
    report["metadata"] = int("/Info" in doc.trailer)
    if strip and "/Info" in doc.trailer:
        del doc.trailer["/Info"]
    stack = list(doc.objects)
    interactive = False
    for _ in range(100000):
        if not stack:
            return interactive
        obj = stack.pop()
        if isinstance(obj, pdf.Array):
            children = obj
        elif isinstance(obj, (pdf.Dictionary, pdf.Stream)):
            if ("/ByteRange" in obj or "/SigFlags" in obj or obj.get("/FT") == pdf.Name.Sig
                    or obj.get("/Type") in (pdf.Name.Sig, pdf.Name.DocTimeStamp)):
                report["signed"] = True
            if any(key in obj for key in ("/JavaScript", "/JS", "/XFA", "/AA", "/AcroForm", "/OpenAction",
                                          "/EmbeddedFiles", "/EF", "/RichMediaContent")) or obj.get("/S") in (
                    pdf.Name.Launch, pdf.Name.GoToR, pdf.Name.SubmitForm, pdf.Name.ImportData):
                interactive = True
            if obj.get("/Subtype") == pdf.Name.Image:
                ensure(0 < int(obj.Width) * int(obj.Height) <= 24000000, "size")
            if isinstance(obj, pdf.Stream):
                ensure("/F" not in obj, "active")
            if "/Metadata" in obj:
                report["metadata"] += 1
                data = obj.Metadata.read_bytes().lower()
                report["gps"] += int(b"gpslatitude" in data or b"gpslongitude" in data)
                if strip:
                    del obj["/Metadata"]
            children = (value for _, value in obj.items())
        else:
            continue
        stack.extend(v for v in children if isinstance(v, pdf.Object) and not v.is_indirect)
    raise Reject("size")


def raster_page(page):
    width, height = page.get_size()
    ensure(3 <= min(width, height) and max(width, height) <= 14400, "size")
    scale = min(2, 2100/max(width, height))
    with closing(page.render(scale=scale, draw_annots=True, may_draw_forms=False)) as bitmap:
        return bitmap.to_pil().convert("RGB")


def append_image(doc, image, width, height):
    # Start with a new page and a single lossless RGB stream. Copy no source objects.
    page = doc.add_blank_page(page_size=(width, height))
    frame = doc.make_stream(zlib.compress(image.tobytes(), 3), Type=pdf.Name.XObject,
                            Subtype=pdf.Name.Image, Width=image.width, Height=image.height,
                            ColorSpace=pdf.Name.DeviceRGB, BitsPerComponent=8, Filter=pdf.Name.FlateDecode)
    page.Resources = pdf.Dictionary(XObject=pdf.Dictionary(Frame=frame))
    page.Contents = doc.make_stream(f"q {width:.6f} 0 0 {height:.6f} 0 0 cm /Frame Do Q".encode())


def scan_pdf(path, info, areas):
    with renderer.PdfDocument(path) as rendered:
        ensure(len(rendered) == info["pages"], "verify")
        for i in range(len(rendered)):
            with closing(rendered[i]) as page:
                with closing(page.get_textpage()) as text:
                    ensure(text.count_chars() <= 200000, "size")
                    if areas:
                        ensure(text.count_chars() == 0, "verify")
                    native = text.get_text_bounded()
                if native.strip():
                    info["textPages"] += 1
                with raster_page(page) as image:
                    scan(image, info, i+1, native)


def document(mode, source, dest, areas):
    info = blank()
    with pdf.open(source, attempt_recovery=False) as doc:
        interactive = inspect_pdf(doc, info, mode == "metadata")
        ensure(all(a[0] <= info["pages"] for a in areas), "page")
        if mode == "check":
            scan_pdf(source, info, [])
            return info
        ensure(not info["signed"], "signed")
        if mode == "metadata":
            ensure(not interactive and not info["attachments"], "active")
            doc.save(dest, fix_metadata_version=False, preserve_pdfa=False)
    if mode == "mask":
        with renderer.PdfDocument(source) as rendered, pdf.new() as clean:
            ensure(len(rendered) == info["pages"], "invalid")
            for i in range(len(rendered)):
                with closing(rendered[i]) as page, raster_page(page) as image:
                    paint(image, areas, i+1)
                    append_image(clean, image, *page.get_size())
            clean.save(dest, fix_metadata_version=False)
    result = blank()
    with pdf.open(dest, attempt_recovery=False) as check:
        active = inspect_pdf(check, result)
        ensure(not active and not result["metadata"] and not result["attachments"]
               and result["pages"] == info["pages"] and not check.check_pdf_syntax(), "verify")
        if areas:
            ensure(not result["comments"], "verify")
            for i, page in enumerate(check.pages):
                frame = page.Resources.XObject.Frame
                with Image.frombytes("RGB", (int(frame.Width), int(frame.Height)), frame.read_bytes()) as pixels:
                    verify_pixels(pixels, areas, i+1)
    scan_pdf(dest, result, areas)
    return result


def main():
    mode, kind, source, dest, raw = sys.argv[1:]
    areas = json.loads(raw)
    ensure(mode in ("check", "metadata", "mask") and kind in ("image", "pdf"))
    ensure((mode == "mask") == bool(areas) and len(areas) <= 24)
    for area in areas:
        page, x, y, right, bottom = area
        ensure(all(type(v) is int for v in area) and 1 <= page <= 6 and 0 <= x < right <= 100 and 0 <= y < bottom <= 100)
    ensure(0 < os.path.getsize(source) <= 15*MB, "size")
    result = (photo if kind == "image" else document)(mode, source, dest, areas)
    if mode != "check":
        ensure(0 < os.path.getsize(dest) <= 30*MB, "size")
    return result


try:
    print(json.dumps(main()))
except Reject as e:
    print(json.dumps({"error": str(e)}))
except pdf.PasswordError:
    print('{"error":"encrypted"}')
except (MemoryError, Image.DecompressionBombError):
    print('{"error":"size"}')
except Exception:
    print('{"error":"invalid"}')
