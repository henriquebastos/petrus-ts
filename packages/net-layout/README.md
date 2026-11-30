# 1 Automatic layout

`layoutNet` accepts a display graph and returns node positions, directed arc routes, and arc-label positions.
It uses ELK's layered algorithm with a fixed seed. It handles cycles, parallel arcs, and disconnected nodes.
The graph stays unchanged. This package has no React or runtime dependency.

The default shapes are 50-unit places and 20-by-50-unit transitions. Names appear below the shapes.
These sizes match the default React renderer. A host with other shapes can supply its own layout instead.

A layer is as wide as its longest name, estimated at 6.5 units for each character, plus 36 units.
Arc routes are polylines: straight segments at any angle. ELK gets no arc labels, because each label takes room
between two layers and made a net of 13 layers about 2,200 units wide.

The position of an arc's inscription is the point halfway along its route, when no node's shape or name would
hide the text there. Otherwise, as on an arc shorter than its inscription, the position is beside the arc: at the
nearest distance, in steps of 6 units up to 90, where the inscription is clear of every node, the upper side first.
Beside a vertical arc the first side is the right of an arc that runs down and the left of one that runs up.
When no distance is clear, the position is the halfway point. Inscriptions are not kept clear of each other.
The inscription is taken as 12-unit monospace text, 7.2 units for each character.

Tests: `test/layout.test.ts` "lays out arbitrary names, cycles, parallel arcs, and isolated nodes without changing topology",
"the length of an arc inscription does not move a node, and a short inscription sits halfway along its arc",
"an inscription longer than its arc sits beside the arc, clear of every node's shape and name",
"an inscription that both sides of its arc have room for sits on the upper side" and
"a chain of nodes with long names takes at most 150 units for each layer".
