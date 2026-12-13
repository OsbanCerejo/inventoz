import { Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from "@mui/material";
import SecondStep from "./SecondStep";

interface Props {
  open: boolean;
  /** true when confirmed (the waiting request is sent again), false when cancelled. */
  onClose: (confirmed: boolean) => void;
}

/** "Confirm it's you" for sensitive changes (access, people, bank details), at most once every 10 minutes. */
const StepUpDialog = ({ open, onClose }: Props) => (
  <Dialog open={open} onClose={() => onClose(false)} maxWidth="xs" fullWidth>
    <DialogTitle>Confirm it's you</DialogTitle>
    <DialogContent>
      <Typography variant="body2" color="text.secondary" mb={2}>
        This change needs your security key or a code. You won't be asked again for the next 10 minutes.
      </Typography>
      {open && <SecondStep onConfirmed={() => onClose(true)} />}
    </DialogContent>
    <DialogActions>
      <Button onClick={() => onClose(false)}>Cancel</Button>
    </DialogActions>
  </Dialog>
);

export default StepUpDialog;
