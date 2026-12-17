# 1 Automatic layout

`layoutNet` accepts a display graph and returns node positions, directed arc routes, and the centre of each arc's inscription.
It uses ELK's layered algorithm with a fixed seed. It handles cycles, parallel arcs, and disconnected nodes.
The graph stays unchanged. This package has no React or runtime dependency.

An arc must join two nodes of the graph. When an arc names a node that is not in the graph, `layoutNet` rejects
before ELK runs, with an error that names the arc and the node.

Every arc gets a route of two points or more and a position for its inscription. ELK gives a section to every
arc of the shapes that the tests try: two arcs that join a pair of nodes, either way, an arc from a node to
itself, an arc between two nodes that would share a layer, which ELK moves apart, and a net with a node that
no arc touches. An arc without a section is therefore a bug: `layoutNet` rejects with an error that names the arc.

The default shapes are 50-unit places and 20-by-50-unit transitions. Names appear below the shapes.
These sizes match the default React renderer. A host with other shapes can supply its own layout instead.

A layer is as wide as its longest name, estimated at 6.5 units for each character, plus 36 units.
Arc routes are polylines: straight segments at any angle. ELK gets no arc labels, because each label takes room
between two layers and made a net of 13 layers about 2,200 units wide.

The position of an arc's inscription is the point halfway along its route, when no node's shape or name would
hide the text there. Otherwise, as on an arc shorter than its inscription, the position is beside the arc: at the
nearest distance, in steps of 6 units up to 90, where the inscription is clear of every node, the upper side first.
Beside a vertical arc the first side is the right of an arc that runs down and the left of one that runs up.
When no distance is clear, the position is the halfway point. Previously placed non-empty inscriptions also act as obstacles so nearby labels avoid overlapping.
The inscription is taken as 12-unit monospace text, 7.2 units for each character.

Tests: `test/layout.test.ts` "lays out arbitrary names, cycles, parallel arcs, and isolated nodes without changing topology",
"the length of an arc inscription does not move a node, and a short inscription sits halfway along its arc",
"an inscription longer than its arc sits beside the arc, clear of every node's shape and name",
"an inscription that both sides of its arc have room for sits on the upper side",
"a chain of nodes with long names takes at most 150 units for each layer" and
"already placed non-empty inscriptions act as obstacles so nearby arc labels do not land on the same point". For the route of every arc:
"a place and a transition joined both ways get a route and an inscription point for each arc",
"two parallel arcs between the same pair of nodes get a route and an inscription point each",
"an arc between two nodes that share a layer without it moves its target a layer on and gets a route",
"a net with a node that no arc touches gets a route and an inscription point for each arc",
"every arc of an arbitrary graph, with arcs from a node to itself, gets a route and an inscription point",
"an arc that names a node not in the graph rejects with an error that names the arc and the node" and
"an arc for which ELK gives no section is a bug of the layout, and the error names the arc".
