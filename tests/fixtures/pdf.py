"""Synthetic local files for the command tests. No third-party documents."""
from pathlib import Path
import base64
import sys
import pikepdf as p
from PIL import Image

root = Path(sys.argv[1])
for case in ("first", "second", "signed", "form", "active", "locked", "many", "wide", "empty-pass"):
    with p.new() as doc:
        for _ in range(101 if case == "many" else 1):
            page = doc.add_blank_page(page_size=(612, 792))
            page.Resources = p.Dictionary(Font=p.Dictionary(F1=p.Dictionary(
                Type=p.Name.Font, Subtype=p.Name.Type1, BaseFont=p.Name.Helvetica)))
            page.Contents = doc.make_stream(
                f"BT /F1 18 Tf 40 730 Td ({case}) Tj ET\n".encode() + b"% padding\n" * 200)
        if case == "wide":
            doc.pages.extend([doc.pages[0]] * 99)
        if case == "signed":
            doc.Root.AcroForm = p.Dictionary(Fields=p.Array([doc.make_indirect(
                p.Dictionary(FT=p.Name.Sig, V=p.Dictionary(ByteRange=p.Array([0, 12, 18, 9]))))]))
        if case == "form":
            doc.Root.AcroForm = p.Dictionary(Fields=p.Array())
        if case == "active":
            doc.Root.OpenAction = p.Dictionary(S=p.Name.JavaScript, JS="unused")
        if case in ("locked", "empty-pass"):
            doc.save(root / (case + ".pdf"), encryption=p.Encryption(owner="example", user="x" if case == "locked" else ""))
        else:
            doc.save(root / (case + ".pdf"), compress_streams=False)
Image.new("RGBA", (123, 300), (255, 0, 0, 120)).save(root / "portrait.png")
Image.new("RGB", (320, 150), "green").save(root / "landscape.jpg")
Image.merge("RGB", tuple(Image.effect_noise((800, 600), 80) for _ in range(3))).save(root / "noise.pdf", quality=99)
with p.open(root / "noise.pdf") as doc:
    for obj in doc.objects:
        if isinstance(obj, p.Stream) and obj.get("/Subtype") == p.Name.Image:
            obj.write(base64.a85encode(obj.read_raw_bytes()) + b"~>",
                      filter=p.Array([p.Name.ASCII85Decode, p.Name.DCTDecode]))
    doc.save(root / "wrapped.pdf")
(root / "fake.pdf").write_text("<!doctype html>")
(root / "broken.pdf").write_bytes((root / "first.pdf").read_bytes()[:100])

exif = Image.Exif()
exif[274] = 6
Image.new("RGB", (100, 200), "red").save(root / "rotated.jpg", exif=exif)
Image.new("RGB", (20, 20), "green").save(
    root / "animated.png", save_all=True, append_images=[Image.new("RGB", (20, 20), "blue")])
