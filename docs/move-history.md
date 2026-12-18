# Moving history and baselines between repositories

This guide covers renaming, transferring, forking and splitting a repository.

## What can be moved

- The history branch (`budgetgate-history`) is a normal Git branch. Push it to the new repository.
- The latest baseline can be taken from the last entry in `history.json`.

## What cannot be moved

- Actions cache entries belong to one repository and cannot be transferred.
- Dashboard links must be updated to the new repository.

## Starting with a baseline from history

1. Check out the history branch.
2. Read the last snapshot from `history.json`.
3. Save it as `baseline.json` on the default branch.

## Forking and splitting

For a fork, the history branch can be pushed as-is. For a split, copy only the relevant functions' entries.