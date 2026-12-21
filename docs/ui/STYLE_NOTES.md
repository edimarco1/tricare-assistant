# tricare.mil style notes (captured 2026-12-09)

Source: `tools/ui-capture/capture.ts` → `computed-styles.json`, `screenshots/` (home, Prime plan, Health Plan Costs, Pharmacy). Tokens: `packages/widget/src/tokens.css`.

## Palette
| Role | Hex | Where it is used |
|---|---|---|
| Primary navy | `#14377D` | buttons (`a.button`, Login, Search), h1, links, CTA tiles, news-card title bars |
| Nav blue | `#006BB6` | main nav bar, h3, button hover |
| Link hover | `#3D4D69` | content links on hover (underline removed) |
| Accent red | `#BC243D` | content h2, section titles ("TRICARE News and Updates") |
| Logo/alert red | `#B31312` | skip link, search validation text |
| Orange | `#B34B14` / `#C0560F` | footer announcement banner / feedback tab, "Overseas" CTA |
| Green | `#008568` | "East Region" CTA only |
| Body text | `#545456` | body copy (gray, not black) |
| Strong text | `#1B1C1E` | side nav labels |
| Light surface | `#E4F5FC` | info panels, "Your Contacts", news section bg |
| Gov banner | `#E1DFD2` | "official website" strip |
| Borders | `#CCCCCC` / `#E1E1E1` | search input / side nav and panels |

No gold or yellow anywhere: the accents are red and orange.

## Typography
- Body: `archivo_narrow, "Arial Narrow", Arial, sans-serif`, 16px/24px, `#545456`.
- Headings and nav: a separate `archivo_narrowBold` family at computed weight 400. h1 28px navy, h2 24px red, h3 21px nav blue.
- Everything is condensed (narrow), with no uppercase except the "I WANT TO" label. The search input falls back to Arial.

## Components
- **Buttons**: solid navy, white text, 5px radius, `8px 20px` padding, no border, no shadow, sentence case. Hover goes to `#006BB6`.
- **Search box**: 30px high, 1px `#CCC` border, 6px radius on the outer corners only, joined to a navy button.
- **Cards/tiles**: navy blocks with a light shadow (`2px 2px 20px rgba(0,0,0,.35)`), and 6px radius at most. News cards have a navy title bar on an image. Sidebar CTAs ("Find a Doctor") are full-width navy bars with an icon and a 6px left radius.
- **Header**: white logo bar (112px), then the `#006BB6` nav bar (51px, white bold links). The page sits in a centred `siteWrap` with a soft side shadow.
- **Footer**: white, with an orange announcement bar on top and gray links separated by thin dividers.
- **Focus**: mostly the browser default (`1px auto`). The logo link uses a `3px` navy outline.
- **Overall**: flat with light shadows and only slightly rounded corners (4–6px). It is never pill-shaped and never square.

## Bottom-right collisions
| Element | Position | z-index | Notes |
|---|---|---|---|
| `button#myBtn.backToTopBTN` | fixed, 60×60, bottom 40px, right 144px @1440 / 39px @390 | 99 | appears only after scrolling, on every page |
| `div#TouchPointHolderB` "Give Feedback" | fixed, right 0, 43×155, vertically centred | 2 000 000 000 | content pages only (not home) |
| `ul.LV2.subMenu` (mega-menu) | n/a | 10001 | highest z-index apart from the feedback tab |

On desktop, a launcher at right 24px / bottom 24px clears back-to-top. On mobile (390px), back-to-top sits at right 39–99px and bottom 40–100px, so raise the launcher to bottom 112px. Keep the open panel ≥56px from the right edge so the feedback tab doesn't overlap it. Use z-index 10002.

## Recommendations for the chat widget
1. **Header bar**: solid `#14377D` with white text in `archivo_narrowBold` (~18px), like the navy CTA tiles and news-card bars. No gradient.
2. **Font**: inherit `archivo_narrow` (the site's `@font-face` works inside shadow DOM), 16px/24px, body text `#545456`.
3. **Buttons**: 5px radius, navy fill, white text, sentence case, hover `#006BB6`. Avoid pills, and avoid rounded corners above 6px.
4. **Launcher**: a 56–60px navy rounded square (6px radius) or a circle matching the back-to-top button, with a chat icon. Place it at 24px/24px on desktop and 16px/112px on mobile.
5. **Panel**: white, 6px radius, shadow `2px 2px 20px rgba(0,0,0,.35)`, 1px `#E1E1E1` border.
6. **Bot messages**: on `#E4F5FC` (the site's info-panel blue). User messages: navy with white text. Use 6px radius, not big chat bubbles.
7. **Links in answers**: `#14377D`, underlined, hover `#3D4D69` with no underline. Source citations: small gray text.
8. **Input**: 1px `#CCC` border, 6px radius, ≥40px tall, joined to a navy Send button (copy the header search pattern). Focus: 3px `#14377D` outline.
