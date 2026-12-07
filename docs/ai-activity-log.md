# AI activity log schema (`ai-traces.db`)

The opt-in AI activity log (Settings → AI, off by default) lives in its own
SQLite file, `ai-traces.db` in the app config folder. It is never part of
`sessions.db` and never included in project backups. Metadata only: no lyric,
tab, chat or prompt text is stored. Retention: 30 days / 20,000 spans.

Tables are created (and, for added columns, migrated) by `runMigrations` in
`src/db/trace-client.ts`. New columns on an existing table use the
`PRAGMA table_info` guard (add the column only if it is missing); the
`schema_version` meta value stays `1` until a consumer needs to branch on it.

## `ai_outcomes`

One row per suggestion candidate that was shown, keyed by
`suggestion_id = "<span_id>:<candidate_index>"` and upserted (a later tag
updates the same row).

| column                   | meaning                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `suggestion_id`          | primary key, `${span_id}:${candidate_index}`                                                                       |
| `span_id`                | the AI request (`ai_spans`) that produced the candidate                                                            |
| `candidate_index`        | post-sanitization **display** order (what the writer could cycle through), not raw model order                     |
| `outcome`                | see below                                                                                                          |
| `tag`                    | fixed feedback-tag id chosen on the chip (never free text); only set with `rejected`                               |
| `decided_at`             | epoch ms of the decision / bulk resolution                                                                         |
| `latency_to_decision_ms` | ms from the finished candidate set being shown to the decision; **NULL** for `not_chosen`, `superseded`, `expired` |
| `feedback_mode`          | `minimal` or `tagged` (the setting when it was shown)                                                              |
| `surface`                | `ghost` (inline ghost text), `popup` (suggestion list) or `next_word` (next-word options list)                     |
| `trigger`                | what started the request (e.g. `debounce`)                                                                         |
| `candidate_kind`         | `rhyme` or `natural` for next-word options, else NULL                                                              |

### `outcome`

- `accepted` — the writer took it (Tab / click).
- `dismissed` — the writer moved on without choosing (Esc or any other
  editing keystroke). Identical in both feedback modes. Cursor movement and
  non-editing chords are not decisions; they resolve as `superseded`.
- `rejected` — only when the writer explicitly picked a tag on the chip; it
  upgrades the `dismissed` row (same `decided_at` and latency).
- `not_chosen` — a sibling in the same candidate set when one was accepted or
  dismissed.
- `superseded` — replaced by a newer batch / cleared by the UI, undecided.
- `expired` — still undecided when the editor unmounted.
