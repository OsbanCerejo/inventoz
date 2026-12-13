import { useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, Paper, Stack } from "@mui/material";

interface Props {
  codes: string[];
  /** Shown as the button under the codes; the button works only after the "I saved them" tick. */
  continueLabel?: string;
  onContinue: () => void;
}

/** New backup codes, shown once. The server keeps only a fingerprint of each, so they can't be shown again. */
const BackupCodes = ({ codes, continueLabel = "Continue", onContinue }: Props) => {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);

  const text = ["Inventoz backup codes", "Each code works once.", "", ...codes].join("\n");

  const print = () => {
    const w = window.open("", "_blank", "width=480,height=640");
    if (!w) return;
    const doc = w.document;
    doc.title = "Inventoz backup codes";
    const pre = doc.createElement("pre");
    pre.style.font = "16px/1.8 monospace";
    pre.textContent = text;
    doc.body.appendChild(pre);
    w.focus();
    w.print();
  };

  return (
    <Stack spacing={2}>
      <Alert severity="warning">
        Save these 10 backup codes now: print them or keep them somewhere safe away from your computer. Each one works
        once, if you lose your key or phone. You won't see them again.
      </Alert>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Box
          data-testid="backup-codes"
          sx={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 1, fontFamily: "monospace", fontSize: 16, textAlign: "center" }}
        >
          {codes.map((c) => (
            <span key={c}>{c}</span>
          ))}
        </Box>
      </Paper>
      <Stack direction="row" spacing={1}>
        <Button variant="outlined" onClick={print}>
          Print
        </Button>
        <Button
          variant="outlined"
          onClick={() => {
            navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </Stack>
      <FormControlLabel
        control={<Checkbox checked={saved} onChange={(e) => setSaved(e.target.checked)} />}
        label="I saved these codes somewhere safe"
      />
      <Button variant="contained" disabled={!saved} onClick={onContinue}>
        {continueLabel}
      </Button>
    </Stack>
  );
};

export default BackupCodes;
