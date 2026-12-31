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

## Additional features

Proposed on 30 December 2026, after the PDF and email viewers were added. Items 13 to 15 come first.

| Item | Feature | Issue |
|---|---|---|
| 13 | Display corrections | [#35](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/35) |
| 14 | PDF and email in folder tools | [#36](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/36) |
| 15 | Email inbox view | [#37](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/37) |
| 16 | PDF safety report | [#38](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/38) |
| 17 | Safe email attachment preview (not planned) | [#39](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/39) |
| 18 | Outlook .msg files | [#40](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/40) |
| 19 | Read aloud | [#41](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/41) |
| 20 | Word documents (.docx) | [#42](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/42) |
| 21 | Hide private details | [#43](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/43) |
| 22 | Notes and highlights | [#44](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/44) |
| 23 | ZIP viewer | [#45](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/45) |
| 24 | File fingerprint (SHA-256) | [#46](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/46) |
| 25 | Quick open | [#47](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/47) |

### 13. Display corrections

Fix display problems found while recording the promo video.

- About and the program text no longer say that PDFs and HTML are refused.
- Side-by-side reading shows local pictures and GitHub-style callouts, like the main view.
- The bars in Compare folders > Change summary are drawn.
- Dataset explorer descriptions wrap inside their cards.

Safety and limits:

- Pictures in side-by-side reading use the same folder boundary and sanitizer as the main view. Links stay inactive.

Acceptance criteria:

- A Markdown fixture with a picture and a [!NOTE] looks the same in side-by-side reading as in the main view.
- Bars have a width proportional to their count.
- No description runs over the neighbouring card in a narrow window.

GitHub issue: [#35](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/35)

### 14. PDF and email in folder tools

Include PDF and email files in Security dashboard, Find in folder and Cross-file references.

- Extract PDF text page by page and email headers and body as text, with the bundled libraries.
- Security dashboard reports PDF scripts, embedded files, forms and unusual links, and the existing email findings.
- PDF results name the page and open the PDF on that page. Email results open the email.
- List every file that was not checked, with the reason.

Safety and limits:

- Files are inspected as data. PDF scripts, actions and attachments are never run or opened.
- Limits: 25 MB and 300 pages per PDF, 10 MB per email. Partly checked files are named.
- Scanned PDFs without embedded text cannot be searched.

Acceptance criteria:

- A PDF fixture with a script, link and embedded file appears with those findings.
- An email fixture with a mismatched reply address appears with that finding.
- Searching for a word on page 2 of a PDF opens page 2.
- A damaged PDF is listed as not checked, never as clean.
- Scans can be cancelled.

GitHub issue: [#36](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/36)

### 15. Email inbox view

Review a folder of email files in one table. This is a new, separate view; the existing email view stays as it is.

- A new Email inbox button appears when the folder contains .eml files.
- Table columns: warnings, sender, subject, date, attachments and tag. Sort by any column.
- Search by sender, recipient, subject or attachment name. Filter by warning level, tag or attachments.
- A preview pane shows warnings, message text, link destinations and attachment names, with a button to open the existing email view.
- Tags are shared with the existing email view.

Safety and limits:

- Message HTML is never added to the page. Links and attachments stay inactive and nothing is loaded from the internet.
- Limits: 2,000 emails per folder and 10 MB each. Skipped files are counted and listed.
- Warnings are indicators, not proof that an email is safe or dangerous.

Acceptance criteria:

- Email fixtures appear with the correct sender, subject, date, attachment count and warnings.
- Sorting, search and each filter show the expected rows.
- A tag set in the inbox appears in the existing view, and the reverse.
- The existing email view is unchanged.
- Keyboard users can reach and open every row.

GitHub issue: [#37](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/37)

### 16. PDF safety report

Show what a PDF contains in a report like the one for Markdown documents.

- List document scripts, automatic actions, forms, embedded files and external links with page numbers.
- Show a safety badge in the status line and reuse the existing report window.
- Compare link text with its real destination where the text can be read.

Safety and limits:

- Inspection only: no script, action, form or attachment is activated.
- State what could not be inspected, such as encrypted or damaged parts.

Acceptance criteria:

- A fixture with each kind of content produces the matching finding.
- A plain PDF produces no findings.
- An encrypted PDF is reported as not inspected.

GitHub issue: [#38](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/38)

### 17. Safe email attachment preview

**Not planned** (decided 30 December 2026): emails are shown as text only. Pictures and attachments are never opened, not even in memory.

Open harmless attachments from an email inside the viewer.

- Preview plain text, CSV, JSON, pictures and PDF attachments with the existing renderers.
- Detect the real type from the file contents and warn when it differs from the name.
- Show size and SHA-256 for every attachment.

Safety and limits:

- Programs, scripts, Office files with macros and archives are never opened.
- Attachments stay in memory: nothing is written to disk.
- Limit: 10 MB for each attachment.

Acceptance criteria:

- A picture and a PDF attachment can be previewed.
- A program renamed to .pdf is refused with an explanation.
- Closing the preview releases the attachment data.

GitHub issue: [#39](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/39)

### 18. Outlook .msg files

Open Outlook .msg emails in the email view and inbox.

- Read sender, recipients, subject, date, headers, body and attachment names from the compound file format.
- Reuse the existing email findings and tags.
- Include .msg in file filters and folder tools.

Safety and limits:

- Read-only parsing with bounds on sectors, streams and nesting. Damaged files stop with a clear message.
- Outlook is not required and is never started.

Acceptance criteria:

- A .msg and an .eml version of the same message show the same main fields.
- Unicode and older text formats are readable.
- A damaged file cannot freeze the viewer.

GitHub issue: [#40](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/40)

### 19. Read aloud

Read a document aloud with the voices installed in Windows.

- Play, pause, stop, next and previous paragraph, with voice and speed selection.
- Highlight the paragraph being read.
- Choose a voice that matches the text language, including Arabic.
- Support Markdown first, then text, email and PDF text.

Safety and limits:

- Use local voices only. Online voices are not offered, so no text leaves the computer.
- Explain how to add a Windows voice when none matches the language.

Acceptance criteria:

- Reading starts at the selected paragraph and stops when another document opens.
- Code blocks and hidden characters are skipped or announced.
- No network request is made.

GitHub issue: [#41](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/41)

### 20. Word documents (.docx)

Read Word documents without Word.

- Show headings, paragraphs, lists, tables, pictures, links and footnotes.
- Add Contents, Find, Export and folder tools for Word files.
- Show comments and tracked changes as an option.

Safety and limits:

- Macros, embedded objects, fields and external templates are never run or loaded.
- Bound the unpacked size and XML depth. State that layout is approximate.

Acceptance criteria:

- A fixture with each supported element is shown in the right order.
- An external template or picture address is reported and not fetched.
- An oversized archive is refused safely.

GitHub issue: [#42](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/42)

### 21. Hide private details

Find private details in a document and save a copy without them.

- Detect email addresses, phone numbers, card and bank numbers, IP addresses, passwords and access keys.
- Review each result, choose what to hide and add custom words.
- Save a new copy with replacements such as [email 1]. The same value always gets the same label.

Safety and limits:

- The original file is never changed.
- Text formats only at first: a PDF cannot be cleaned by covering text.
- State that detection can miss details and the result must be reviewed.

Acceptance criteria:

- Fixture values are found and valid card numbers are checked with their check digit.
- A hidden value does not remain anywhere in the saved copy.
- Unselected results stay unchanged.

GitHub issue: [#43](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/43)

### 22. Notes and highlights

Mark passages and add private notes without changing the file.

- Highlight selected text in several colours and attach a note.
- List notes in a panel, go to a passage, and edit, delete or export notes as Markdown.
- Find the passage again after small edits and list notes whose passage is gone.

Safety and limits:

- Notes are stored on this computer only, outside the document.
- Provide a way to clear all notes for a file.

Acceptance criteria:

- Notes reappear after the file is reopened.
- The original file stays byte-identical.
- A note whose text was removed is kept and marked, not lost.

GitHub issue: [#44](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/44)

### 23. ZIP viewer

See what is inside a ZIP file without extracting it.

- List names, sizes, dates and compression, with search and sorting.
- Flag programs, double extensions, encrypted entries, unsafe paths and extreme compression.
- Preview small text and picture entries in memory.

Safety and limits:

- Nothing is extracted to disk or run.
- Bound entry count, unpacked size and nesting.

Acceptance criteria:

- A ZIP fixture lists every entry.
- A path such as ../file and an extreme compression ratio are flagged.
- A damaged ZIP shows a clear message.

GitHub issue: [#45](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/45)

### 24. File fingerprint (SHA-256)

Check that a file is exactly the one its author published.

- Show the SHA-256 of the open file with a copy button.
- Paste an expected value and see a clear match or no match.
- Work for every file type the viewer opens.

Safety and limits:

- Calculated on this computer.
- State that a match proves the content is identical, not that it is safe.

Acceptance criteria:

- Results equal Get-FileHash for text, UTF-16, picture and PDF fixtures.
- Spaces and letter case in the pasted value are ignored.
- A large file does not freeze the window.

GitHub issue: [#46](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/46)

### 25. Quick open

Open a file in the folder by typing part of its name.

- Ctrl+P opens a search box that ranks files by name and path.
- Use the arrow keys, Enter and Escape.
- Show recently opened files first when the box is empty.

Safety and limits:

- Search only files in the current list. No other folder is read.

Acceptance criteria:

- Typing letters from a file name finds it.
- Works with Arabic names and in folders of 10,000 files.
- Ctrl+P no longer prints; Save as PDF stays in the Export menu.

GitHub issue: [#47](https://github.com/shaimaasultan/MarkDown-Veiwer/issues/47)
