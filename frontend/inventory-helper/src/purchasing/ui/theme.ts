// MUI theme applied only inside the Purchasing section (PurchasingSection wraps its pages in it).
import { createTheme } from "@mui/material/styles";
import { tokens } from "./tokens";

export const purchasingTheme = createTheme({
  palette: {
    primary: { main: tokens.color.accent, contrastText: "#ffffff" },
    text: { primary: tokens.color.ink, secondary: tokens.color.muted },
    background: { default: tokens.color.bg, paper: tokens.color.surface },
    divider: tokens.color.line,
    success: { main: tokens.tone.ok.fg },
    warning: { main: tokens.tone.warn.fg },
    error: { main: tokens.tone.bad.fg },
    info: { main: tokens.tone.info.fg },
  },
  shape: { borderRadius: tokens.radius },
  typography: {
    fontFamily: '"Roboto", "Segoe UI", system-ui, sans-serif',
    h1: { fontSize: "1.75rem", fontWeight: 600, lineHeight: 1.2 },
    h2: { fontSize: "1.25rem", fontWeight: 600, lineHeight: 1.25 },
    button: { textTransform: "none", fontWeight: 600 },
  },
  components: {
    MuiButton: { defaultProps: { disableElevation: true } },
    MuiButtonBase: { defaultProps: { disableRipple: false } },
    MuiTableCell: {
      styleOverrides: {
        head: { fontWeight: 600, color: tokens.color.muted, fontSize: "0.8rem", whiteSpace: "nowrap" },
        root: { borderColor: tokens.color.line },
      },
    },
    MuiPaper: { styleOverrides: { root: { backgroundImage: "none" } } },
  },
});
