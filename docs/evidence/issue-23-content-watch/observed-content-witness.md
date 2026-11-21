# Commit-backed StateCard stamp

Run from APG with a local checkout containing the pinned dashboard commit:

```sh
node docs/evidence/issue-23-content-watch/observed-content-witness.mjs <dashboard-checkout> e6352c2de19bd39744410f7d649744a90a6a31c5
```

The probe reads the actual `ui/src/lib/StateCard.svelte` blob, then runs the real resolver and instruments on commits in a disposable repository. The original script block has no suitable initialized top-level constant or function with a numeric return. The probe adds one of each to the scratch fixture, takes a new baseline, and changes each numeric literal separately. It does not change the dashboard checkout or contact a service.

| Arm | Verdict | Hash prefix |
|---|---|---|
| Original | `restamp` | `c0ff5c32c2592c68` |
| Original unchanged | `unchanged` | `c0ff5c32c2592c68` |
| Mixed fixture baseline | `restamp` | `5b6e3b5d2c7a5d95` |
| Fixture unchanged | `unchanged` | `5b6e3b5d2c7a5d95` |
| CRLF only | `unchanged` | `5b6e3b5d2c7a5d95` |
| Top-level value only | `changed` | `84fed3557d51ef44` |
| Function return literal only | `changed` | `d1067f2de8df1082` |

Each candidate carried a complete `whole-file-utf8-lf-v1` witness for the scratch commit that supplied its bytes. This is a local provider check, not a live sweep or baseline update.
