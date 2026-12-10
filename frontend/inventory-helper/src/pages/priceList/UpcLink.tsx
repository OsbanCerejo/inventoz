import { ImageSearch as ImageSearchIcon } from "@mui/icons-material";
import { Link, Tooltip } from "@mui/material";
import { googleImagesUrl } from "./priceListLogic";

/**
 * "UPC 012345678905" that opens Google Images for the barcode in a new tab, so anyone can see what the product looks
 * like. Nothing is loaded in Inventoz until it is clicked.
 */
const UpcLink = ({ upc }: { upc: string }) => {
  const href = googleImagesUrl(upc);
  if (!href) return <>UPC {upc}</>;
  return (
    <Tooltip title="See what it looks like on Google Images (opens a new tab)">
      <Link
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        color="inherit"
        underline="always"
        data-upc-link=""
        sx={{ textDecorationStyle: "dotted", textUnderlineOffset: 2, whiteSpace: "nowrap", "&:hover": { color: "primary.main" } }}
      >
        UPC {upc}
        <ImageSearchIcon aria-hidden sx={{ fontSize: "1.15em", verticalAlign: "-0.2em", ml: 0.25 }} />
      </Link>
    </Tooltip>
  );
};

export default UpcLink;
