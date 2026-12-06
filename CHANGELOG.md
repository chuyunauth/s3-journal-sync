# Changelog

## 0.7.3

- Refine Simplified Chinese settings, storage guidance and errors for release.
- Remove redundant progress messages and the preview-ready toast; retain action results and safety warnings.

## 0.7.2

- Keep the top-right offset in layout; make plugin notices wrap and bound tall messages to the visible window.
- The read-only connection test reports whether a bucket is empty, recognized, or not safe to join. No change to the sync protocol or automatic import policy.

## 0.7.1

- Use the letters-only Obsidian plugin ID `bucket-journal-sync`. The display name, code behavior, bucket layout, and sync protocol are unchanged.
- Document how to rename the existing plugin directory without losing local state.

## 0.7.0 — Community release candidate

- Remove Obsidian configuration-directory sync (including old opt-ins); preserve config files and remote history.
- Default bucket is blank. Default deletion limit for a new configuration is 99; saved preferences are preserved.
- Guard vault paths and defer changes that would overwrite an unsaved Markdown editor. Stop new writes when the plugin is disabled.
- Record Class A, Class B and free-class requests in the sync history.
- New buckets use a compact, conditionally updated remote head and immutable operation batches. Mirror state is written as a batch; existing V2 buckets still work without migration.
- Publish desktop-only for this candidate. Add policy disclosures, release checklist and license.
