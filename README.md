# S-Qubed CAD — Rev B7
Offline parametric CAD that runs in the browser (OpenCascade geometry kernel via replicad, three.js viewer). Installable as an app on phone, tablet and desktop.

## Run it
It must be served over http(s); opening index.html from a folder (file://) will not work because the kernel runs in a module worker.
- **GitHub Pages (recommended, gives you the phone install):** create an empty repo, upload everything in this folder, turn on Pages. Open the URL on your phone, wait for "kernel ready", then Add to Home Screen / Install.
- **Local test:** `python -m http.server 8000` in this folder, open http://localhost:8000
First load downloads ~23 MB (the kernel); after that it works with no connection. On iPhone, install to the Home Screen so Safari does not clear saved models.

## What it does
Sketch (rectangle, circle, polygon, slot, polyline; add/cut) → Extrude / Revolve (new, join, cut, intersect) → Mirror, Pattern, Shell → Fillet / Chamfer (pick edges by tapping). Named parameters usable in any number field (e.g. `width/2 + 3`). Timeline with suppress, roll-back, reorder, duplicate, undo/redo. Fillets and chamfers are always kept last: new features are inserted ahead of them. Autosave to the device, .sqcad file save/import, STL and STEP export, volume/mass by material.

## New in Rev B7
- **Lines stay:** drag for one line, or tap point by point. End on the last point, End line, or Done. Lines that meet end to end become a closed shape; the rest stay as lines.
- **Revolve around any line:** a single line beside the shape is used as the axis automatically. Change it with Pick line, or select a line in the sketch and choose Revolve around.
- **Push/pull:** tap a flat face and drag the arrow. Later fillets on that face move with it.
- **Drag handles** on extrude, push/pull, fillet and chamfer. Tap the number to type.
- **View menu** and a **searchable Tools grid** (adds construction line, centre rectangle, polygon).

## New in Rev B6
- **Adaptive tools:** tap a face, edge or sketch and only the actions that fit appear. "Sketch here" works on flat faces square to X, Y or Z.
- **Sketch dimensions:** tap a number on the sketch to type a value or a parameter expression. Solid amber = driving, dashed = free.
- **Sketch constraints:** Select tool, tap points/lines/circles: coincident, horizontal, vertical, parallel, perpendicular, equal, tangent, concentric, fix. Conflicting ones are refused.
- **Drag** points, lines and circles; constraints hold while you drag.
- **Bottom sheet:** tap the handle to open/close, drag to resize, also while drawing.
- **While drawing,** other tabs, feature buttons and the File menu are inactive until Done.

## Known limits
- Edge/face picks are stored by position (tolerance 4 mm); if a change moves the geometry far, re-pick.
- No sketching on angled or curved faces, no arcs or trim yet.
- Push/pull works on flat faces and moves straight out; it does not follow tapered sides.
- No assemblies/mates, no assistant, no textures yet.
- Third-party code keeps its own licences (LICENSE-*.txt).
