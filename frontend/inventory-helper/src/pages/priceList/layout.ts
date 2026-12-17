// Where the Price List's parts stay while the page scrolls (Dec 17, 2026): the tabs at the top of the window, each tab's
// search bar right under them, and the cart on the right.

/** The tabs' height in pixels, their bottom line included: a tab's search bar stops this far from the top. */
export const TABS_HEIGHT = 49;

/** Wide enough for the cart beside the results; narrower, it is a tab. */
export const CART_BESIDE = "(min-width:1200px)";

/** Moves the page at once. (Bootstrap animates plain scrolling, which would slide past thousands of pixels of cards.) */
export const jumpTo = (top: number) => window.scrollTo({ top, behavior: "instant" });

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
} as const;

/**
 * A card whose item isn't matched to our products: its top edge, its tag and its link button. A soft sand instead of the
 * bright orange (Dec 17, 2026); the tag's text is 5.3:1 on its background.
 */
export const NOT_MATCHED = { edge: "#e2cfb4", tag: "#f6efe4", text: "#775f3f" } as const;
