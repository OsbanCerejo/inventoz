import { useEffect, useState, type ReactNode } from "react";
import { Alert, Box, Button, Drawer, IconButton, Typography } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import { tokens } from "./tokens";

export interface SideDrawerProps {
  open: boolean;
  title: string;
  subtitle?: string;
  /** True while the form has changes that haven't been saved. Closing then asks first. */
  dirty?: boolean;
  onClose: () => void;
  children: ReactNode;
  /** Primary footer buttons, e.g. Save. A Cancel button that goes through the same unsaved-changes check is added. */
  actions?: ReactNode;
  cancelLabel?: string;
  width?: number;
}

/**
 * The panel used for recording and editing (a payment, a credit, a hold). It slides in from the right,
 * full width on phones. With unsaved changes, closing it (Escape, the X or the backdrop) asks inside
 * the panel instead of discarding the work.
 */
export function SideDrawer({
  open,
  title,
  subtitle,
  dirty = false,
  onClose,
  children,
  actions,
  cancelLabel = "Cancel",
  width = 520,
}: SideDrawerProps) {
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!open) setConfirming(false);
  }, [open]);

  const requestClose = () => {
    if (dirty) setConfirming(true);
    else onClose();
  };

  return (
    <Drawer
      anchor="right"
      open={open}
      onClose={requestClose}
      PaperProps={{ sx: { width: { xs: "100%", sm: width }, display: "flex", flexDirection: "column" } }}
    >
      <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1, p: 2, borderBottom: `1px solid ${tokens.color.line}` }}>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="h2" component="h2">
            {title}
          </Typography>
          {subtitle && (
            <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 0.5 }}>
              {subtitle}
            </Typography>
          )}
        </Box>
        <IconButton onClick={requestClose} aria-label="Close" size="large">
          <CloseIcon />
        </IconButton>
      </Box>

      {confirming && (
        <Alert
          severity="warning"
          sx={{ m: 2, mb: 0 }}
          action={
            <Box sx={{ display: "flex", gap: 1 }}>
              <Button size="small" onClick={() => setConfirming(false)} autoFocus>
                Keep editing
              </Button>
              <Button
                size="small"
                color="error"
                onClick={() => {
                  setConfirming(false);
                  onClose();
                }}
              >
                Discard
              </Button>
            </Box>
          }
        >
          You have changes that aren&apos;t saved.
        </Alert>
      )}

      <Box sx={{ flex: 1, overflowY: "auto", p: 2 }}>{children}</Box>

      <Box
        sx={{
          display: "flex",
          justifyContent: "flex-end",
          gap: 1,
          p: 2,
          borderTop: `1px solid ${tokens.color.line}`,
          bgcolor: tokens.color.surface2,
        }}
      >
        <Button onClick={requestClose}>{cancelLabel}</Button>
        {actions}
      </Box>
    </Drawer>
  );
}
