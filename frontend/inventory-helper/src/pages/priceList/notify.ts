import { toast as show } from "react-toastify";

/** The Price List's messages open at the bottom left: at the top right, where the app shows them, they cover the cart. */
const position = "bottom-left" as const;

export const toast = {
  success: (text: string) => show.success(text, { position }),
  warning: (text: string) => show.warning(text, { position }),
  error: (text: string) => show.error(text, { position }),
};
