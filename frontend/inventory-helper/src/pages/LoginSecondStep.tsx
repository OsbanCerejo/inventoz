import { useEffect, useState } from "react";
import { Navigate } from "react-router-dom";
import { Box, Button, Container, Paper, Typography } from "@mui/material";
import { useAuth } from "../context/AuthContext";
import SecondStep from "../components/security/SecondStep";
import AddFactor from "../components/security/AddFactor";
import BackupCodes from "../components/security/BackupCodes";
import { AddedFactor, securityApi } from "../services/securityApi";

const Card = ({ children }: { children: React.ReactNode }) => (
  <Container component="main" maxWidth="sm">
    <Paper elevation={3} sx={{ p: 4, mt: "10vh" }}>
      {children}
    </Paper>
  </Container>
);

const SignedInAs = ({ email, onSignOut }: { email?: string; onSignOut: () => void }) => (
  <Box mt={3} display="flex" justifyContent="space-between" alignItems="center">
    <Typography variant="body2" color="text.secondary">
      Signed in as {email}
    </Typography>
    <Button size="small" onClick={onSignOut}>
      Sign out
    </Button>
  </Box>
);

/** /login/verify: after the password, the security key or a code. */
export const LoginVerify = () => {
  const { isAuthenticated, mfaPending, user, completeSecondStep, logout } = useAuth();
  if (!isAuthenticated) return <Navigate to="/login" replace />;
  if (!mfaPending) return <Navigate to="/" replace />;
  if (mfaPending.enroll) return <Navigate to="/login/setup" replace />;
  return (
    <Card>
      <Typography component="h1" variant="h5" gutterBottom>
        Two-step sign-in
      </Typography>
      <Typography variant="body2" color="text.secondary" mb={3}>
        Your password was right. Now confirm it's you.
      </Typography>
      <SecondStep onConfirmed={() => completeSecondStep()} />
      <SignedInAs email={user?.email} onSignOut={logout} />
    </Card>
  );
};

/** /login/setup: someone whose account needs two-step sign-in and has nothing set up yet. */
export const LoginSetup = () => {
  const { isAuthenticated, mfaPending, user, completeSecondStep, logout } = useAuth();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [appAvailable, setAppAvailable] = useState(false);

  useEffect(() => {
    if (isAuthenticated && mfaPending?.enroll) {
      securityApi
        .status()
        .then((s) => setAppAvailable(s.totpAvailable))
        .catch(() => setAppAvailable(false));
    }
  }, [isAuthenticated, mfaPending?.enroll]);

  if (!isAuthenticated) return <Navigate to="/login" replace />;
  if (!mfaPending && !codes) return <Navigate to="/" replace />;
  if (mfaPending && !mfaPending.enroll && !codes) return <Navigate to="/login/verify" replace />;

  const added = (result: AddedFactor) => {
    if (result.backupCodes && result.backupCodes.length) setCodes(result.backupCodes);
    else completeSecondStep();
  };

  return (
    <Card>
      {codes ? (
        <>
          <Typography component="h1" variant="h5" gutterBottom>
            Two-step sign-in is on
          </Typography>
          <BackupCodes codes={codes} continueLabel="Continue to Inventoz" onContinue={() => completeSecondStep()} />
        </>
      ) : (
        <>
          <Typography component="h1" variant="h5" gutterBottom>
            Set up two-step sign-in
          </Typography>
          <Typography variant="body2" color="text.secondary" mb={3}>
            Your account can change money, people or customer details, so signing in needs a second step after the
            password. Add a security key (best), or an authenticator app on your phone. You can add more later on the
            Security page.
          </Typography>
          <AddFactor appAvailable={appAvailable} onAdded={added} />
        </>
      )}
      <SignedInAs email={user?.email} onSignOut={logout} />
    </Card>
  );
};
