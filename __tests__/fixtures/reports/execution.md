| Function | Metric | Baseline | New | Delta | % Change | % of Cap | Status |
|----------|--------|----------|-----|-------|----------|----------|--------|
| transfer | CPUInstructions | n/a | 218663 | n/a | n/a | 0.05% | 🆕 NEW |
| transfer | ReadBytes | n/a | 144 | n/a | n/a | 0.07% | 🆕 NEW |
| transfer | WriteBytes | n/a | 368 | n/a | n/a | 0.28% | 🆕 NEW |
| transfer | ReadEntries | n/a | 0 | n/a | n/a | 0.00% | 🆕 NEW |
| transfer | WriteEntries | n/a | 0 | n/a | n/a | 0.00% | 🆕 NEW |

% of Cap uses the network's per-transaction limits at protocol 30, ledger 6369830.

Executed on testnet after measuring, in fixture order:

| Function | Execution |
|----------|-----------|
| transfer | ❌ FAILED: ResourceLimitExceeded (tx `620d334be2d1`) |

A call that simulates but fails when it runs usually has a footprint or resource estimate that is wrong for the ledger state it runs on.
