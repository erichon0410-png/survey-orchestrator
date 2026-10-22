# Survey Control Formats — Capability Reference

Source: SurveyMonkey, Qualtrics, Typeform catalogs + W3C web-control guidance.
Priorities are engineering recommendations, not measured market shares.

## Core Principle

Question **format** and **interaction method** are separate. A rating could appear as radio buttons, stars, a dropdown, or a slider. The pipeline must recognize both dimensions independently.

## Core Formats (Priority 1)

| Answer format | Common presentations | Normalized answer | Important constraints |
|---|---|---|---|
| Single choice | Radios, buttons, cards, yes/no | One option ID | Exactly one; disabled options |
| Multiple choice | Checkboxes, selectable cards, chips | Set of option IDs | Min/max selections; exclusive "none" |
| Dropdown selection | Native select, searchable dropdown, autocomplete | One or several option IDs | Display label vs stored value; options loaded after opening |
| Text response | Short text, paragraph, "Other" field | String | Length, format, conditional required fields |
| Numeric response | Number field, spinner, currency, percentage | Number with unit | Bounds, step, decimals |
| Rating / opinion scale | Likert buttons, stars, emoji, NPS | Ordered level | Endpoint meanings; reversed scale; separate N/A |
| Slider / range | Single handle, sometimes multiple handles | Number or interval | Bounds, step, orientation, endpoint labels |
| Matrix / grid | Rows of radios, checkboxes, dropdowns, text fields | Row ID → answer | Row/column association; per-row selection rules |
| Ranking | Drag-and-drop, rank dropdowns, numbered fields | Ordered option IDs | Unique ranks; full ranking vs top-N |
| Date / time | Calendar, text field, separate date parts | Structured date/time | Locale, bounds, timezone where relevant |

## Specialized Formats (Priority 2)

Qualtrics explicitly documents these:

| Answer format | What the system must represent |
|---|---|
| Constant sum / allocation | Amount per item, with a required total (e.g. 100) |
| Best–worst / MaxDiff | Distinct best and worst selections within a set |
| Pick, group, and rank | Item-to-group assignments, optionally ordered within groups |
| Drill-down / cascading selection | A dependent path (country → region → city) |
| Side-by-side questions | Multiple answer dimensions for each row |
| Image choice / hot spot / heat map | Image option IDs or selected regions/points |
| Text highlighting | Selected spans, sometimes with categories |
| File, signature, audio/video response | An attachment or captured artifact |

## Harvester Requirements

Native tags alone won't cover all formats. Custom widgets may expose radio, checkbox, switch, combobox, listbox, slider, or spinbutton roles (W3C interaction patterns).

The harvester must emit:
- Question groups
- Semantic answer type
- Widget type
- Stable option IDs
- Current state
- Validation constraints
- Matrix headers and nearby instructions

## Decision Layer

Return **typed answers**, not click coordinates:
- Single ID
- Set of IDs
- Number
- Row mapping (matrix)
- Ordered list (ranking)
- Allocation (constant sum)

## Runner

Dispatch by widget type, then read back the resulting state. Re-harvest after actions that reveal dependent questions or options.

## Build Order

1. Checkbox groups, dropdowns, ratings/sliders, matrices
2. Ranking and allocation
3. Specialized formats as encountered

## Telemetry

Log detected formats and fallback reasons per survey. Platform catalogs can't establish our actual traffic distribution — only our logs can.
