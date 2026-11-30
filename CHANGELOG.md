# Changelog

## v0.10.0

### ✨ Features

- Add the API Debug tool: an Insomnia-style HTTP request builder with method/URL bar, query and header editors, JSON or raw body modes, request timing, and a response panel that shows the effective request headers and copies values.
- Add a preview toggle to Notepad tabs for JSON and HTML in addition to Markdown: pretty-printed, line-numbered JSON and HTML rendered in a sandboxed document.
- Let Notepad pin tabs, reorder tabs by drag and drop, choose whether to open a file in the current or a new tab, and show path-aware tab labels.
- Restore each Notepad tab's reading position (cursor, selection and scroll) across tab switches, tool switches, and app restarts.
- Dock the find/replace panel at the top of every editor and make it file-scoped like IDEA: each tab keeps its own query, replace row and open state.
- Reorder Terminal tabs and Image to PDF thumbnails by drag and drop, with arrow-key reordering for Image to PDF thumbnails.

### 🔧 Chore / Updates

- Harden UI accessibility: semantic roles and labels, keyboard-operable reordering, and consistent focus handling across tools.
- Unify tool chrome, spacing and motion with the shared design system.
- Resync the repository documentation with the current implementation.

## v0.9.0

### ✨ Features

- Rework the interface around the Ember & Timber design system, following the system light/dark appearance without an in-app switch.
- Redesign Numbox as an instrument-style calculator and rename it from Abacus.
- Add a VS Code-style find/replace panel to every CodeMirror editor.
- Add a per-tab Markdown preview toggle to Notepad (rendered view ↔ raw source), with GFM tables and task lists, GitHub-README raw HTML badges (sanitized), a full-width rendered document, and GitHub-style code blocks with language labels and a copy button.
- Add click-to-place cursors in Notepad without interfering with Cmd/Ctrl+click URL opening.
- Raise the Notepad tab limit from 8 to 20.

### 🐛 Bug Fixes

- Surface invalid JSON errors in the JSON Formatter instead of failing silently.

### 🔧 Chore / Updates

- Remove the Moxia novel-writing and Translate tools, and resync the repository documentation.
- Unify the charcoal palette, motion durations and tool chrome as shared design tokens.

## v0.8.7

### ✨ Features

- Remember the shell chosen in Terminal settings as the default for new tabs, including after restarting the app.
- Add a Windows titlebar with native-style window controls and an always-on-top pin beside the caption buttons.

### 🔧 Chore / Updates

- Remove unused code and dependencies, strengthen the translation client, and complete remaining interface localization.

## v0.8.6

### ✨ Features

- Add native Windows terminal support with ConPTY-backed sessions, shell discovery, and Ctrl+C/Ctrl+V clipboard behavior.
- Draw a Windows titlebar with native-style window controls (minimize / maximize / close) and rounded corners on Windows 11.

### 🐛 Bug Fixes

- Move the always-on-top control out of the settings footer: into the sidebar header on Linux and immediately left of the caption controls on the new Windows titlebar.
- Remember the shell picked in the terminal settings menu: new tabs — including after closing every tab or restarting — open with it instead of the first detected shell.
- Improve UI contrast and visual consistency with shared design tokens.

### 🔧 Chore / Updates

- Remove dead code and the unused shell plugin, share the HTTP client with timeouts for translation, and finish localizing remaining hardcoded strings.

## v0.8.5

### ✨ Features

- Add column selection and multi-cursor editing to the JSON Formatter, Notepad, and Text Diff code editors.
- Upgrade Text Diff input panes to CodeMirror with syntax-aware editing, JSON formatting, and JSON unescaping.

### 🔧 Chore / Updates

- Centralize JSON text transforms and language detection across code editing tools.

## v0.8.4

### 🐛 Bug Fixes

- Restore macOS title-bar double-click zooming and reliable window dragging.
- Ensure Terminal refreshes clear persistent WKWebView rendering artifacts.

### 🔧 Chore / Updates

- Streamline tool screens by removing redundant breadcrumbs and descriptions.
- Update npm and Cargo dependencies.

## v0.8.3

### ✨ Features

- Add a macOS overlay title bar with a persistent always-on-top control.

### 🐛 Bug Fixes

- Restore Notepad JSON syntax highlighting and code folding when content is edited.
- Ensure Terminal refreshes repaint reliably in Tauri's WKWebView.

### 🔧 Chore / Updates

- Improve release changelog retrieval and refine the macOS CI build matrix.

## v0.8.2

### ✨ Features

- Migrate Notepad and JSON Formatter to CodeMirror 6, with code-focused JSON editing features such as syntax highlighting, folding, bracket matching, and completion.
- Add a Terminal refresh control and automatic display repainting after display-scale changes.

### 🐛 Bug Fixes

- Prevent long documents in Tauri's WKWebView from jumping back to the previous caret position after a click.
- Align JSON Formatter diagnostics with its JSONC support so valid comments and trailing commas are not reported as errors.

### 🔧 Chore / Updates

- Reduce oversized bundles for the Abacus and Image-to-PDF tools.

## v0.8.1

### ✨ Features

- Localize the Terminal interface and add an option to lock individual terminal tabs.

### 🐛 Bug Fixes

- Improve terminal startup, command execution, shell lifecycle handling, and recovery from closed shells.
- Preserve terminal scrollback when clearing the screen and limit font choices to compatible monospace families.
- Prevent duplicate consecutive timestamp conversion entries.

### 🔧 Chore / Updates

- Refine sidebar hierarchy and settings-menu presentation.
- Update the GitHub Actions `github-script` action to v9.

## v0.8.0

### ✨ Features

- Replace the standalone Timestamp tool with Abacus, a unified calculator and Unix timestamp conversion workspace.
- Add scientific expression controls, automatic seconds/milliseconds detection, quick timestamp presets, and persistent calculation and conversion history.

## v0.7.7

### ✨ Features

- Add a shared Monaco compatibility hook to improve editor behavior on Tauri macOS builds.

### 🐛 Bug Fixes

- Drain PTY sessions on exit and add Ctrl+L support to clear the terminal.

### 🔧 Chore / Updates

- Add an AGENTS guide that documents repository conventions for contributors.

## v0.7.6

### ✨ Features

- Add a collapsible sidebar and refresh the Terminal and JSON Formatter tool icons.

### 🐛 Bug Fixes

- Restore Monaco find-widget dismissal by fixing the editor unescape handling.
- Remove IME flicker and micro-jitter issues in the Notepad editor.
- Resolve the remaining ESLint errors across four UI components.

### 🔧 Chore / Updates

- Centralize release version management across the changelog, package metadata, and Tauri manifests.
- Modernize the Text Diff tool with simpler naming and a streamlined implementation.
- Remove the unused Base64, URL, and Hash tools from the app.
- Refresh the release prompt and remove the obsolete code-task prompt.

## v0.7.5

### ✨ Features

- Add dedicated Firewood and Diffchecker pages with richer UI components.

### 🔧 Chore / Updates

- Simplify the Notepad stylesheet by removing unused CSS and tightening the layout.
- Clean up Playwright configuration files and refresh .gitignore entries.
