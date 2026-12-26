# S-Qubed CAD — Rev B8.01
Offline parametric CAD that runs in the browser (OpenCascade geometry kernel via replicad, three.js viewer). Installable as an app on phone, tablet and desktop.

## Run it
It must be served over http(s); opening index.html from a folder (file://) will not work because the kernel runs in a module worker.
- **GitHub Pages (recommended, gives you the phone install):** create an empty repo, upload everything in this folder, turn on Pages. Open the URL on your phone, wait for "kernel ready", then Add to Home Screen / Install.
- **Local test:** `python -m http.server 8000` in this folder, open http://localhost:8000
First load downloads ~23 MB (the kernel); after that it works with no connection. On iPhone, install to the Home Screen so Safari does not clear saved models.

## What it does
Sketch (rectangle, circle, polygon, slot, polyline; add/cut) → Extrude / Revolve (new, join, cut, intersect) → Mirror, Pattern, Shell → Fillet / Chamfer (pick edges by tapping). Named parameters usable in any number field (e.g. `width/2 + 3`). Timeline with suppress, roll-back, reorder, duplicate, undo/redo. Fillets and chamfers are always kept last: new features are inserted ahead of them. Autosave to the device, .sqcad file save/import, STL and STEP export, volume/mass by material.

## New in Rev B8.01
- **Motion tab:** join two bodies so one turns or slides, tap a hole, round edge, cylinder, straight edge or flat face for the axis, set limits, then drag the slider or press play. Joints chain, and "Fixed together" lets one body ride on another.
- **Check here** compares every pair of bodies in the current pose and shows the overlap in red. **Check travel** steps one joint from limit to limit and reports where each clash starts and ends.
- Joints only pose the model while the Motion tab is open. Modelling, STL and STEP always use the original positions.
- Revisions now go up by 0.01. The File menu shows the revision that is running.

## New in Rev B8
- **Import STEP:** File > Import STEP, the Import STEP button, or drop a file on the view. Each solid becomes a body you can sketch on, cut, push/pull and fillet. The file is stored on the device and travels inside a saved .sqcad.
- **Arc tool:** tap or drag the two ends, then tap where the arc passes. Dimension its radius; tangent, equal and concentric work on arcs.
- **Trim:** press on a line, arc or circle; the red piece is what goes. Rectangles, slots and polygons split into separate lines when trimmed.
- Example bracket corrected: its wall now sits on the base (before, the two only touched along an edge).
- Lines and arcs that meet end to end become one closed shape. Unchanged bodies are no longer re-meshed, so large imports stay responsive.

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
- No sketching on angled or curved faces, no spline yet.
- Push/pull works on flat faces and moves straight out; it does not follow tapered sides.
- Set an import's move and turn values before adding fillets or cuts: later features find their edges by position and can lose them if the import moves.
- Imported STEP has no feature history, colours or part names; files with only surfaces are refused.
- Motion: one joint per moving body, no gears or linked joints. Check travel moves one joint at a time in steps (5° or 1/30 of a slide), so a brief touch between steps can be missed. Overlaps under 0.05 mm³ count as touching.
- No mates that position parts, no assistant, no textures yet.
- Third-party code keeps its own licences (LICENSE-*.txt).
