import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { AuthenticatedRequest } from './middleware/auth';
import { globalErrorHandler, notFoundHandler } from './middleware/errorHandler';
import healthAndAuthRoutes from './routes/healthAndAuth';
import profileCatalogRoutes from './routes/profileCatalog';
import examsRoutes from './routes/exams';
import aiRoutes from './routes/ai';
import recommendationsRoutes from './routes/recommendations';
import subscriptionsRoutes from './routes/subscriptions';
import proctoringRoutes from './routes/proctoring';
import leaderboardRoutes from './routes/leaderboard';
import adminRoutes from './routes/admin';
import cronRoutes from './routes/cron';

export function createApp() {
  const app = express();

  // Render terminates TLS behind a reverse proxy.
  app.set('trust proxy', 1);

  app.use(helmet());

  const allowedOrigins = env.corsOrigin
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      },
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'X-Firebase-AppCheck',
        'X-Cron-Secret',
        'X-Razorpay-Signature',
        'X-Razorpay-Event-Id',
      ],
    })
  );

  // Preserve rawBody for Razorpay webhook HMAC verification.
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as AuthenticatedRequest).rawBody = buf;
      },
    })
  );

  // Compact request logging without leaking Authorization headers or secrets.
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (req.path === '/health' && res.statusCode < 400) return;
      const elapsed = Date.now() - start;
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: elapsed,
        })
      );
    });
    next();
  });

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: 'resource-exhausted',
        message: 'Too many requests. Please slow down and try again shortly.',
      },
    },
  });

  const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: 'resource-exhausted',
        message: 'AI rate limit reached. Please wait a minute before trying again.',
      },
    },
  });

  app.use('/api', apiLimiter);
  app.use('/api/ai', aiLimiter);

  app.use(healthAndAuthRoutes);
  app.use(profileCatalogRoutes);
  app.use(examsRoutes);
  app.use(aiRoutes);
  app.use(recommendationsRoutes);
  app.use(subscriptionsRoutes);
  app.use(proctoringRoutes);
  app.use(leaderboardRoutes);
  app.use(adminRoutes);
  app.use(cronRoutes);

  app.use(notFoundHandler);
  app.use(globalErrorHandler);

  return app;
}
