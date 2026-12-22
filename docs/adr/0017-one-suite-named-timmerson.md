# 17. One suite of separate tools, to be named Timmerson

Status: accepted (2026-12-22). Not built yet: nothing is renamed so far. Holds for all
four siblings; the other repositories link here.

## Context

simplepdfclipper, simplepdfcompare, simplepdfscan and simplepdftranslate grew one by one
from jobs that were hard to find a tool for. Many other tools are already called
"SimplePDF" or similar, so the name can't be found or told apart. It was also never
written down what the tools are for together, or when the suite is complete.

## Decision

- **Goal:** precise, local tools for the difficult PDF jobs that normal PDF software does
  badly or locks into expensive professional packages.
- **For whom:** the author's own needs decide what is built; it is polished enough for
  others to use.
- **What a new tool must meet:** the author has needed it, no free tool does it well, and
  it can run locally. The basics (merging, signing, converting ...) stay with existing
  software such as PDF24 or Foxit.
- **Name:** the suite is called **Timmerson**, each tool Timmerson plus one plain word:

  | Today | Later |
  | --- | --- |
  | simplepdfclipper | Timmerson Clip |
  | simplepdfcompare | Timmerson Compare |
  | simplepdfscan | Timmerson Scan |
  | simplepdftranslate | Timmerson Translate |

  "PDF" goes in the subtitle, so that searches still find it.
- **Separate tools, one hub:** every tool keeps its own repository and works as its own
  file. A start page with a tile per tool opens just the one that is clicked, as PDF24
  does. It is built last, once four working tools exist. The look and controls may grow
  together before that. The tools are not merged into one PDF editor.
- **Scan** gets text recognition (with an existing engine) and chapter bookmarks as its
  last steps, after the v1 of its spec. They are not a tool of their own.
- **When to rename:** once all four tools have their **1.0 release**. A tool gets its 1.0
  only when the author finds that it works well and is ready; a "v1" in a spec or plan
  (such as Compare's 0.1.0) does not count. Until then the repositories,
  files and apps keep their names; anything newly published may use Timmerson.
- **Complete** means that all four have their 1.0 release and are in use on real work. A fifth tool is
  considered only when a job keeps coming up and meets the conditions above.

## Rejected names

- **Spreadhandle:** sounds like spreadsheets; the .com domain is registered.
- **Falzwerk, Falzbein:** German; the name should be English.
- **Bonefolder, Quireworks:** free as far as checked, but not chosen.
- **Blattwerk:** already a local-first PDF toolkit.

## Consequences

- **Checked on 2026-12-22:** no software called Timmerson found on GitHub or in a web
  search; no registration found for timmerson.com, .de and .app. The GitHub account name
  `timmerson` is taken. **Trademarks are not checked:** do that before the rename.
- **The rename must not lose saved settings.** Clip and Compare keep presets, the last
  setup and the panel sizes in the browser under keys starting with the old name (such as
  `simplepdfclipper.presets`). Either keep these keys or copy them to the new ones on the
  first start.
- **Preset files exported under the old name must still import:** they carry the old name
  as their format (such as `simplepdfclipper-presets`).
- GitHub redirects links to a renamed repository, as long as no new repository takes the
  old name.
