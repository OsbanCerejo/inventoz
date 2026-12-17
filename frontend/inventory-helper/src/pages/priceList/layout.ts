// Where the Price List's parts stay while the page scrolls (Dec 17, 2026): the tabs at the top of the window, each tab's
// search bar right under them, and the cart on the right.

/** The tabs' height in pixels, their bottom line included: a tab's search bar stops this far from the top. */
export const TABS_HEIGHT = 49;

/** Wide enough for the cart beside the results; narrower, it is a tab. */
export const CART_BESIDE = "(min-width:1200px)";

/** Moves the page at once. (Bootstrap animates plain scrolling, which would slide past thousands of pixels of cards.) */
export const jumpTo = (top: number) => window.scrollTo({ top, behavior: "instant" });

/**
 * The tabs and the search bar while the list scrolls under them: a soft blue and a shadow, so they stand out from the
 * white cards (Dec 17, 2026). PriceList puts the mark on the page while it is scrolled; the search boxes stay white.
 */
export const SCROLLED_MARK = "data-scrolled";
export const WHEN_SCROLLED = `[${SCROLLED_MARK}] &`;
export const SCROLLED = { background: "#d9e6f5", shadow: "0 6px 10px -4px rgba(15, 40, 80, 0.35)" } as const;

/** A tab's search bar: stays under the tabs. On narrow screens, where its boxes are stacked, it scrolls away. */
export const searchBarSx = {
  position: { xs: "static", md: "sticky" },
  top: TABS_HEIGHT,
  zIndex: 10,
  bgcolor: "background.paper",
  mx: -2,
  px: 2,
  pt: 2,
  pb: 1,
  "& .MuiOutlinedInput-root": { bgcolor: "background.paper" },
  [WHEN_SCROLLED]: {
    bgcolor: { md: SCROLLED.background },
    boxShadow: { md: SCROLLED.shadow },
  },
} as const;

/** The name at the top of a search card. */
export const cardNameSx = { fontSize: "1.25rem", fontWeight: 700, lineHeight: 1.3 } as const;

/**
 * A card whose item isn't matched to our products: its top edge, its tag and its link button. A soft sand instead of the
 * bright orange (Dec 17, 2026); the tag's text is 5.3:1 on its background.
 */
export const NOT_MATCHED = { edge: "#e2cfb4", tag: "#f6efe4", text: "#775f3f" } as const;
