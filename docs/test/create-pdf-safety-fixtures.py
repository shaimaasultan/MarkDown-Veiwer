from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, TextStringObject, ArrayObject, NumberObject
root = Path(__file__).parent / "fixtures" / "pdf"
root.mkdir(parents=True, exist_ok=True)
def base():
    w = PdfWriter()
    w.add_blank_page(width=612, height=792)
    return w
def save(w, name):
    with (root / name).open("wb") as f: w.write(f)
save(base(), "plain.pdf")
w = base()
w.encrypt("fixture-password", algorithm="AES-256")
save(w, "encrypted.pdf")
w = base()
w.add_js("app.alert('Fixture only');")
w.add_attachment("example.exe", b"Non-executable fixture data")
from pypdf.annotations import Link
w.add_annotation(0, Link(rect=(30, 600, 220, 625), url="http://example.org/fixture"))
widget = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Widget"),
    NameObject("/FT"): NameObject("/Tx"), NameObject("/T"): TextStringObject("Fixture field"),
    NameObject("/Rect"): ArrayObject([NumberObject(n) for n in (30, 500, 220, 525)])})
w.add_annotation(0, widget)
save(w, "inspection.pdf")