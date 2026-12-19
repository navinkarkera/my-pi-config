# CSS pitfalls

- Follow the project's existing styling system and tokens/utilities for colors, spacing, type, radius, shadows, and z-index. Hardcoded values are fine for intrinsic geometry/dynamic values (hairlines, SVG coordinates, transforms, measured values).
- Remove declarations with no visible effect (browser-default repeats, later overrides, no-ops). Use shorthand only when the styling system supports it and intent stays clear; account for resets and CSS-in-JS constraints.
- Use flex/grid `gap` and alignment before sibling margins, magic offsets, or absolute positioning. Reserve absolute/fixed for overlays, anchored UI, measured placement, decorative layers, or intentionally out-of-flow elements.
- Keep selectors shallow and local. Avoid `!important` except documented third-party overrides already used in the project.
- Preserve accessibility: visible `:focus-visible` styles, sufficient contrast, disabled states not relying on color alone, and reduced-motion handling for large/continuous animation.
- Avoid static inline `style={{}}` values; runtime-computed inline styles are acceptable. Avoid long arbitrary utility strings when existing utilities/tokens express the same intent.
- Check responsive behavior: text overflow, fixed dimensions blocking content, mobile `100vh`, viewport-scaled fonts, layout shifts, and missing image/canvas aspect ratios. Prefer intrinsic/container-aware sizing.
- Do not duplicate the same style concept across files; share a primitive/mixin/token when blocks represent the same design idea, not by coincidence.
