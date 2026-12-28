"""Synthetic domestic document examples. The QR is supplied by the test via qrcode."""
from pathlib import Path
import sys
import zlib
from PIL import Image, ImageDraw, ImageFont, PngImagePlugin
import pikepdf as pdf

root = Path(sys.argv[1])
qr = Image.open(root / "qr.png").convert("RGB")
image = Image.new("RGB", (960, 700), "white")
image.paste(qr, (40, 300))
draw = ImageDraw.Draw(image)
font = ImageFont.load_default(size=43)
draw.text((50, 40), "person@example.org", font=font, fill="black")
draw.text((50, 120), "NIK 1234567890123456", font=font, fill="black")
draw.rectangle((780, 610, 900, 660), fill="red")
data = PngImagePlugin.PngInfo()
data.add_text("Author", "private-test")
image.save(root / "scan.png", pnginfo=data)
meta = Image.Exif()
meta[34853] = {1: "N", 2: (10, 30, 0), 3: "E", 4: (20, 10, 0)}
meta[315] = "private-test"
image.save(root / "gps.jpg", exif=meta)
meta[274] = 6
image.save(root / "rotated.jpg", exif=meta)
Image.new("RGBA", (300, 400), (40, 60, 80, 100)).save(root / "alpha.png", pnginfo=data)
Image.new("RGB", (100, 100), "red").save(root / "animated.png", save_all=True,
    append_images=[Image.new("RGB", (100, 100), "green")])
(root / "bad.pdf").write_bytes(b"bad document")

for name in ["doc", "attachment", "signed", "locked", "long"]:
    with pdf.new() as doc:
        doc.docinfo["/Author"] = "private-test"
        with doc.open_metadata(set_pikepdf_as_editor=False, update_docinfo=False) as xmp:
            xmp["dc:description"] = "private-test"
        page = doc.add_blank_page(page_size=(480, 350))
        page.Resources = pdf.Dictionary(Font=pdf.Dictionary(F1=pdf.Dictionary(
            Type=pdf.Name.Font, Subtype=pdf.Name.Type1, BaseFont=pdf.Name.Helvetica)))
        page.Contents = doc.make_stream(b"BT /F1 22 Tf 25 295 Td (person@example.org) Tj ET\n"
            b"BT /F1 22 Tf 25 250 Td (NIK 1234567890123456) Tj ET\n"
            b"1 0 0 rg 400 20 50 22 re f")
        page.Annots = [doc.make_indirect(pdf.Dictionary(Type=pdf.Name.Annot, Subtype=pdf.Name.Text,
                        Rect=[15, 15, 35, 35], Contents="private-comment"))]
        second = doc.add_blank_page(page_size=(480, 350))
        second.Resources = pdf.Dictionary(XObject=pdf.Dictionary(Q=doc.make_stream(
            zlib.compress(qr.tobytes()), Type=pdf.Name.XObject, Subtype=pdf.Name.Image, Width=qr.width,
            Height=qr.height, ColorSpace=pdf.Name.DeviceRGB, BitsPerComponent=8, Filter=pdf.Name.FlateDecode)))
        second.Contents = doc.make_stream(b"q 160 0 0 160 20 20 cm /Q Do Q")
        if name == "attachment":
            doc.attachments["secret.txt"] = b"private-attachment"
        if name == "long":
            for _ in range(5):
                doc.add_blank_page()
        if name == "signed":
            doc.Root.AcroForm = pdf.Dictionary(Fields=[doc.make_indirect(pdf.Dictionary(
                FT=pdf.Name.Sig, V=pdf.Dictionary(ByteRange=[0, 12, 18, 9])))])
        doc.save(root / (name+".pdf"), encryption=pdf.Encryption(owner="test",user="test") if name == "locked" else False)

drawing = Image.new("L", (400, 420), 80)
pen = ImageDraw.Draw(drawing)
pen.ellipse((55, 30, 345, 395), fill=210, outline=30, width=5)
for x in [160, 240]:
    pen.ellipse((x-15, 150, x+15, 178), fill=255, outline=25, width=3)
    pen.ellipse((x-11, 152, x+11, 177), fill=30)
    pen.arc((x-32, 122, x+32, 155), 180, 360, fill=30, width=6)
pen.line([(200, 174), (184, 237), (215, 237)], fill=90, width=5)
pen.arc((135, 229, 265, 305), 5, 175, fill=30, width=8)
drawing.save(root / "drawing.png")
Image.new("RGB", (4000, 3000), "white").save(root / "large.jpg")
