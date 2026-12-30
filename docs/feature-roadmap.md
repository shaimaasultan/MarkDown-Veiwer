# ReadSafe Viewer feature roadmap

Each feature has a separate GitHub issue. Implement and review one issue at a time.

## Delivery order

1. **Smart graph analysis** — Analyze connected components, cycles, isolated nodes and node degree.
2. **Graph layout selector** — Offer hierarchical, circular, radial and network layouts.
3. **Graph filtering** — Explore selected nodes, edge labels and connection depths.
4. **Dataset explorer** — Summarize CSV and TSV columns before graphing.
5. **Data charts** — Create charts from CSV and TSV columns.
6. **Folder dependency map** — Visualize references between files in the selected folder.
7. **Document history** — Reopen recently viewed documents and folders.
8. **Cross-file references** — Find occurrences of identifiers across a folder.
9. **Graph export** — Export graph views for sharing.
10. **Security dashboard** — Summarize suspicious content across a folder.
11. **Workspace bookmarks** — Restore useful folders and view settings.
12. **Side-by-side documents** — Read two documents together.

## Implementation stages

1. Improve graph layouts, filtering and analysis using shared graph data.
2. Add dataset profiling and charts using the table viewer.
3. Add folder references and security summaries within existing folder access boundaries.
4. Add history, bookmarks and split reading, then expand graph exports.

## Shared requirements

Keep processing local. Render file content as text or through existing safe renderers. Bound memory and rendering work, show skipped data, support cancellation for long operations, and preserve existing views. Update README and add fixtures for each delivered feature.

## Feature specifications

### 1. Smart graph analysis

Analyze connected components, cycles, isolated nodes and node degree.

Add an analysis panel with counts and selectable findings. Highlight relevant nodes and explain directed cycle detection. Bound computation and report partial analysis for large graphs.

Acceptance criteria: Known cyclic and disconnected fixtures produce correct counts. Selecting a finding highlights its nodes.

GitHub issue: [#23](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/23)

### 2. Graph layout selector

Offer hierarchical, circular, radial and network layouts.

Add a layout selector with deterministic positioning, fit and zoom controls. Handle cycles and disconnected components. Preserve the selected layout when switching views.

Acceptance criteria: Each layout handles small and disconnected graphs with readable labels and no overlapping controls.

GitHub issue: [#24](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/24)

### 3. Graph filtering

Explore selected nodes, edge labels and connection depths.

Add filters for node names, relationship labels and direction. Allow a selected node and depth limit, with reset and visible counts. Keep original data unchanged.

Acceptance criteria: Filtering and reset produce correct nodes and edges, including cycles.

GitHub issue: [#25](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/25)

### 4. Dataset explorer

Summarize CSV and TSV columns before graphing.

Detect likely types, missing values, distinct counts and duplicates. Show numeric ranges and sample distributions with bounded processing. Explain sampling.

Acceptance criteria: Known datasets show correct counts and distinguish sampled results.

GitHub issue: [#26](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/26)

### 5. Data charts

Create charts from CSV and TSV columns.

Provide bar, line, scatter and histogram views with column selectors, aggregation options and accessible labels. Handle missing values and large datasets locally.

Acceptance criteria: Charts reflect selected columns and invalid values are explained.

GitHub issue: [#27](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/27)

### 6. Folder dependency map

Visualize references between files in the selected folder.

Extract supported local Markdown links and references without executing files or fetching URLs. Resolve paths within the selected root and show missing targets. Offer a graph and list.

Acceptance criteria: Relative links resolve correctly and references outside the root are excluded.

GitHub issue: [#28](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/28)

### 7. Document history

Reopen recently viewed documents and folders.

Add a local history panel with timestamps, reopen actions, clear history and a retention limit. Handle missing paths and provide an opt out.

Acceptance criteria: History persists locally and clearing it removes saved entries.

GitHub issue: [#29](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/29)

### 8. Cross-file references

Find occurrences of identifiers across a folder.

Add exact and optional whole-word searches with file and line results, previews and navigation. Respect existing folder scope and size limits.

Acceptance criteria: Selecting a result opens the matching line and empty or skipped files are explained.

GitHub issue: [#30](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/30)

### 9. Graph export

Export graph views for sharing.

Support SVG and PNG for supported layouts and an offline HTML report with escaped labels. Offer current view or full graph and clear size limits.

Acceptance criteria: Exports open locally, preserve labels and contain no executable document content.

GitHub issue: [#31](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/31)

### 10. Security dashboard

Summarize suspicious content across a folder.

Reuse existing safety checks with per-file severity, findings and navigation. Show scanned and skipped counts, cancellation and local-only processing.

Acceptance criteria: Known safety fixtures appear with accurate findings and no files are executed.

GitHub issue: [#32](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/32)

### 11. Workspace bookmarks

Restore useful folders and view settings.

Save named workspaces with folder paths, open documents and relevant filters. Provide rename, delete and missing-path handling. Store settings locally.

Acceptance criteria: A saved workspace restores available items and reports missing ones.

GitHub issue: [#33](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/33)

### 12. Side-by-side documents

Read two documents together.

Add a split reading view with independent and optional synchronized scrolling. Support existing safe renderers and clear pane focus. Preserve current comparison tools.

Acceptance criteria: Both panes render safely and synchronized scrolling can be toggled.

GitHub issue: [#34](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/34)
