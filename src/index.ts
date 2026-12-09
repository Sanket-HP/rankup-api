import { createApp } from './app';
import { env } from './config/env';
import {
  getFirebaseInitIssue,
  isFirebaseAdminConfigured,
} from './config/firebase';

const app = createApp();

app.listen(env.port, () => {
  console.log(
    `[rankup-api] Listening on port ${env.port} (${env.nodeEnv}) | FirebaseAdmin=${isFirebaseAdminConfigured()}`
  );
  const issue = getFirebaseInitIssue();
  if (issue) {
    console.warn(`[rankup-api] Startup notice: ${issue}`);
  }
});
