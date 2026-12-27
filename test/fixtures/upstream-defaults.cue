// Adapted from cue/cue/testdata/choosedefault/002_associativity_of_defaults.txtar.
// Copyright The CUE Authors. Licensed under Apache-2.0.
// Direct expressions replace CUE's internal @test attributes.
simple: *1 | ((*2 | 3) & (2 | *3))
same: *1 | ((*2 | 3) & (*2 | 3))
resolved: *1 | ((*2 | 3) & 3)
chosen: *1 | ((*2 | 3) & 2)
