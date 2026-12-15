// One return: the box (details, items, decisions) and everything that happened to it, in order.
import { useEffect, useState } from "react";
import { Link as RouterLink, useParams } from "react-router-dom";
import { Box, Button, CircularProgress, Paper, Stack, Typography } from "@mui/material";
import { returnsApi, toApiError, type ApiError, type ReturnDetail } from "./api";
import { BoxWorkspace } from "./BoxWorkspace";
import { ErrorNote } from "./parts";
import { eventText, fmtDateTime, useMeta } from "./logic";

const ReturnDetailPage = () => {
  const { id } = useParams();
  const { meta, error: metaError } = useMeta();
  const [detail, setDetail] = useState<ReturnDetail | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    if (!id) return;
    returnsApi
      .detail(id)
      .then(setDetail)
      .catch((e) => setError(toApiError(e)));
  }, [id]);

  const problem = metaError || error;
  return (
    <Box sx={{ p: { xs: 1.5, md: 3 }, maxWidth: 1100 }}>
      <Button component={RouterLink} to="/returns?tab=search" size="small" sx={{ mb: 1 }}>
        ← Returns
      </Button>
      {problem ? (
        <ErrorNote error={problem} />
      ) : !detail || !meta ? (
        <Box sx={{ p: 6, textAlign: "center" }}>
          <CircularProgress />
        </Box>
      ) : (
        <Stack spacing={2}>
          <BoxWorkspace detail={detail} meta={meta} onChange={setDetail} />
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography variant="subtitle1" fontWeight={700} sx={{ mb: 1 }}>
              History
            </Typography>
            <Stack spacing={0.75} data-testid="returns-history">
              {detail.events.map((e) => (
                <Box key={e.id} sx={{ display: "flex", gap: 2 }}>
                  <Typography variant="caption" color="text.secondary" sx={{ minWidth: 150, flexShrink: 0 }}>
                    {fmtDateTime(e.at)}
                  </Typography>
                  <Typography variant="body2">
                    {eventText(e, meta)}
                    {e.userName ? <Typography component="span" variant="caption" color="text.secondary">{` · ${e.userName}`}</Typography> : null}
                  </Typography>
                </Box>
              ))}
            </Stack>
          </Paper>
        </Stack>
      )}
    </Box>
  );
};

export default ReturnDetailPage;
