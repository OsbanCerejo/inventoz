import { Box, Button, Chip, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import { Edit as EditIcon, Link as LinkIcon } from "@mui/icons-material";
import { productLabel, stockLine, type SearchOffer } from "./priceListLogic";

type Props = {
  offer: SearchOffer;
  canEdit: boolean;
  onLink: (offer: SearchOffer) => void;
};

/** The "Ours" cell of a search result: our product(s) for this offer with stock and sales, or a way to link one. */
const OurProductCell = ({ offer, canEdit, onLink }: Props) => {
  const ours = offer.ours || [];

  if (ours.length === 0) {
    return (
      <Stack spacing={0.5} alignItems="flex-start">
        <Typography variant="caption" color="text.secondary">
          Not matched to our products
        </Typography>
        {canEdit && (
          <Button size="small" variant="text" startIcon={<LinkIcon fontSize="small" />} onClick={() => onLink(offer)} sx={{ px: 0.5, minWidth: 0 }}>
            Link to our product
          </Button>
        )}
      </Stack>
    );
  }

  return (
    <Stack spacing={0.5}>
      {ours.map((product) => (
        <Box key={product.sku}>
          <Typography variant="body2" fontWeight={600} sx={{ lineHeight: 1.3 }}>
            {productLabel(product)}
          </Typography>
          <Typography variant="caption" color={product.onHand <= 0 ? "error.main" : "text.secondary"} component="div">
            {stockLine(product)}
          </Typography>
        </Box>
      ))}
      <Stack direction="row" spacing={0.5} alignItems="center">
        {offer.linkId ? <Chip label="Linked by hand" size="small" variant="outlined" /> : null}
        {canEdit && (
          <Tooltip title={offer.linkId ? "Change or remove the link" : "Link to a different product of ours"}>
            <IconButton size="small" aria-label={`Change our product for ${offer.productName} from ${offer.vendorName}`} onClick={() => onLink(offer)}>
              <EditIcon fontSize="inherit" />
            </IconButton>
          </Tooltip>
        )}
      </Stack>
    </Stack>
  );
};

export default OurProductCell;
