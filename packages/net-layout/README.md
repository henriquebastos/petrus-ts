# 1 Automatic layout

`layoutNet` accepts a display graph and returns node positions, directed arc routes, and arc-label positions.
It uses ELK's layered algorithm with a fixed seed. It handles cycles, parallel arcs, and disconnected nodes.
The graph stays unchanged. This package has no React or runtime dependency.

The default shapes are 50-unit places and 20-by-50-unit transitions. Names appear below the shapes.
These sizes match the default React renderer. A host with other shapes can supply its own layout instead.

A layer is as wide as its longest name, estimated at 6.5 units for each character, plus 36 units.
Arc routes are polylines: straight segments at any angle. ELK gets no arc labels, because each label takes room
between two layers and made a net of 13 layers about 2,200 units wide. The position of an arc's inscription is
the point halfway along its route.

Tests: `test/layout.test.ts` "lays out arbitrary names, cycles, parallel arcs, and isolated nodes without changing topology",
"the length of an arc inscription does not move a node, and each inscription sits halfway along its arc" and
"a chain of nodes with long names takes at most 150 units for each layer".
