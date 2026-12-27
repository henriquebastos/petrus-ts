# 1 Automatic layout

`await layoutNet(graph)` returns a `NetLayout` for the [authored graph](../net-view-model/README.md).
It leaves the graph unchanged. You can reuse the layout for every frame of the same graph.
This package has no React or runtime dependency.

- `positions` maps each node ID to the top-left corner of its shape.
- `routes` maps each visual arc ID to at least two points, from source to target.
- `inscriptionPoints` maps each visual arc ID to the centre of its label.

A grouped variant label such as `pass | warn` gets one route and one inscription point.
Parallel edges have distinct IDs and each gets its own route. Use `ViewArc.id` for both lookups,
not the individual movement IDs in `ViewArc.arcIds`.

## 1a Nodes and routes

ELK's layered algorithm lays out the graph from left to right with a fixed seed. It handles cycles,
parallel arcs, and disconnected nodes. Arc routes consist of straight segments at any angle.
If an endpoint is missing, `layoutNet` rejects before ELK runs. The error names the arc and the missing node.
If ELK returns an arc without a route section, `layoutNet` rejects with the arc's ID.

All shapes are 50 units high. Places are 50 units wide, plain transitions 20, and handler transitions 26.
These sizes match the [React viewer](../net-viewer-react/README.md). Names appear below the shapes.
ELK allows 6.5 units per character for node names and 36 units between layers.

Tests: `test/layout.test.ts` "lays out handler nodes alongside places and transitions",
"lays out arbitrary names, cycles, parallel arcs, and isolated nodes without changing topology",
"a place and a transition joined both ways get a route and an inscription point for each arc",
"two parallel arcs between the same pair of nodes get a route and an inscription point each",
"an arc between two nodes that share a layer without it moves its target a layer on and gets a route",
"a net with a node that no arc touches gets a route and an inscription point for each arc",
"every arc of an arbitrary graph, with arcs from a node to itself, gets a route and an inscription point",
"an arc that names a node not in the graph rejects with an error that names the arc and the node" and
"an arc for which ELK gives no section is a bug of the layout, and the error names the arc".

## 1b Arc labels

Long labels would push layers apart if ELK placed them. Instead, `layoutNet` places labels after routing,
using 7.2 units per character for 12-unit monospace text.

The first choice is the point halfway along the route. Node shapes, node names, and earlier nonempty labels
can block that point. The layout then tries both sides of the arc in steps of 6 units up to 90 units.
It tries the upper side first. For vertical arcs, it tries the right side first for downward arcs and the left for upward arcs.
If all positions overlap, the label stays at the halfway point.

Tests: `test/layout.test.ts`
"the length of an arc inscription does not move a node, and a short inscription sits halfway along its arc",
"an inscription longer than its arc sits beside the arc, clear of every node's shape and name",
"an inscription that both sides of its arc have room for sits on the upper side",
"a chain of nodes with long names takes at most 150 units for each layer" and
"already placed non-empty inscriptions act as obstacles so nearby arc labels do not land on the same point".
