import { createApp } from './app';
import { env } from './config/env';
import {
  getFirebaseInitIssue,
  isFirebaseAdminConfigured,
} from './config/firebase';

const app = createApp();

app.listen(env.port, '0.0.0.0', () => {
  console.log(
    `[rankup-api] Listening on http://0.0.0.0:${env.port} (${env.nodeEnv}) | FirebaseAdmin=${isFirebaseAdminConfigured()}`
  );
  const issue = getFirebaseInitIssue();
  if (issue) {
    console.warn(`[rankup-api] Startup notice: ${issue}`);
  }
});
