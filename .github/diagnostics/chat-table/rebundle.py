from pathlib import Path
from sys import argv
from zipfile import ZipFile

source, bundle, target = map(Path, argv[1:])
entry_name = 'assets/index.android.bundle'
with ZipFile(source) as src, ZipFile(target, 'w') as dst:
    assert entry_name in src.namelist()
    assert any(name.startswith('lib/x86_64/') for name in src.namelist())
    for entry in src.infolist():
        if entry.filename.upper().startswith('META-INF/') and entry.filename.upper().endswith(('.RSA', '.SF', '.DSA', '.EC', 'MANIFEST.MF')):
            continue
        dst.writestr(entry, bundle.read_bytes() if entry.filename == entry_name else src.read(entry))
