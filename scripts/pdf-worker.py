"""Isolated, bounded local PDF operations. Only structured results leave this process."""
import io
import json
import os
import resource
import sys
from contextlib import ExitStack

MB = 1024 * 1024
os.umask(0o077)
for key, maximum in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_CPU, 35),
                     (resource.RLIMIT_AS, 512 * MB), (resource.RLIMIT_FSIZE, 31 * MB)):
    soft, hard = resource.getrlimit(key)
    resource.setrlimit(key, (maximum if soft < 0 else min(soft, maximum), hard))

try:
    import pikepdf as pdf
    from PIL import Image, ImageOps
except ImportError:
    print(json.dumps({"error": "dependency"}))
    sys.exit(0)

Image.MAX_IMAGE_PIXELS = 24_000_000


class Rejected(Exception):
    pass


def check_pixels(width, height, total):
    if width < 1 or height < 1:
        raise Rejected("invalid")
    if width * height > Image.MAX_IMAGE_PIXELS or total + width * height > 100_000_000:
        raise Rejected("pixels")
    return total + width * height


def check_objects(doc):
    """Inspect indirect objects once, including nested direct dictionaries and object streams."""
    stack = list(doc.objects)
    pixels = 0
    interactive = False
    for _ in range(200_000):
        if not stack:
            if interactive:
                raise Rejected("interactive")
            return pixels
        obj = stack.pop()
        if isinstance(obj, pdf.Array):
            children = obj
        elif isinstance(obj, (pdf.Dictionary, pdf.Stream)):
            if ("/ByteRange" in obj or "/SigFlags" in obj or obj.get("/FT") == pdf.Name.Sig
                    or obj.get("/Type") in (pdf.Name.Sig, pdf.Name.DocTimeStamp)):
                raise Rejected("signed")
            if (any(k in obj for k in ("/AcroForm", "/XFA", "/JS", "/JavaScript", "/AA",
                                       "/EmbeddedFiles", "/EF", "/RichMediaContent"))
                    or ("/OpenAction" in obj and isinstance(obj.OpenAction, pdf.Dictionary)
                        and obj.OpenAction.get("/S") != pdf.Name.GoTo)
                    or obj.get("/Subtype") in (pdf.Name.Widget, pdf.Name.FileAttachment, pdf.Name.RichMedia)
                    or obj.get("/S") in (pdf.Name.Launch, pdf.Name.JavaScript, pdf.Name.SubmitForm,
                                         pdf.Name.ImportData, pdf.Name.GoToR, pdf.Name.GoToE)
                    or isinstance(obj, pdf.Stream) and "/F" in obj):
                interactive = True
            if obj.get("/Subtype") == pdf.Name.Image:
                pixels = check_pixels(int(obj.Width), int(obj.Height), pixels)
            children = (value for _, value in obj.items())
        else:
            continue
        stack.extend(value for value in children if isinstance(value, pdf.Object) and not value.is_indirect)
    raise Rejected("resource")


def validate(doc):
    if doc.is_encrypted:
        raise Rejected("encrypted")
    if not 1 <= len(doc.pages) <= 100:
        raise Rejected("pages")
    pixels = check_objects(doc)
    for page in doc.pages:
        x, y, right, top = map(float, page.mediabox)
        if not (0 < right - x <= 14400 and 0 < top - y <= 14400):
            raise Rejected("invalid")
    if doc.check_pdf_syntax() or doc.get_warnings():
        raise Rejected("invalid")
    return pixels


def add_photo(doc, path, total):
    with Image.open(path, formats=["JPEG", "PNG", "WEBP"]) as photo:
        if getattr(photo, "n_frames", 1) != 1:
            raise Rejected("invalid")
        total = check_pixels(*photo.size, total)
        photo.load()
        if doc is None:
            return total
        ImageOps.exif_transpose(photo, in_place=True)
        photo.thumbnail((3000, 3000), Image.Resampling.LANCZOS)
        # Fit A4 in the image's own orientation. Flatten transparent regions on paper white.
        if photo.mode in ("RGBA", "LA", "PA") or "transparency" in photo.info:
            rgba = photo.convert("RGBA")
            rgb = Image.new("RGB", photo.size, "white")
            rgb.paste(rgba, mask=rgba.getchannel("A"))
        else:
            rgb = photo.convert("RGB")
        width, height = rgb.size
        pw, ph = (842, 595) if width > height else (595, 842)
        scale = min(pw / width, ph / height)
        w, h = width * scale, height * scale
        jpeg = io.BytesIO()
        rgb.save(jpeg, "JPEG", quality=90, subsampling=0)
        image = doc.make_stream(jpeg.getvalue(), Type=pdf.Name.XObject, Subtype=pdf.Name.Image,
                                Width=width, Height=height, ColorSpace=pdf.Name.DeviceRGB,
                                BitsPerComponent=8, Filter=pdf.Name.DCTDecode)
        page = doc.add_blank_page(page_size=(pw, ph))
        page.Resources = pdf.Dictionary(XObject=pdf.Dictionary(Photo=image))
        transform = f"{w:.5f} 0 0 {h:.5f} {(pw-w)/2:.5f} {(ph-h)/2:.5f}"
        page.Contents = doc.make_stream(f"q {transform} cm /Photo Do Q".encode("ascii"))
        return total


def optimize_photos(doc):
    changed = False
    for obj in doc.objects:
        if not isinstance(obj, pdf.Stream) or obj.get("/Subtype") != pdf.Name.Image:
            continue
        # ReportLab and other writers can wrap JPEG streams in ASCII85 or Flate.
        filters = obj.get("/Filter")
        chain = list(filters) if isinstance(filters, pdf.Array) else [filters]
        supported = (pdf.Name.FlateDecode, pdf.Name.DCTDecode, None)
        if not ((len(chain) == 1 and chain[0] in supported)
                or (len(chain) == 2 and chain[0] in (pdf.Name.ASCII85Decode, pdf.Name.FlateDecode)
                    and chain[1] == pdf.Name.DCTDecode)):
            continue
        # Only recompress plain, opaque 8-bit photos. Keep masks, line art and color profiles.
        if (obj.get("/ColorSpace") not in (pdf.Name.DeviceRGB, pdf.Name.DeviceGray)
                or obj.get("/BitsPerComponent") != 8 or int(obj.get("/Length", 0)) < 65536
                or any(k in obj for k in ("/SMask", "/Mask", "/ImageMask", "/Decode"))):
            continue
        try:
            with pdf.PdfImage(obj).as_pil_image() as photo:
                if photo.mode not in ("RGB", "L") or photo.size != (int(obj.Width), int(obj.Height)):
                    continue
                if photo.getcolors(32 if photo.mode == "L" else 256) is not None:
                    continue
                buf = io.BytesIO()
                photo.save(buf, "JPEG", quality=82, optimize=True)
                if buf.tell() < int(obj.Length) * 0.9:
                    obj.write(buf.getvalue(), filter=pdf.Name.DCTDecode)
                    changed = True
        except (ValueError, NotImplementedError, OSError, pdf.PdfError):
            continue
    return changed


def save(doc, output):
    doc.save(output, compress_streams=True, recompress_flate=True,
             object_stream_mode=pdf.ObjectStreamMode.generate, fix_metadata_version=False)
    if os.path.getsize(output) > 30 * MB:
        raise Rejected("size")
    with pdf.open(output, attempt_recovery=False) as check:
        validate(check)
        if len(check.pages) != len(doc.pages):
            raise Rejected("invalid")


def process(mode, output, *paths):
    if not 1 <= len(paths) <= 10 or sum(map(os.path.getsize, paths)) > 30 * MB:
        raise Rejected("size")
    optimized = False
    total = 0
    with ExitStack() as stack:
        if mode in ("photo", "create"):
            doc = stack.enter_context(pdf.new()) if mode == "create" else None
            for path in paths:
                total = add_photo(doc, path, total)
            pages = len(paths)
            if doc is not None:
                save(doc, output)
        else:
            pages = 0
            merged = stack.enter_context(pdf.new()) if mode == "merge" else None
            for path in paths:
                with open(path, "rb") as f:
                    if f.read(5) != b"%PDF-":
                        raise Rejected("invalid")
                doc = stack.enter_context(pdf.open(path, attempt_recovery=False))
                total += validate(doc)
                pages += len(doc.pages)
                if pages > 100:
                    raise Rejected("pages")
                if total > 100_000_000:
                    raise Rejected("pixels")
                if merged is not None:
                    merged.pages.extend(doc.pages)
            if merged is not None:
                save(merged, output)
            elif mode == "compress":
                save(doc, output)
                if os.path.getsize(output) > os.path.getsize(paths[0]) * 0.9:
                    optimized = optimize_photos(doc)
                    if optimized:
                        save(doc, output)
            elif mode != "inspect":
                raise Rejected("invalid")
        return {"pages": pages, "pixels": total, "optimized": optimized}


try:
    result = process(*sys.argv[1:])
except Rejected as err:
    result = {"error": str(err)}
except pdf.PasswordError:
    result = {"error": "encrypted"}
except Image.DecompressionBombError:
    result = {"error": "pixels"}
except MemoryError:
    result = {"error": "resource"}
except Exception:
    result = {"error": "invalid"}
print(json.dumps(result))
