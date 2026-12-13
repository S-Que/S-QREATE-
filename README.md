# S-Qubed CAD — Rev A (mobile-ready core)
Offline parametric CAD that runs in the browser (OpenCascade geometry kernel via replicad, three.js viewer). Installable as an app on phone, tablet and desktop.

## Run it
It must be served over http(s); opening index.html from a folder (file://) will not work because the kernel runs in a module worker.
- **GitHub Pages (recommended, gives you the phone install):** create an empty repo, upload everything in this folder (keep `vendor/` and `icons/`), turn on Pages. Open the URL on your phone, wait for "kernel ready", then Add to Home Screen / Install.
- **Local test:** `python -m http.server 8000` in this folder, open http://localhost:8000
First load downloads ~23 MB (the kernel); after that it works with no connection. On iPhone, install to the Home Screen so Safari does not clear saved models.

## What it does
Sketch (rectangle, circle, polygon, slot, polyline; add/cut) → Extrude / Revolve (new, join, cut, intersect) → Mirror, Pattern, Shell → Fillet / Chamfer (pick edges by tapping). Named parameters usable in any number field (e.g. `width/2 + 3`). Timeline with suppress, roll-back, reorder, duplicate, undo/redo. Fillets and chamfers are always kept last: new features are inserted ahead of them. Autosave to the device, .sqcad file save/import, STL and STEP export, volume/mass by material.

## Known limits (Rev A)
- Sketches are numeric (no finger-drawn lines or constraints yet).
- Edge/face picks are stored by position (tolerance 4 mm); if a change moves the geometry far, re-pick.
- No assemblies/mates, no assistant, no textures yet.
- Third-party code in vendor/ keeps its own licences (LICENSE-*.txt).
