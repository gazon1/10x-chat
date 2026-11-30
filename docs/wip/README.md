# The work in progress that was kept

## `round14-schema-contract-layers.patch`

A sketch of the layers of a schema contract: the layers of the root beside the
alternatives, and the kinds of every conjunct of them.

It is kept here for the record, and it is **not** applied to the code:

- The patch renames the fields of `SchemaContract` — `variants`, `types` and
  `alternatives` become `root`, `alternatives`, `types` and `alternativeTypes` —
  and changes nothing else. The producer and the reader of the contract still
  speak the old names, so the patch does not compile even on the commit it was
  written against.
- The shape it sketches is implemented already, and in a richer form: the
  contract of `src/backend/chatgpt-use.ts` holds the root, the parts of a
  conjunction (`conjunction`, `conjunctionTypes`) and the groups of the
  alternatives (`groups`, with the kinds of every branch) apart from each other,
  and it refuses a composition that has no branch at all (`invalid`). The
  keywords of the alternatives stay apart too — `oneOf` and `anyOf` are two
  constraints, and a value has to carry one branch of each of them.

The patch was parked as a stash while that work was still in flight; the work
itself landed later, in a different and more explicit shape. The patch is kept
here so that the sketch is not lost with the stash.
