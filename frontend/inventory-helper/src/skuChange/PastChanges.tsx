// The changes made so far: the one place in Inventoz that still knows an old SKU (decision SK-1, the owner only).
import { useState } from "react";
import { Alert, Box, Button, Paper, Table, TableBody, TableCell, TableHead, TableRow, Typography } from "@mui/material";
import { api, errorOf, type Left, type PastChange, type SkuError } from "./api";
import { LeftResult, SkuArrow } from "./GroupCard";

export function PastChanges({ past }: { past: PastChange[] }) {
  const [left, setLeft] = useState<Left | SkuError | null>(null);
  const [checking, setChecking] = useState<number | null>(null);
  const check = async (id: number) => {
    setChecking(id);
    setLeft(null);
    try {
      setLeft(await api.left(id));
    } catch (e) {
      setLeft(errorOf(e));
    } finally {
      setChecking(null);
    }
  };
  if (!past.length) return null;
  return (
    <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 2 }} data-testid="sku-past">
      <Typography sx={{ fontWeight: 700, fontSize: 16 }}>Past changes</Typography>
      <Typography sx={{ fontSize: 13, color: "#64748b", mb: 1 }}>Only you can see this list.</Typography>
      {left && <Box sx={{ mb: 1 }}>{"left" in left ? <LeftResult left={left} /> : <Alert severity="error">{left.message}</Alert>}</Box>}
      <Box sx={{ overflowX: "auto" }}>
        <Table size="small" aria-label="Past changes">
          <TableHead>
            <TableRow>
              <TableCell>When</TableCell>
              <TableCell>Change</TableCell>
              <TableCell>Product</TableCell>
              <TableCell>Why</TableCell>
              <TableCell align="right">Records</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {past.map((c) => (
              <TableRow key={c.id}>
                <TableCell sx={{ whiteSpace: "nowrap" }}>
                  {new Date(c.at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}
                  {c.by && <Typography sx={{ fontSize: 12, color: "#64748b" }}>{c.by}</Typography>}
                </TableCell>
                <TableCell>
                  <SkuArrow pair={c} size={13} />
                </TableCell>
                <TableCell>{c.name}</TableCell>
                <TableCell>{c.reason}</TableCell>
                <TableCell align="right">{(c.total + c.lateRows).toLocaleString("en-US")}</TableCell>
                <TableCell>
                  <Button size="small" disabled={checking !== null} onClick={() => check(c.id)} sx={{ textTransform: "none" }} title="Search the whole database for the old SKU">
                    {checking === c.id ? "Checking…" : "Check"}
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </Paper>
  );
}
